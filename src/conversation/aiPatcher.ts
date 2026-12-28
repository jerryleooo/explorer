import { patchArtifactToLegacy } from "./patchArtifact";
import { z } from "zod";
import type { GenerationType, SourceAnchor } from "../domain/types";
import { normalizeClaimOrigin } from "../domain/types";
import { quoteOfLines, sourceLines } from "../import/extraction";
import { AgentaabError, AgentaabRuntimeClient, type AgentaabConfig } from "../import/agentaabRuntime";
import type { SqlGraphRepository } from "../storage/sqlGraphRepository";
import { readTurnContext } from "./context";
import { ProducerError } from "./errors";
import { PATCH_CAPABILITY_ID, PATCH_SCHEMA_VERSION, PATCH_OPERATION_KEYS, PATCH_OPS, PatchInputSchema, PatchOperationSchema, RuntimePatchOutputSchema, type PatchOperationOutput } from "./patchContract";
import type { ProducerEdge, ProducerNode, ProducerNodeOp, ProducerOutput } from "./patchFromOutput";
import type { AiProducer, AiProducerRequest, AiProduction } from "./turnService";
import type { TurnSource } from "./repository";
import type { ValidationNote } from "./types";

const MAX_ASSISTANT_NOTES = 5;
const MAX_NOTE_CHARS = 300;

export interface DocumentRef {
  id: string;
  /** How many lines the stored source has, by the same splitter the evidence is verified with. */
  lines: number;
}

/**
 * The turn's documents as the capability reads them: one block per source, every line numbered (S1·L12). Lines come from
 * the shared splitter, so a number the model cites is the line the stored source has.
 */
export function renderDocuments(sources: readonly TurnSource[]): { text: string; keys: Map<string, DocumentRef> } {
  const keys = new Map<string, DocumentRef>();
  const blocks = sources.map((s, i) => {
    const key = `S${i + 1}`;
    const lines = sourceLines(s.content);
    keys.set(key, { id: s.id, lines: lines.length });
    return `<document key="${key}" source_id=${JSON.stringify(s.id)} name=${JSON.stringify(s.name)} kind="${s.kind}" origin="${s.origin}">\n${lines.map((line, n) => `L${n + 1}: ${line}`).join("\n")}\n</document>`;
  });
  return { text: blocks.join("\n\n"), keys };
}

const NULL_OPERATION = Object.fromEntries(PATCH_OPERATION_KEYS.map((k) => [k, k === "reason" ? "" : null]));
const MergeCandidateSchema = z.object({ key: z.string(), existingNodeId: z.string(), likelihood: z.number().min(0).max(1), reason: z.string() });

const mismatch = () => new ProducerError("The AI service returned an answer that does not match the contract. Nothing was saved; you can retry.", "report_contract_mismatch", true, true);
function required(ok: unknown): asserts ok {
  if (!ok) throw mismatch();
}
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/**
 * Reads the capability's answer. The final artifact is parsed strictly: an operation that does not conform to the published
 * schema (an unknown generation type, a confidence outside 0..1, a line number that is not a positive integer, ...) fails the
 * turn as a retryable contract mismatch and nothing is repaired. Operations outside the whitelist (remove, merge, attribution
 * rewrites) are the one thing dropped with a note. Nothing here trusts an ID or a quote: the shared normalizer checks every
 * existing ID against the context manifest (C5) and every anchor against the real source lines.
 */
export function toProducerOutput(raw: unknown, sourcesByKey: ReadonlyMap<string, DocumentRef>, allowedNodeIds: ReadonlySet<string>, artifactSources?: readonly TurnSource[]): ProducerOutput {
  const artifact = typeof raw === "object" && raw !== null && Object.hasOwn(raw, "patch");
  const documents = artifactSources && new Map(artifactSources.map((source) => [source.id, sourceLines(source.content)]));
  const quoteMatches = documents && ((sourceId: string, span: SourceAnchor) => {
    const lines = documents.get(sourceId);
    return !!lines && span.lineEnd >= span.lineStart && span.lineEnd <= lines.length
      && quoteOfLines(lines.slice(span.lineStart - 1, span.lineEnd)) === span.quote;
  });
  const parsed = RuntimePatchOutputSchema.safeParse(
    artifact ? patchArtifactToLegacy(raw, sourcesByKey, quoteMatches) : artifactSources ? null : raw,
  );
  if (!parsed.success) throw mismatch();
  const out = parsed.data;
  const nodes: ProducerNode[] = [];
  const edges: ProducerEdge[] = [];
  const nodeOps: ProducerNodeOp[] = [];
  const otherOps: NonNullable<ProducerOutput["otherOps"]> = [];
  const notes: ValidationNote[] = [];
  const operations: PatchOperationOutput[] = [];
  for (const rawOp of out.operations) {
    const name = rawOp.op;
    if (typeof name !== "string") throw mismatch();
    if (!(PATCH_OPS as readonly string[]).includes(name)) {
      otherOps.push({ kind: name, ...(str(rawOp.nodeId) ? { nodeId: str(rawOp.nodeId)! } : {}) });
      continue;
    }
    const op = PatchOperationSchema.safeParse({ ...NULL_OPERATION, ...rawOp });
    if (!op.success) throw mismatch();
    operations.push(op.data);
  }
  const mergeOk = z.array(MergeCandidateSchema).safeParse(out.mergeCandidates ?? []);
  if (!mergeOk.success) throw mismatch();

  const drop = (index: number, what: string, why: string) => notes.push({ code: "OP_MALFORMED", op: index, message: `A proposed ${what} was dropped: ${why}.` });
  /** A permitted operation that lacks a field its own contract requires is a malformed artifact, never a partial success. */

  /** A cited range is valid only inside the document, in order; it is never clamped into one. */
  const anchorOf = (op: PatchOperationOutput, doc: DocumentRef | undefined): { anchor: SourceAnchor | null; invalid: boolean } => {
    if (op.lineStart == null) return { anchor: null, invalid: false };
    const end = op.lineEnd ?? op.lineStart;
    if (!doc || end < op.lineStart || end > doc.lines) return { anchor: null, invalid: true };
    return { anchor: { lineStart: op.lineStart, lineEnd: end, quote: "" }, invalid: false };
  };

  operations.forEach((op, index) => {
    const kind = op.op;
    const attribution = { origin: normalizeClaimOrigin(op.claimOrigin), speaker: str(op.claimSpeaker), evidence: str(op.reason) };
    const doc = op.sourceKey ? sourcesByKey.get(op.sourceKey) : undefined;
    const sourceId = doc?.id ?? null;
    const { anchor, invalid } = anchorOf(op, doc);
    const generationType: GenerationType = op.generationType ?? "ai_extracted";
    const nodeId = str(op.nodeId);
    const reason = str(op.reason) ?? "";

    if (kind === "add_node") {
      const title = str(op.title);
      const key = str(op.key);
      required(op.type && title && key && op.sourceKey);
      if (!sourceId) return drop(index, "claim", "it cites a document that is not part of this turn");
      if (invalid) notes.push({ code: "ANCHOR_UNRESOLVED", op: index, message: `The lines cited for "${title}" are not in the document; the claim was kept without a line reference.` });
      nodes.push({
        key,
        type: op.type,
        title,
        body: op.body ?? "",
        generationType,
        confidence: op.confidence,
        anchor,
        claimAttribution: { ...attribution, evidence: null },
        frontier: op.frontier ? { nextAction: op.frontier.nextAction, potential: op.frontier.potential, uncertainty: op.frontier.uncertainty } : null,
        sourceId,
        ...(op.status ? { status: op.status } : {}),
        ...(str(op.stopNote) ? { stopNote: str(op.stopNote) } : {}),
      });
      return;
    }
    if (kind === "add_edge") {
      const source = str(op.source);
      const target = str(op.target);
      required(op.edgeType && source && target);
      edges.push({ source, target, type: op.edgeType, generationType });
      return;
    }
    // Every operation on an existing claim names it, gives a reason, and cites lines of a document of this turn.
    required(nodeId && op.sourceKey && op.lineStart != null);
    if (kind !== "attach_source") required(reason);
    if (invalid) return notes.push({ code: "ANCHOR_UNRESOLVED", op: index, nodeId, message: `A proposed ${kind.replace("_", " ")} was dropped: the lines it cites are not in the document.` });
    const grounding = { ...(sourceId ? { sourceId } : {}), anchor };
    if (kind === "attach_source") {
      required(reason);
      if (!sourceId) return drop(index, "evidence attachment", "it cites a document that is not part of this turn");
      nodeOps.push({ kind, nodeId, sourceId, anchor, claimAttribution: attribution, reason });
      return;
    }
    if (kind === "update_node") {
      // An update that changes nothing it names is malformed; a value that already matches is judged later against the map.
      required(str(op.title) || typeof op.body === "string" || op.type || op.confidence !== null);
      const set: Extract<ProducerNodeOp, { kind: "update_node" }>["set"] = {};
      if (str(op.title)) set.title = str(op.title)!;
      if (typeof op.body === "string") set.body = op.body;
      if (op.type) set.type = op.type;
      if (op.confidence !== null) set.confidence = op.confidence;
      nodeOps.push({ kind, nodeId, set, reason, claimAttribution: attribution, ...grounding, generationType });
      return;
    }
    if (kind === "set_status") {
      required(op.status);
      nodeOps.push({ kind, nodeId, status: op.status, stopNote: str(op.stopNote), reason, claimAttribution: attribution, ...grounding });
      return;
    }
    if (kind === "set_frontier") {
      required(op.frontier);
      nodeOps.push({ kind, nodeId, frontier: { nextAction: op.frontier.nextAction, potential: op.frontier.potential, uncertainty: op.frontier.uncertainty }, reason, claimAttribution: attribution, ...grounding });
      return;
    }
    nodeOps.push({ kind: "clear_frontier", nodeId, reason, claimAttribution: attribution, ...grounding });
  });

  const mergeCandidates: NonNullable<ProducerOutput["mergeCandidates"]> = [];
  for (const m of mergeOk.data) {
    if (allowedNodeIds.has(m.existingNodeId)) mergeCandidates.push(m);
    else notes.push({ code: "NODE_NOT_IN_CONTEXT", nodeId: m.existingNodeId, message: "A suggested merge was dropped: it names a claim that was not part of what the assistant was shown." });
  }
  for (const note of (out.notes ?? []).slice(0, MAX_ASSISTANT_NOTES)) {
    if (note.trim()) notes.push({ code: "ASSISTANT_NOTE", message: note.trim().slice(0, MAX_NOTE_CHARS) });
  }
  return { domain: out.domain.trim(), nodes, edges, mergeCandidates, nodeOps, allowedNodeIds, notes, otherOps };
}

/** Accepted endpoints a draft under revision references: they are seeds of the context, so the producer sees them. */
async function draftUnderRevision(repo: SqlGraphRepository, proposalId: string): Promise<{ text: string; acceptedEndpoints: string[] }> {
  const drafts = await repo.draftRows(proposalId);
  const lines: string[] = [];
  for (const n of drafts.nodes.values()) lines.push(JSON.stringify({ t: "draft_node", id: n.id, type: n.type, title: n.title, body: n.body, claim: n.claimAttribution }));
  const accepted = new Set<string>();
  for (const e of drafts.edges.values()) {
    lines.push(JSON.stringify({ t: "draft_edge", id: e.id, source: e.sourceId, target: e.targetId, type: e.type }));
    for (const id of [e.sourceId, e.targetId]) if (!drafts.nodes.has(id)) accepted.add(id);
  }
  return { text: lines.join("\n"), acceptedEndpoints: [...accepted] };
}

/**
 * The agentaab-backed AI organize producer (§4, §6): reads #20 context at the pinned revision, sends one completion
 * to `propose-graph-patch`, checks the release, parses the contract and maps the operations. The v2 release uses
 * a run-scoped validator grant supplied by TurnService.
 */
export class AgentaabPatchProducer implements AiProducer {
  /** The identity this deployment will invoke, recorded on the turn before the first invocation. */
  get capability(): { id: string; release: string | null; schemaVersion: string } {
    return { id: PATCH_CAPABILITY_ID, release: this.config.release ?? null, schemaVersion: this.config.requireStructuredResult ? "2" : PATCH_SCHEMA_VERSION };
  }

  constructor(
    private readonly repo: SqlGraphRepository,
    private readonly config: AgentaabConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async produce(request: AiProducerRequest): Promise<AiProduction> {
    // Built here, not at construction, so a bad setting fails this turn with its real reason instead of every request.
    let client: AgentaabRuntimeClient;
    try {
      client = new AgentaabRuntimeClient(this.config, this.fetchImpl);
    } catch (err) {
      if (err instanceof AgentaabError) throw new ProducerError(err.message, err.code, false, false);
      throw err;
    }
    const { text: documents, keys } = renderDocuments(request.sources);
    // Reading the draft and the map happens before any call to the AI service, so a storage failure here is uncharged and retryable.
    let draft: Awaited<ReturnType<typeof draftUnderRevision>>;
    let context: Awaited<ReturnType<typeof readTurnContext>>;
    try {
      draft = request.refinesProposalId ? await draftUnderRevision(this.repo, request.refinesProposalId) : { text: "", acceptedEndpoints: [] };
      context = await readTurnContext(this.repo, {
        purpose: "patch_matching",
        query: request.sources.map((s) => s.content).join("\n\n"),
        focus: request.focus,
        extraSeedIds: draft.acceptedEndpoints,
        revision: request.baseRevisionSeq,
      });
    } catch (err) {
      if (err instanceof ProducerError) throw err;
      console.error(err);
      throw new ProducerError("The map could not be read for this turn right now. Your input was kept; you can retry.", "CONTEXT_UNAVAILABLE", true, false);
    }
    // Focus ids the producer was not shown are never sent (C5): only ones that made it into the pack.
    const shownFocus = (request.focus.nodeIds ?? []).filter((id) => context.allowedNodeIds.has(id));
    const inputs = PatchInputSchema.parse({
      documents,
      graph_context: context.graphContext,
      draft_under_revision: draft.text,
      user_instruction: "",
      focus: JSON.stringify({ nodeIds: shownFocus, domain: request.focus.domain ?? "" }),
      domain_hint: request.focus.domain?.trim() ?? "",
    });
    // The deployment is pinned to one Capability Release; discovery and the completion must both report exactly it.
    const pinned = client.pinnedRelease;
    if (request.expectedRelease && pinned && request.expectedRelease !== pinned) {
      throw new ProducerError(`This turn was started on capability release ${request.expectedRelease}, but this deployment is now pinned to ${pinned}. Retrying would change the release; submit it again as a new turn.`, "CAPABILITY_RELEASE_MISMATCH", false, false);
    }
    const schema = request.expectedSchemaVersion ?? this.capability.schemaVersion;
    if (schema !== this.capability.schemaVersion) {
      throw new ProducerError(`This turn was started on schema version ${schema}, but this deployment speaks ${this.capability.schemaVersion}. Submit it again as a new turn.`, "CAPABILITY_RELEASE_MISMATCH", false, false);
    }
    if (!pinned) throw new ProducerError("This deployment has no pinned capability release (AGENTAAB_PATCH_RELEASE).", "invalid_configuration", false, false);
    let runtime: Awaited<ReturnType<AgentaabRuntimeClient["discover"]>>;
    try {
      runtime = await client.discover(PATCH_CAPABILITY_ID);
    } catch (err) {
      // Nothing has been invoked yet, so nothing can have been charged.
      if (err instanceof AgentaabError) throw new ProducerError(err.message, err.code, err.status >= 500 || err.status === 429, false);
      throw err;
    }
    if (runtime.release !== pinned) throw releaseMismatch(pinned, runtime.release, false);
    if (runtime.schemaVersion !== null && runtime.schemaVersion !== schema) throw schemaMismatch(schema, runtime.schemaVersion, false);
    if (!runtime.inputProperties) throw new ProducerError(`The published ${PATCH_CAPABILITY_ID} capability does not publish its input schema, so it cannot be verified.`, "capability_schema_unverified", false, false);
    const missing = Object.keys(inputs).filter((k) => !runtime.inputProperties!.has(k));
    if (missing.length) throw new ProducerError(`The published ${PATCH_CAPABILITY_ID} capability does not accept: ${missing.join(", ")}. Publish the current definition.`, "capability_out_of_date", false, false);
    let result: Awaited<ReturnType<AgentaabRuntimeClient["complete"]>>;
    try {
      result = await client.complete(runtime.endpoint, inputs, request.signal, request.runtime);
    } catch (err) {
      if (err instanceof AgentaabError) {
        const retryable = err.status >= 500 || err.status === 429 || err.code === "runtime_unavailable";
        // Once the POST left, a timeout, a 5xx or an unreadable response may still have run (and been charged).
        throw new ProducerError(err.message, err.code, retryable, err.status >= 500 || err.code === "runtime_unavailable");
      }
      throw err;
    }
    // The invocation ran: from here on a failure may have been charged. An artifact is accepted only from the pinned release.
    if (result.release !== pinned) throw releaseMismatch(pinned, result.release, true);
    if (result.schemaVersion !== null && result.schemaVersion !== schema) throw schemaMismatch(schema, result.schemaVersion, true);
    const output = toProducerOutput(result.output, keys, context.allowedNodeIds, this.config.requireStructuredResult ? request.sources : undefined);
    return {
      output,
      manifest: context.manifest,
      producer: {
        capabilityId: PATCH_CAPABILITY_ID,
        capabilityVersion: pinned,
        schemaVersion: schema,
        ...(result.model ? { model: result.model } : {}),
        ...(result.traceId ? { traceId: result.traceId } : {}),
      },
    };
  }
}

function releaseMismatch(pinned: string, reported: string | null, charged: boolean): ProducerError {
  return new ProducerError(
    reported ? `The AI service reports capability release ${reported}, but this deployment is pinned to ${pinned}.` : `The AI service did not report a capability release, but this deployment is pinned to ${pinned}.`,
    "CAPABILITY_RELEASE_MISMATCH",
    false,
    charged,
  );
}

function schemaMismatch(expected: string, reported: string, charged: boolean): ProducerError {
  return new ProducerError(`The AI service reports schema version ${reported}, but this turn expects ${expected}.`, "CAPABILITY_RELEASE_MISMATCH", false, charged);
}
