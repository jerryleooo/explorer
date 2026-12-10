import type { Level, NodeStatus, SourceAnchor } from "../domain/types";
import { EDGE_TYPES, LEVELS, NODE_STATUSES, NODE_TYPES, normalizeClaimOrigin } from "../domain/types";
import { AgentaabError, AgentaabRuntimeClient, type AgentaabConfig } from "../import/agentaabRuntime";
import type { SqlGraphRepository } from "../storage/sqlGraphRepository";
import { readTurnContext } from "./context";
import { ProducerError } from "./errors";
import { PATCH_CAPABILITY_ID, PatchInputSchema, PATCH_OPS, RuntimePatchOutputSchema, type PatchOpName } from "./patchContract";
import type { ProducerEdge, ProducerNode, ProducerNodeOp, ProducerOutput } from "./patchFromOutput";
import type { AiProducer, AiProducerRequest, AiProduction } from "./turnService";
import type { TurnSource } from "./repository";
import type { ValidationNote } from "./types";

const GENERATION = ["ai_extracted", "ai_generated", "ai_transformed"] as const;
type Generation = (typeof GENERATION)[number];
const MAX_ASSISTANT_NOTES = 5;
const MAX_NOTE_CHARS = 300;

/** The turn's documents as the capability reads them: one block per source, every line numbered (S1·L12). */
export function renderDocuments(sources: readonly TurnSource[]): { text: string; keys: Map<string, string> } {
  const keys = new Map<string, string>();
  const blocks = sources.map((s, i) => {
    const key = `S${i + 1}`;
    keys.set(key, s.id);
    const lines = s.content.replace(/\r\n?/g, "\n").split("\n").map((line, n) => `L${n + 1}: ${line}`);
    return `<document key="${key}" name=${JSON.stringify(s.name)} kind="${s.kind}" origin="${s.origin}">\n${lines.join("\n")}\n</document>`;
  });
  return { text: blocks.join("\n\n"), keys };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const line = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null);
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | null => (typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : null);

/**
 * Maps the capability's operations onto the producer output, one operation at a time. A malformed operation is dropped
 * with a note instead of losing the others; an operation the capability must not produce (remove, merge, attribution)
 * is handed on as `otherOps` so the shared normalizer reports it. Nothing here trusts an ID: the shared normalizer
 * checks every existing ID against the context manifest (C5) and every quote against the real source lines.
 */
export function toProducerOutput(raw: unknown, sourcesByKey: ReadonlyMap<string, string>, allowedNodeIds: ReadonlySet<string>): ProducerOutput {
  const parsed = RuntimePatchOutputSchema.safeParse(raw);
  if (!parsed.success) throw new ProducerError("The AI service returned an answer that does not match the contract. Nothing was saved; you can retry.", "report_contract_mismatch", true, true);
  const out = parsed.data;
  const nodes: ProducerNode[] = [];
  const edges: ProducerEdge[] = [];
  const nodeOps: ProducerNodeOp[] = [];
  const otherOps: NonNullable<ProducerOutput["otherOps"]> = [];
  const notes: ValidationNote[] = [];
  const drop = (index: number, what: string, why: string) => notes.push({ code: "OP_MALFORMED", op: index, message: `A proposed ${what} was dropped: ${why}.` });
  const mergeCandidates: NonNullable<ProducerOutput["mergeCandidates"]> = [];

  out.operations.forEach((op, index) => {
    const name = String(op.op ?? "");
    if (!(PATCH_OPS as readonly string[]).includes(name)) {
      otherOps.push({ kind: name || "unknown", ...(str(op.nodeId) ? { nodeId: str(op.nodeId)! } : {}) });
      return;
    }
    const kind = name as PatchOpName;
    const attribution = { origin: normalizeClaimOrigin(op.claimOrigin), speaker: str(op.claimSpeaker), evidence: str(op.reason) };
    const sourceId = sourcesByKey.get(String(op.sourceKey ?? "")) ?? null;
    const start = line(op.lineStart);
    const anchor: SourceAnchor | null = start == null ? null : { lineStart: start, lineEnd: line(op.lineEnd) ?? start, quote: "" };
    const generationType: Generation = oneOf(op.generationType, GENERATION) ?? "ai_extracted";
    const nodeId = str(op.nodeId);
    const reason = str(op.reason) ?? "";

    if (kind === "add_node") {
      const type = oneOf(op.type, NODE_TYPES);
      const title = str(op.title);
      const key = str(op.key);
      if (!type || !title || !key || !sourceId) return drop(index, "claim", !sourceId ? "it cites a document that is not part of this turn" : "it has no key, title or a known type");
      const f = op.frontier && typeof op.frontier === "object" ? (op.frontier as Record<string, unknown>) : null;
      nodes.push({
        key,
        type,
        title,
        body: typeof op.body === "string" ? op.body : "",
        generationType,
        confidence: num(op.confidence),
        anchor,
        claimAttribution: { ...attribution, evidence: null },
        frontier: f ? { nextAction: str(f.nextAction), potential: oneOf(f.potential, LEVELS) as Level | null, uncertainty: oneOf(f.uncertainty, LEVELS) as Level | null } : null,
        sourceId,
        ...(oneOf(op.status, NODE_STATUSES) ? { status: oneOf(op.status, NODE_STATUSES) as NodeStatus } : {}),
        ...(str(op.stopNote) ? { stopNote: str(op.stopNote) } : {}),
      });
      return;
    }
    if (kind === "add_edge") {
      const type = oneOf(op.edgeType, EDGE_TYPES);
      const source = str(op.source);
      const target = str(op.target);
      if (!type || !source || !target) return drop(index, "link", "it has no ends or no known type");
      edges.push({ source, target, type, generationType });
      return;
    }
    if (!nodeId) return drop(index, kind.replace("_", " "), "it names no claim");
    if (kind === "attach_source") {
      if (!sourceId) return drop(index, "evidence attachment", "it cites a document that is not part of this turn");
      nodeOps.push({ kind, nodeId, sourceId, anchor, claimAttribution: attribution, reason });
      return;
    }
    if (!reason) return drop(index, kind.replace("_", " "), "it gives no reason");
    if (kind === "update_node") {
      const set: Extract<ProducerNodeOp, { kind: "update_node" }>["set"] = {};
      if (str(op.title)) set.title = str(op.title)!;
      if (typeof op.body === "string") set.body = op.body;
      if (oneOf(op.type, NODE_TYPES)) set.type = oneOf(op.type, NODE_TYPES)!;
      if (num(op.confidence) !== null) set.confidence = num(op.confidence);
      nodeOps.push({ kind, nodeId, set, reason, claimAttribution: attribution, ...(sourceId ? { sourceId } : {}), anchor, generationType });
      return;
    }
    if (kind === "set_status") {
      const status = oneOf(op.status, NODE_STATUSES);
      if (!status) return drop(index, "status change", "it has no known status");
      nodeOps.push({ kind, nodeId, status, stopNote: str(op.stopNote), reason, claimAttribution: attribution });
      return;
    }
    if (kind === "set_frontier") {
      const f = op.frontier && typeof op.frontier === "object" ? (op.frontier as Record<string, unknown>) : null;
      if (!f) return drop(index, "frontier change", "it has no frontier");
      nodeOps.push({ kind, nodeId, frontier: { nextAction: str(f.nextAction), potential: oneOf(f.potential, LEVELS) as Level | null, uncertainty: oneOf(f.uncertainty, LEVELS) as Level | null }, reason, claimAttribution: attribution });
      return;
    }
    nodeOps.push({ kind: "clear_frontier", nodeId, reason, claimAttribution: attribution });
  });

  for (const m of out.mergeCandidates ?? []) {
    const c = m as Record<string, unknown>;
    if (str(c?.key) && str(c?.existingNodeId) && allowedNodeIds.has(str(c.existingNodeId)!)) {
      mergeCandidates.push({ key: str(c.key)!, existingNodeId: str(c.existingNodeId)!, likelihood: Math.min(1, Math.max(0, num(c.likelihood) ?? 0.5)), reason: str(c.reason) ?? "" });
    }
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
 * to `propose-graph-patch`, checks the release, parses the contract and maps the operations. Single-completion path
 * only: the tool path needs #21 and agentaab #1472/#1473 (§6.1) and is not simulated.
 */
export class AgentaabPatchProducer implements AiProducer {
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
    const draft = request.refinesProposalId ? await draftUnderRevision(this.repo, request.refinesProposalId) : { text: "", acceptedEndpoints: [] };
    const context = await readTurnContext(this.repo, {
      purpose: "patch_matching",
      query: request.sources.map((s) => s.content).join("\n\n"),
      focus: request.focus,
      extraSeedIds: draft.acceptedEndpoints,
      revision: request.baseRevisionSeq,
    });
    const inputs = PatchInputSchema.parse({
      documents,
      graph_context: context.graphContext,
      draft_under_revision: draft.text,
      user_instruction: "",
      focus: JSON.stringify({ nodeIds: request.focus.nodeIds ?? [], domain: request.focus.domain ?? "" }),
      domain_hint: request.focus.domain?.trim() ?? "",
    });
    try {
      const runtime = await client.discover(PATCH_CAPABILITY_ID);
      const pinned = client.pinnedRelease;
      if (pinned && runtime.release && runtime.release !== pinned) throw releaseMismatch(pinned, runtime.release);
      if (runtime.inputProperties) {
        const missing = Object.keys(inputs).filter((k) => !runtime.inputProperties!.has(k));
        if (missing.length) throw new ProducerError(`The published ${PATCH_CAPABILITY_ID} capability does not accept: ${missing.join(", ")}. Publish the current definition.`, "capability_out_of_date", false, false);
      }
      const result = await client.complete(runtime.endpoint, inputs, request.signal);
      if (pinned && result.release && result.release !== pinned) throw releaseMismatch(pinned, result.release);
      const output = toProducerOutput(result.output, keys, context.allowedNodeIds);
      return {
        output,
        manifest: context.manifest,
        producer: {
          capabilityId: PATCH_CAPABILITY_ID,
          capabilityVersion: result.release ?? runtime.release ?? "1",
          ...(result.model ? { model: result.model } : {}),
          ...(result.traceId ? { traceId: result.traceId } : {}),
        },
      };
    } catch (err) {
      if (err instanceof ProducerError) throw err;
      if (err instanceof AgentaabError) {
        const retryable = err.status >= 500 || err.status === 429 || err.code === "runtime_unavailable";
        throw new ProducerError(err.message, err.code, retryable, err.code === "runtime_unavailable");
      }
      throw err;
    }
  }
}

function releaseMismatch(pinned: string, reported: string): ProducerError {
  return new ProducerError(`The AI service reports capability release ${reported}, but this deployment is pinned to ${pinned}.`, "CAPABILITY_RELEASE_MISMATCH", false, false);
}
