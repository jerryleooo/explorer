import { guessSourceKind } from "../domain/guessSourceKind";
import type { ExtractorInfo, SourceKind, SourceOrigin } from "../domain/types";
import { hashSourceContent } from "../import/extractionToPatch";
import type { SqlGraphRepository } from "../storage/sqlGraphRepository";
import { ConversationError, ProducerError } from "./errors";
import { patchFromOutput, type ProducerOutput, type TurnSourceFacts } from "./patchFromOutput";
import { NotFoundError, UnprocessableError } from "../domain/repository";
import type { TurnSource } from "./repository";
import { STRUCTURAL_INFO, StructuralPatcher } from "./structuralPatcher";
import { buildOutcomeMessage } from "./summary";
import {
  MAX_AI_INPUT_CHARS,
  MAX_ATTACHMENTS,
  MAX_SOURCE_CHARS,
  MAX_TURN_CHARS,
  PRODUCER_TIMEOUT_MS,
  SUPPORTED_ATTACHMENT,
  type AdmissionInput,
  type AdmissionPlan,
  type ContextManifest,
  type ConversationThreadView,
  type ConversationTurn,
  type TurnError,
  type TurnFocus,
  type TurnIntent,
  type TurnMode,
  type ValidationNote,
} from "./types";

export interface SubmitTurnBody {
  clientTurnId: string;
  intent: TurnIntent;
  mode: TurnMode;
  text?: string;
  textOrigin?: SourceOrigin;
  attachments?: Array<{ name: string; content: string; origin?: SourceOrigin; kind?: SourceKind }>;
  unsupported?: Array<{ name: string; reason?: string }>;
  focus?: TurnFocus;
  includeDrafts?: boolean;
  refinesProposalId?: string;
  /** Structural conversion of a failed or cancelled AI organize turn (§4.0). */
  copyFromTurnId?: string;
}

export interface SubmitResult {
  turn: ConversationTurn;
  replayed: boolean;
}

/** What the AI organize producer returns (filled in by slice 4; tests supply a fake). */
export interface AiProduction {
  output: ProducerOutput;
  manifest: ContextManifest;
  producer: Partial<ExtractorInfo>;
}

export interface AiProducerRequest {
  sources: TurnSource[];
  focus: TurnFocus;
  baseRevisionSeq: number;
  refinesProposalId: string | null;
  signal: AbortSignal;
  /** On a retry, the capability release the turn's first attempt was started on; the retry must run on exactly it (§6.1). */
  expectedRelease?: string;
  /** Likewise the schema version it was started on. */
  expectedSchemaVersion?: string;
}

/** Port: the agentaab-backed patcher plugs in here once #20/#21 exist. Without one, `mode: "ai"` is refused. */
export interface AiProducer {
  /** The capability and release this producer will invoke, when it has one; recorded on the turn before the first call. */
  readonly capability?: { id: string; release: string | null; schemaVersion?: string };
  produce(request: AiProducerRequest): Promise<AiProduction>;
}

export interface TurnServiceOptions {
  ai?: AiProducer;
  timeoutMs?: number;
}

const URL_RE = /https?:\/\/\S+/i;

async function requestHash(body: SubmitTurnBody): Promise<string> {
  const { clientTurnId: _id, ...rest } = body;
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
        : value;
  return hashSourceContent(JSON.stringify(canonical(rest)));
}

export class TurnService {
  private readonly structural = new StructuralPatcher();
  private readonly ai?: AiProducer;
  private readonly timeoutMs: number;

  constructor(
    private readonly repo: SqlGraphRepository,
    options: TurnServiceOptions = {},
  ) {
    this.ai = options.ai;
    this.timeoutMs = options.timeoutMs ?? PRODUCER_TIMEOUT_MS;
  }

  get aiAvailable(): boolean {
    return this.ai !== undefined;
  }

  getThread(opts?: { beforeSeq?: number; limit?: number }): Promise<ConversationThreadView> {
    return this.repo.conversation.getThread(opts);
  }

  getTurn(id: string): Promise<ConversationTurn> {
    return this.repo.conversation.getTurn(id);
  }

  findTurnByClientId(clientTurnId: string): Promise<ConversationTurn | null> {
    return this.repo.conversation.findTurnByClientId(clientTurnId);
  }

  // ---------------------------------------------------------------- submit

  async submit(body: SubmitTurnBody): Promise<SubmitResult> {
    const conv = this.repo.conversation;
    if (body.intent === "ask") {
      throw new ConversationError("Asking questions about the map needs the graph context service, which is not available yet.", 422, "ASK_UNAVAILABLE");
    }
    if (body.mode === "ai" && !this.ai) {
      throw new ConversationError("AI organizing is not configured. Send this as a structural turn, or configure the capability.", 422, "AI_NOT_CONFIGURED");
    }
    const hash = await requestHash(body);

    // A replay is answered from the stored turn before anything mutable is read (§4.0).
    if (await conv.findTurnByClientId(body.clientTurnId)) {
      const replay = await conv.admitTurn(this.basePlan(body, hash, []));
      return { turn: replay.turn, replayed: true };
    }

    const plan = await this.plan(body, hash);
    const admitted = await conv.admitTurn(plan);
    if (admitted.replayed) return { turn: admitted.turn, replayed: true };
    return { turn: await this.execute(admitted.turn), replayed: false };
  }

  private basePlan(body: SubmitTurnBody, requestHash: string, inputs: AdmissionInput[]): AdmissionPlan {
    return {
      clientTurnId: body.clientTurnId,
      requestHash,
      intent: body.intent,
      mode: body.mode,
      focus: body.focus ?? {},
      includeDrafts: body.includeDrafts === true,
      inputs,
    };
  }

  /** Pre-admission validation and the admission plan. Nothing is written until `admitTurn` (§4.0). */
  private async plan(body: SubmitTurnBody, requestHash: string): Promise<AdmissionPlan> {
    const conv = this.repo.conversation;
    if (body.copyFromTurnId) {
      if (body.mode !== "structural" || body.intent !== "organize") {
        throw new ConversationError("A conversion is always a structural organize turn.", 422, "UNSUPPORTED_COMBINATION");
      }
      if (body.text || body.attachments?.length || body.unsupported?.length || body.refinesProposalId || body.focus) {
        throw new ConversationError("A conversion takes no text, attachments, focus or refinement target.", 400, "INVALID_CONVERSION");
      }
      const { turn, inputs } = await conv.readConvertibleTurn(body.copyFromTurnId);
      this.checkBounds(inputs);
      return { ...this.basePlan(body, requestHash, inputs), focus: turn.focus, conversion: { fromTurnId: turn.id } };
    }

    const fresh = this.inputsFrom(body);
    const inputs: AdmissionInput[] = [];
    let refinement: AdmissionPlan["refinement"];
    if (body.refinesProposalId) {
      const target = await conv.readRefinementTarget(body.refinesProposalId);
      for (const carried of target.carried) {
        inputs.push({ type: "source", messageKind: "attachment", name: carried.name, kind: carried.kind, origin: carried.origin, content: carried.content, copyOf: carried.id });
      }
      refinement = { snapshot: target.snapshot };
    }
    inputs.push(...fresh);
    this.checkBounds(inputs);
    if (!inputs.some((i) => i.type === "source")) {
      throw new ConversationError("There is nothing readable in this submission.", 422, "NOTHING_READABLE");
    }
    return { ...this.basePlan(body, requestHash, inputs), ...(refinement ? { refinement } : {}) };
  }

  private inputsFrom(body: SubmitTurnBody): AdmissionInput[] {
    const inputs: AdmissionInput[] = [];
    const text = body.text ?? "";
    if (text.trim()) {
      inputs.push({
        type: "source",
        messageKind: "text",
        name: "Pasted text",
        kind: guessSourceKind("", text),
        origin: body.textOrigin ?? "unknown",
        content: text,
      });
      if (URL_RE.test(text)) {
        inputs.push({ type: "notice", messageKind: "unsupported", body: "Links were not opened.", payload: { code: "links_not_opened" } });
      }
    }
    for (const a of body.attachments ?? []) {
      const name = a.name.trim() || "Untitled";
      if (!SUPPORTED_ATTACHMENT.test(name)) {
        inputs.push({ type: "notice", messageKind: "unsupported", body: `Not read: ${name} — this file type isn't supported yet.`, payload: { code: "unsupported_file", name } });
      } else if (a.content.trim()) {
        inputs.push({ type: "source", messageKind: "attachment", name, kind: a.kind ?? guessSourceKind(name, a.content), origin: a.origin ?? "unknown", content: a.content });
      } else {
        inputs.push({ type: "notice", messageKind: "unsupported", body: `Not read: ${name} — the file is empty.`, payload: { code: "empty_file", name } });
      }
    }
    for (const u of body.unsupported ?? []) {
      const name = u.name.trim() || "Untitled";
      inputs.push({ type: "notice", messageKind: "unsupported", body: `Not read: ${name}${u.reason ? ` — ${u.reason}` : ""}`, payload: { code: "unsupported_file", name } });
    }
    return inputs;
  }

  /** All-or-nothing bounds: one violation rejects the whole turn and writes nothing. */
  private checkBounds(inputs: AdmissionInput[]): void {
    const items: Array<{ name: string; reason: string; limit: number }> = [];
    let total = 0;
    let readable = 0;
    for (const input of inputs) {
      if (input.type !== "source") continue;
      readable++;
      total += input.content.length;
      if (input.content.length > MAX_SOURCE_CHARS) items.push({ name: input.name, reason: "too_long", limit: MAX_SOURCE_CHARS });
    }
    if (total > MAX_TURN_CHARS) items.push({ name: "(whole turn)", reason: "turn_too_long", limit: MAX_TURN_CHARS });
    if (inputs.length > MAX_ATTACHMENTS + 1 || readable > MAX_ATTACHMENTS + 1) items.push({ name: "(attachments)", reason: "too_many_items", limit: MAX_ATTACHMENTS });
    if (items.length) throw new ConversationError("This submission is over the size limits. Nothing was saved.", 413, "INPUT_TOO_LARGE", { items });
  }

  // ---------------------------------------------------------------- retry / cancel

  async retry(turnId: string, attempt: number): Promise<SubmitResult> {
    const { turn, replayed } = await this.repo.conversation.retryTurn(turnId, attempt);
    if (replayed) return { turn, replayed: true };
    return { turn: await this.execute(turn), replayed: false };
  }

  cancel(turnId: string): Promise<ConversationTurn> {
    return this.repo.conversation.cancelTurn(turnId);
  }

  // ---------------------------------------------------------------- run an attempt

  private async execute(turn: ConversationTurn): Promise<ConversationTurn> {
    const conv = this.repo.conversation;
    try {
      return await this.produce(turn);
    } catch (err) {
      const error = this.toTurnError(err, turn);
      return (await conv.failTurn({ turnId: turn.id, attempt: turn.attempt, error })).turn;
    }
  }

  private toTurnError(err: unknown, turn: ConversationTurn): TurnError {
    if (err instanceof ProducerError) {
      return { code: err.code, message: err.message, retryable: err.retryable, chargedPossibly: err.chargedPossibly };
    }
    if (err instanceof ConversationError) {
      return { code: err.code, message: err.message, retryable: false, chargedPossibly: turn.mode === "ai", ...(err.details ? { details: err.details } : {}) };
    }
    if (err instanceof UnprocessableError && err.code === "INVALID_PATCH") {
      // The producer's final artifact did not make a valid patch: for the AI that is a contract mismatch, and a retry may succeed.
      return turn.mode === "ai"
        ? { code: "report_contract_mismatch", message: "The AI service returned a patch that could not be applied. Nothing was saved; you can retry.", retryable: true, chargedPossibly: true }
        : { code: "PATCH_INVALID", message: err.message, retryable: false, chargedPossibly: false };
    }
    console.error(err);
    const message = err instanceof Error ? err.message : "unexpected error";
    const invalid = /invalid patch|INVALID_PATCH/i.test(message);
    return {
      code: invalid ? "PATCH_INVALID" : "INTERNAL",
      message: invalid ? message : "Something went wrong while organizing this input. Your input was kept; you can retry.",
      retryable: !invalid,
      chargedPossibly: turn.mode === "ai",
    };
  }

  private async produce(turn: ConversationTurn): Promise<ConversationTurn> {
    const conv = this.repo.conversation;
    const sources = await conv.listTurnSources(turn.id);
    if (sources.length === 0) throw new ConversationError("This turn has no readable input.", 422, "NOTHING_READABLE");
    const unsupported = turn.messages.filter((m) => m.kind === "unsupported").length;

    if (turn.mode === "ai") {
      const total = sources.reduce((n, s) => n + s.content.length, 0);
      if (total > MAX_AI_INPUT_CHARS) {
        throw new ProducerError(
          "This input is too long for AI organizing. Send it as a structural turn, or split it. Nothing was sent to AI.",
          "AI_INPUT_TOO_LARGE",
          false,
          false,
        );
      }
      if (!this.ai) throw new ProducerError("AI organizing is not configured.", "AI_NOT_CONFIGURED", false, false);
    }

    // An AI retry works on the revision the first attempt pinned, so a later accepted edit cannot change its context,
    // targets or `expect` values underneath the user (§6.1). If that revision can no longer be served, the retry fails.
    let base: Awaited<ReturnType<typeof conv.readAcceptedBase>>;
    if (turn.mode === "ai" && turn.baseRevisionSeq != null) {
      try {
        base = await conv.readAcceptedBase(turn.baseRevisionSeq);
      } catch (err) {
        // Only a revision that no longer exists ends the turn; a storage hiccup is an outage and can be retried (§4.2).
        if (err instanceof NotFoundError) throw new ProducerError("The map could not be read at this turn's revision. Your input was kept.", "CONTEXT_UNAVAILABLE", false, false);
        throw new ProducerError("The map could not be read for this turn right now. Your input was kept; you can retry.", "CONTEXT_UNAVAILABLE", true, false);
      }
    } else {
      base = await conv.readAcceptedBase();
    }
    const snapshot = turn.refinesProposalId ? await conv.readTurnSnapshot(turn.id) : null;
    await conv.recordTurnProgress(turn.id, turn.attempt, {
      baseRevisionSeq: base.head.seq,
      manifest: { retrieval: "not_used" },
      producer: turn.mode === "ai" ? this.intendedProducer(turn) : STRUCTURAL_INFO,
    });

    let output: ProducerOutput;
    let manifest: ContextManifest = { retrieval: "not_used" };
    let producer: Partial<ExtractorInfo> = STRUCTURAL_INFO;
    const focusDomain = turn.focus.domain?.trim() ?? "";
    if (turn.mode === "ai") {
      const result = await this.runAi(turn, sources, base.head.seq);
      output = result.output;
      manifest = result.manifest;
      producer = result.producer;
    } else {
      output = await this.structural.produce(sources, focusDomain, base.liveNodeIds);
    }

    const facts = new Map<string, TurnSourceFacts>();
    for (const s of sources) facts.set(s.id, { id: s.id, name: s.name, origin: s.origin, content: s.content, hash: await hashSourceContent(s.content) });

    let carry: { nodes: Map<string, import("../domain/types").ExplorationNode>; edges: Map<string, import("../domain/types").ExplorationEdge> } | undefined;
    let domain = focusDomain || output.domain.trim();
    if (snapshot) {
      const drafts = await this.repo.draftRows(snapshot.proposalId);
      carry = { nodes: drafts.nodes, edges: drafts.edges };
      const p1 = await this.repo.getProposal(snapshot.proposalId).catch(() => null);
      domain = focusDomain || p1?.proposal.domain || domain;
    }
    const normalized = patchFromOutput(output, { base, sources: facts, domain, newId: () => crypto.randomUUID(), ...(carry ? { carry } : {}) });

    const refinement = snapshot
      ? {
          supersedes: snapshot.proposalId,
          added: normalized.operations.filter((o) => o.kind === "add_node" && !normalized.retainedNodeIds.has(o.node.id ?? "")).length,
          changed: 0,
          dropped: Math.max((carry?.nodes.size ?? 0) - normalized.retainedNodeIds.size, 0),
        }
      : undefined;
    const notes: ValidationNote[] = normalized.notes;

    const outcome = await conv.completeTurnWithProposal({
      turnId: turn.id,
      attempt: turn.attempt,
      producer,
      manifest,
      message: (prepared) =>
        buildOutcomeMessage({
          summary: prepared?.preview.summary ?? null,
          opCount: prepared?.operations.length ?? 0,
          normalized,
          notes,
          capability: producer.capabilityId ?? "unknown",
          semanticAnalysis: turn.mode === "ai",
          ...(refinement ? { refinement } : {}),
          unsupported,
        }),
      build: {
        baseSeq: base.head.seq,
        sources: sources.map((s) => ({ id: s.id, name: s.name, origin: s.origin, kind: s.kind })),
        domain,
        extractor: { capabilityId: producer.capabilityId ?? STRUCTURAL_INFO.capabilityId, capabilityVersion: producer.capabilityVersion ?? STRUCTURAL_INFO.capabilityVersion, ...(producer.model ? { model: producer.model } : {}), ...(producer.traceId ? { traceId: producer.traceId } : {}) },
        operations: normalized.operations,
        mergeCandidates: normalized.mergeCandidates,
        ...(snapshot ? { supersede: { snapshot, retainedNodeIds: normalized.retainedNodeIds, retainedEdgeIds: normalized.retainedEdgeIds } } : {}),
      },
    });
    return outcome.turn;
  }

  /** The capability identity written on the turn before anything is invoked; a retry keeps the one its first attempt recorded. */
  private intendedProducer(turn: ConversationTurn): Partial<ExtractorInfo> {
    if (turn.producer.capabilityVersion) return turn.producer;
    const cap = this.ai?.capability;
    return cap?.release ? { capabilityId: cap.id, capabilityVersion: cap.release, ...(cap.schemaVersion ? { schemaVersion: cap.schemaVersion } : {}) } : {};
  }

  private async runAi(turn: ConversationTurn, sources: TurnSource[], baseRevisionSeq: number): Promise<AiProduction> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ProducerError("The AI service did not answer in time. Your input was kept; you can retry.", "timed_out", true, true));
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([
        this.ai!.produce({ sources, focus: turn.focus, baseRevisionSeq, refinesProposalId: turn.refinesProposalId, signal: controller.signal, ...(turn.producer.capabilityVersion ? { expectedRelease: turn.producer.capabilityVersion } : {}), ...(turn.producer.schemaVersion ? { expectedSchemaVersion: turn.producer.schemaVersion } : {}) }),
        timeout,
      ]);
    } catch (err) {
      if (err instanceof ProducerError) throw err;
      throw new ProducerError(err instanceof Error ? err.message : "The AI service failed.", "runtime_unavailable", true, true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
