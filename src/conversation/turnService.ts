import { buildRunToolBinding } from "../agentTools/binding";
import { agentaabEndUserId, runtimeUserHash, type GrantStore } from "../agentTools/grantStore";
import type { CompletionOptions } from "../import/agentaabRuntime";
import type { GraphRevision } from "../domain/types";
import { guessSourceKind } from "../domain/guessSourceKind";
import type { ExtractorInfo, SourceKind, SourceOrigin } from "../domain/types";
import { hashSourceContent } from "../import/extractionToPatch";
import type { SqlGraphRepository } from "../storage/sqlGraphRepository";
import type { SqlConversationRepository } from "../storage/sqlConversationRepository";
import type { AiAnswerer } from "./aiAnswerer";
import { languageOf } from "./aiAnswerer";
import { retrievalAnswerOutput, selectDraftSnapshot, buildEvidenceSet, draftContextText, validateAnswer, type DraftCandidate, type DraftEvidenceItem } from "./answerValidation";
import { emptyTurnContext, readTurnContext } from "./context";
import { ConversationError, ProducerError } from "./errors";
import { nextLayerEdgeType } from "../import/exploreNext";
import { patchFromOutput, type ProducerOutput, type TurnSourceFacts } from "./patchFromOutput";
import { NotFoundError, UnprocessableError } from "../domain/repository";
import type { TurnSource } from "./repository";
import { STRUCTURAL_INFO, StructuralPatcher } from "./structuralPatcher";

const STRUCTURAL_ASK_INFO = { capabilityId: "retrieval-answer", capabilityVersion: "1" } as const;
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
  runtime?: CompletionOptions;
}

/** Port: the agentaab-backed patcher plugs in here once #20/#21 exist. Without one, `mode: "ai"` is refused. */
export interface AiProducer {
  /** The capability and release this producer will invoke, when it has one; recorded on the turn before the first call. */
  readonly capability?: { id: string; release: string | null; schemaVersion?: string };
  produce(request: AiProducerRequest): Promise<AiProduction>;
}

export interface TurnServiceOptions {
  ai?: AiProducer;
  runtime?: {
    workspaceId: string;
    principalId: string;
    patch?: { store: GrantStore; origin: string; appSlug: string };
    answerDelegated?: boolean;
    patchDelegated?: boolean;
  };
  /** The `answer-from-graph` answerer. Without one an AI ask turn is refused; a structural ask never needs it. */
  answerer?: AiAnswerer;
  timeoutMs?: number;
  /** A conversation port bound to a dedicated thread (#42: a capture owns one), instead of the workspace's own thread. */
  conversation?: SqlConversationRepository;
  /** Replaces the structural producer for turns of this service (#42: typed capture items compile without a model). */
  structural?: { produce(sources: TurnSource[], domainHint: string, existingNodeIds: ReadonlySet<string>): Promise<ProducerOutput> };
}

const URL_RE = /https?:\/\/\S+/i;
/** A question is short by nature; this keeps the retrieval query and the model prompt bounded (§5.1). */
export /** Open proposals scanned for the draft snapshot, newest first. */
const MAX_DRAFT_PROPOSALS = 100;
const MAX_QUESTION_CHARS = 4000;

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
  private readonly structural: NonNullable<TurnServiceOptions["structural"]> = new StructuralPatcher();
  private readonly conversationOverride?: SqlConversationRepository;
  private readonly ai?: AiProducer;
  private readonly answerer?: AiAnswerer;
  private readonly timeoutMs: number;
  private readonly runtime: TurnServiceOptions["runtime"];

  constructor(
    private readonly repo: SqlGraphRepository,
    options: TurnServiceOptions = {},
  ) {
    this.ai = options.ai;
    this.runtime = options.runtime;
    if (options.structural) this.structural = options.structural;
    this.conversationOverride = options.conversation;
    this.answerer = options.answerer;
    this.timeoutMs = options.timeoutMs ?? PRODUCER_TIMEOUT_MS;
  }

  private get conv(): SqlConversationRepository {
    return this.conversationOverride ?? this.repo.conversation;
  }

  get aiAvailable(): boolean {
    return this.ai !== undefined;
  }

  getThread(opts?: { beforeSeq?: number; limit?: number }): Promise<ConversationThreadView> {
    return this.conv.getThread(opts);
  }

  getTurn(id: string): Promise<ConversationTurn> {
    return this.conv.getTurn(id);
  }

  findTurnByClientId(clientTurnId: string): Promise<ConversationTurn | null> {
    return this.conv.findTurnByClientId(clientTurnId);
  }

  // ---------------------------------------------------------------- submit

  async submit(body: SubmitTurnBody): Promise<SubmitResult> {
    const conv = this.conv;
    const hash = await requestHash(body);

    // A replay is answered from the stored turn before anything mutable (including which AI capabilities are configured now) is read (§4.0).
    if (await conv.findTurnByClientId(body.clientTurnId)) {
      const replay = await conv.admitTurn(this.basePlan(body, hash, []));
      return { turn: replay.turn, replayed: true };
    }

    if (body.intent === "ask") {
      this.checkAsk(body);
    } else if (body.includeDrafts) {
      throw new ConversationError("Only a question can include drafts.", 422, "INCLUDE_DRAFTS_ASK_ONLY");
    }
    if (body.intent === "organize" && body.mode === "ai" && !this.ai) {
      throw new ConversationError("AI organizing is not configured. Send this as a structural turn, or configure the capability.", 422, "AI_NOT_CONFIGURED");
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
    const conv = this.conv;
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

    if (body.intent === "ask") {
      return { ...this.basePlan(body, requestHash, [{ type: "question", body: (body.text ?? "").trim() }]) };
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

  /** An ask turn is one question, answered from the map; it never takes files, a refinement target or a conversion (§5.1). */
  private checkAsk(body: SubmitTurnBody): void {
    const question = (body.text ?? "").trim();
    if (body.attachments?.length || body.unsupported?.length || body.refinesProposalId || body.copyFromTurnId) {
      throw new ConversationError("A question takes text only.", 422, "UNSUPPORTED_COMBINATION");
    }
    if (!question) throw new ConversationError("Type a question first.", 422, "NOTHING_READABLE");
    if (question.length > MAX_QUESTION_CHARS) {
      throw new ConversationError("This question is over the size limit. Nothing was saved.", 413, "INPUT_TOO_LARGE", { items: [{ name: "(question)", reason: "too_long", limit: MAX_QUESTION_CHARS }] });
    }
    if (body.mode === "ai" && !this.answerer) {
      throw new ConversationError("AI answers are not configured. Ask without AI to get matching items from your map, or configure the capability.", 422, "AI_NOT_CONFIGURED");
    }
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
    const { turn, replayed } = await this.conv.retryTurn(turnId, attempt);
    if (replayed) return { turn, replayed: true };
    return { turn: await this.execute(turn), replayed: false };
  }

  async cancel(turnId: string): Promise<ConversationTurn> {
    const turn = await this.conv.cancelTurn(turnId);
    const runtime = this.runtime;
    if (turn.status === "cancelled" && runtime?.patch) {
      await runtime.patch.store.revokeClientRun(runtime.workspaceId, runtime.principalId, this.runKey(turn));
    }
    return turn;
  }

  // ---------------------------------------------------------------- run an attempt

  /** Runs the producer for a turn that was already admitted elsewhere (#42 admits a capture turn in its own batch). */
  run(turn: ConversationTurn): Promise<ConversationTurn> {
    return this.execute(turn);
  }

  private async execute(turn: ConversationTurn): Promise<ConversationTurn> {
    const conv = this.conv;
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
      message: invalid ? message : turn.intent === "ask" ? "Something went wrong while answering this question. Your question was kept; you can retry." : "Something went wrong while organizing this input. Your input was kept; you can retry.",
      retryable: !invalid,
      chargedPossibly: turn.mode === "ai",
    };
  }

  private async produce(turn: ConversationTurn): Promise<ConversationTurn> {
    if (turn.intent === "ask") return this.answerTurn(turn);
    const conv = this.conv;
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
      const result = await this.runAi(turn, sources, base.head);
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
    const openLinks = new Set<string>();
    if (snapshot) {
      const drafts = await this.repo.draftRows(snapshot.proposalId);
      carry = { nodes: drafts.nodes, edges: drafts.edges };
      const p1 = await this.repo.getProposal(snapshot.proposalId).catch(() => null);
      domain = focusDomain || p1?.proposal.domain || domain;
      for (const o of p1?.operations ?? []) {
        if (o.op.kind === "add_edge" && (o.status === "pending" || o.status === "conflict")) openLinks.add(o.op.edgeId);
      }
    }
    // Only files of this turn: what a refinement carries over keeps the place its draft gave it.
    const carriedIds = new Set(Object.values(snapshot?.sourceMap ?? {}));
    const files = new Set(sources.filter((s) => s.messageKind === "attachment" && !carriedIds.has(s.id)).map((s) => s.id));
    const focusId = turn.focus.nodeIds?.length === 1 ? turn.focus.nodeIds[0]! : null;
    const parent = focusId && files.size && base.liveNodeIds.has(focusId) ? base.graph.nodes.find((n) => n.id === focusId) : undefined;
    const normalized = patchFromOutput(output, {
      base,
      sources: facts,
      domain,
      newId: () => crypto.randomUUID(),
      ...(carry ? { carry, ...(turn.mode === "structural" ? { keepMapLinks: openLinks } : {}) } : {}),
      ...(parent ? { attachTo: { nodeId: parent.id, edgeType: nextLayerEdgeType(parent), sourceIds: files } } : {}),
    });
    if (focusId && files.size && !parent) {
      normalized.notes.push({ code: "ATTACH_TARGET_UNAVAILABLE", nodeId: focusId, message: "The selected node is not in your accepted map any more, so the files were not placed under it." });
    }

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

  private intendedAnswerer(turn: ConversationTurn): Partial<ExtractorInfo> {
    if (turn.producer.capabilityVersion) return turn.producer;
    const cap = this.answerer?.capability;
    return cap?.release ? { capabilityId: cap.id, capabilityVersion: cap.release, ...(cap.schemaVersion ? { schemaVersion: cap.schemaVersion } : {}) } : {};
  }

  private runKey(turn: ConversationTurn): string {
    return `explorer:${turn.id}:${turn.attempt}`;
  }

  private async runAi(turn: ConversationTurn, sources: TurnSource[], base: GraphRevision): Promise<AiProduction> {
    const runtime = this.runtime;
    const idempotencyKey = this.runKey(turn);
    let completion: CompletionOptions = { idempotencyKey };
    const patch = runtime?.patch;
    let grantId: string | undefined;
    try {
      if (runtime && patch) {
        const onBehalfOf = await agentaabEndUserId(runtime.principalId);
        const minted = await patch.store.mint({
          workspaceId: runtime.workspaceId,
          principalId: runtime.principalId,
          tools: ["graph_validate_patch"],
          revision: { seq: base.seq, revisionId: base.id },
          runRef: { issuer: "agentaab", appSlug: patch.appSlug, agentaabUserHash: await runtimeUserHash(patch.appSlug, onBehalfOf) },
          clientRunId: idempotencyKey,
          turnSourceIds: sources.map((source) => source.id),
          producingClaimOrigin: "unknown",
        });
        grantId = minted.grant.id;
        const current = await this.conv.getTurn(turn.id);
        if (current.status !== "processing" || current.attempt !== turn.attempt) {
          throw new ProducerError("This turn is no longer processing.", "cancelled", false, false);
        }
        completion = {
          idempotencyKey, onBehalfOf,
          toolBindings: [buildRunToolBinding(minted, { origin: patch.origin, transport: "mcp_streamable_http" })],
        };
      } else if (runtime?.patchDelegated) {
        completion.onBehalfOf = await agentaabEndUserId(runtime.principalId);
      }
      return await this.withTimeout(
        (signal) => this.ai!.produce({
          sources,
          focus: turn.focus,
          baseRevisionSeq: base.seq,
          refinesProposalId: turn.refinesProposalId,
          signal,
          runtime: completion,
          ...(turn.producer.capabilityVersion ? { expectedRelease: turn.producer.capabilityVersion } : {}),
          ...(turn.producer.schemaVersion ? { expectedSchemaVersion: turn.producer.schemaVersion } : {}),
        }),
        "The AI service did not answer in time. Your input was kept; you can retry.",
      );
    } finally {
      if (grantId && patch) await patch.store.revoke(grantId);
    }
  }

  /** Runs one AI call under the turn's timeout; a late result is abandoned, never applied (§4.0). */
  private async withTimeout<T>(call: (signal: AbortSignal) => Promise<T>, timeoutMessage: string): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ProducerError(timeoutMessage, "timed_out", true, true));
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([call(controller.signal), timeout]);
    } catch (err) {
      if (err instanceof ProducerError) throw err;
      throw new ProducerError(err instanceof Error ? err.message : "The AI service failed.", "runtime_unavailable", true, true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- ask turns (§5)

  /**
   * One ask turn: pins the accepted head, reads #20 context (`qa`), takes the draft snapshot when asked, runs the answerer
   * and validates the answer against what was actually served. No source, proposal or revision is written.
   */
  private async answerTurn(turn: ConversationTurn): Promise<ConversationTurn> {
    const conv = this.conv;
    const question = turn.messages.find((m) => m.role === "user" && m.kind === "text")?.body.trim() ?? "";
    if (!question) throw new ConversationError("This turn has no question.", 422, "NOTHING_READABLE");
    const ai = turn.mode === "ai";
    if (ai && !this.answerer) throw new ProducerError("AI answers are not configured.", "AI_NOT_CONFIGURED", false, false);

    // Everything up to the model call is a read; a failure there never touched the AI service, so it is retryable and uncharged.
    const preflight = <T>(read: () => Promise<T>): Promise<T> =>
      read().catch((err) => {
        if (err instanceof ProducerError || err instanceof ConversationError) throw err;
        console.error(err);
        throw new ProducerError("The map could not be read for this turn right now. Your question was kept; you can retry.", "CONTEXT_UNAVAILABLE", true, false);
      });

    // A retry answers from the revision the first attempt pinned, so an accepted edit cannot change what it is grounded on
    // (§6.1). A first attempt only *looks* at the head: a read-only Ask never creates graph history or the last-seen cursor.
    let seq: number | null = turn.baseRevisionSeq;
    let empty = false;
    if (seq === null) {
      const peek = await preflight(() => this.repo.peekHead());
      if (peek.seq === null && !peek.empty) {
        throw new ProducerError("The map's history is not ready yet. Open the map once, then ask again.", "CONTEXT_UNAVAILABLE", true, false);
      }
      seq = peek.seq ?? 0;
      empty = peek.seq === null;
    }
    const head = { seq };
    await preflight(() =>
      conv.recordTurnProgress(turn.id, turn.attempt, {
        baseRevisionSeq: head.seq,
        manifest: { retrieval: "not_used" },
        producer: ai ? this.intendedAnswerer(turn) : STRUCTURAL_ASK_INFO,
      }),
    );
    const context = empty
      ? emptyTurnContext(head.seq)
      : await preflight(() => readTurnContext(this.repo, { purpose: "qa", query: question, ...(turn.focus.nodeIds?.length || turn.focus.domain ? { focus: turn.focus } : {}), revision: head.seq }));
    const set = buildEvidenceSet(context.nodes, context.edges, context.packText);
    const snapshot = turn.includeDrafts ? await preflight(() => this.draftSnapshot(question, new Set(context.manifest.nodeIds ?? []))) : { items: [] as DraftEvidenceItem[], omitted: 0, unread: 0 };
    const drafts = snapshot.items;
    const manifest = { ...context.manifest, ...(snapshot.omitted ? { draftOmitted: snapshot.omitted } : {}), ...(snapshot.unread ? { draftUnread: snapshot.unread } : {}), ...(drafts.length ? { draftEvidence: drafts.map((d) => ({ proposalId: d.proposalId, reviewSeq: d.reviewSeq, opId: d.opId, draftId: d.draftId, digest: d.digest })) } : {}) };

    let producer: Partial<ExtractorInfo> = ai ? {} : STRUCTURAL_ASK_INFO;
    let output;
    // With nothing on the map that could be cited there is nothing for a model to say; skip the call (and its cost).
    const aiCalled = ai && (set.units.size > 0 || drafts.length > 0);
    if (aiCalled) {
      const onBehalfOf = this.runtime?.answerDelegated ? await agentaabEndUserId(this.runtime.principalId) : undefined;
      const result = await this.withTimeout(
        (signal) =>
          this.answerer!.answer({
            question,
            graphContext: context.graphContext,
            draftContext: draftContextText(drafts),
            language: languageOf(question),
            runtime: { idempotencyKey: this.runKey(turn), onBehalfOf },
            signal,
            ...(turn.producer.capabilityVersion ? { expectedRelease: turn.producer.capabilityVersion } : {}),
            ...(turn.producer.schemaVersion ? { expectedSchemaVersion: turn.producer.schemaVersion } : {}),
          }),
        "The AI service did not answer in time. Your question was kept; you can retry.",
      );
      output = result.output;
      producer = result.producer;
    } else {
      output = ai ? { coverage: "none" as const, segments: [], gaps: [] } : retrievalAnswerOutput(question, set, drafts, manifest.nodeIds ?? []);
      if (ai) producer = { capabilityId: "none", capabilityVersion: "1" };
    }

    const answer = validateAnswer({ question, output, set, drafts, includeDrafts: turn.includeDrafts, answerer: ai ? "ai" : "retrieval" });
    const text = answer.segments.map((seg) => ("quote" in seg ? seg.quote.text : seg.text)).join("\n");
    const outcome = await conv.completeTurnWithAnswer({
      turnId: turn.id,
      attempt: turn.attempt,
      baseSeq: head.seq,
      producer,
      manifest,
      message: {
        kind: "answer",
        body: text,
        payload: {
          question,
          includeDrafts: turn.includeDrafts,
          answerer: answer.answerer,
          label: answer.label,
          coverage: answer.coverage,
          segments: answer.segments,
          conflicts: answer.conflicts,
          report: { ...answer.report, ...(snapshot.omitted ? { draftOmitted: snapshot.omitted } : {}), ...(snapshot.unread ? { draftUnread: snapshot.unread } : {}) },
          capability: producer.capabilityId ?? "unknown",
          aiCalled,
          contextTruncated: manifest.truncated === true,
        },
      },
    });
    return outcome.turn;
  }

  /** Pending drafts that match the question or sit on an accepted claim it is about, as they stand now (§5.2). */
  /**
   * One snapshot of the pending draft operations of every open proposal (new claims, proposed edits and proposed evidence), each
   * with the review sequence its content was read at. The sequence is read before and after the content: a proposal edited in
   * between is skipped, never half-read. Ranking and the budget are applied to the whole set (§5.2); what does not fit is counted.
   */
  private async draftSnapshot(question: string, acceptedIds: ReadonlySet<string>): Promise<{ items: DraftEvidenceItem[]; omitted: number; unread: number }> {
    const all = await this.repo.listProposals();
    const open = all.slice(0, MAX_DRAFT_PROPOSALS);
    // Proposals past the scan cap, and legacy ones that have no stored operations yet (reading them would write), are not read; they are counted.
    let unread = all.length - open.length;
    const candidates: DraftCandidate[] = [];
    const related = new Set<string>();
    for (const proposal of open) {
      const before = await this.repo.lastReviewSeq(proposal.id);
      const view = await this.repo.peekProposal(proposal.id).catch(() => null);
      if (view === "legacy") {
        unread++;
        continue;
      }
      if (!view) continue;
      const rows = { nodes: view.draftNodes, edges: view.edges };
      if ((await this.repo.lastReviewSeq(proposal.id)) !== before) continue;
      const known = view.targets;
      const base = { proposalId: proposal.id, reviewSeq: before };
      for (const op of view.operations) {
        if (op.status !== "pending" && op.status !== "conflict") continue;
        if (op.op.kind === "add_node") {
          const node = rows.nodes.get(op.op.nodeId);
          if (!node) continue;
          candidates.push({ ...base, opId: op.id, draftId: node.id, op: "add_node", targetNodeId: null, type: node.type, title: node.title, body: node.body, displayTitle: node.title, lines: null, claim: { origin: node.claimAttribution.origin, speaker: node.claimAttribution.speaker } });
        } else if (op.op.kind === "update_node") {
          const target = known.get(op.op.nodeId);
          const set = op.op.set as { title?: string; body?: string };
          if (typeof set.title !== "string" && typeof set.body !== "string") continue;
          candidates.push({
            ...base,
            opId: op.id,
            draftId: op.id,
            op: "update_node",
            targetNodeId: op.op.nodeId,
            type: target?.type ?? "unknown",
            title: typeof set.title === "string" ? set.title : "",
            body: typeof set.body === "string" ? set.body : "",
            displayTitle: set.title ?? target?.title ?? "an existing claim",
            lines: null,
            claim: { origin: target?.claimAttribution.origin ?? "unknown", speaker: target?.claimAttribution.speaker ?? null },
          });
        } else if (op.op.kind === "attach_source" && op.op.anchor) {
          const target = known.get(op.op.nodeId);
          candidates.push({
            ...base,
            opId: op.id,
            draftId: op.id,
            op: "attach_source",
            targetNodeId: op.op.nodeId,
            type: target?.type ?? "unknown",
            title: "",
            body: op.op.anchor.quote,
            displayTitle: target?.title ?? "an existing claim",
            lines: { start: op.op.anchor.lineStart, end: op.op.anchor.lineEnd },
            claim: { origin: op.op.claimAttribution.origin, speaker: op.op.claimAttribution.speaker ?? null },
          });
        }
      }
    }
    return { ...(await selectDraftSnapshot(question, candidates, acceptedIds, related)), unread };
  }
}
