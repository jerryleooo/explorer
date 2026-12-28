import { applyPatch, validatePatch } from "../domain/patch";
import { materializePatchInputs } from "../domain/patchAdmission";
import { UnprocessableError, type NewPatchOpInput } from "../domain/repository";
import type { ExplorationEdge, ExplorationNode, Graph, NodeSourceAnchor } from "../domain/types";
import { quoteOfLines, sanitizeClaimAttribution } from "../import/extraction";
import { RetrievalError } from "../retrieval/errors";
import { toBytes } from "../retrieval/evidence";
import { AnchorWindows, NodeStates, Round } from "../retrieval/reader";
import { Session, type Planned } from "../retrieval/session";
import { LINES_PER_BLOCK, splitLines } from "../retrieval/sourceLines";
import { ACCEPTED_EDGE, anchorFromRow, anchorsByIds, edgeFromRow, idChunk, inducedBlock, INDUCED_BLOCK, sourceLineBlocks, sourceSpan } from "../retrieval/statements";
import { DEFAULT_LIMITS, type EvidenceRef } from "../retrieval/types";
import type { SqlDatabase } from "../storage/sql";
import { chunkArray, extractorProvenance } from "../storage/sqlHelpers";
import { parsePatchOpInput } from "../../worker/validation";
import { canonicalJson, sha256Hex } from "./canonical";
import { parseToolInput } from "./schemas";
import type { ToolGrant } from "./types";

export const VALIDATOR = { contract: "explorer-patch/v1" as const, version: "1" };
export const NOTICE = "Structural validation only. Not an approval, not a commit, not a statement that the content is true.";
const CANDIDATE_SOURCE = "src_candidate";
const LIMITS = { incidentEdgesPerOp: 500, nodes: 1_000, edges: 2_000, anchors: 400, sources: 50, sourceBytes: 1024 * 1024, anchorLines: 200 };

type Status = "valid" | "invalid" | "stale" | "unavailable";
interface Diagnostic { code: string; opId: string | null; path: string | null; message: string; repairable: boolean }
type Drift = { type: string; id: string };

const diag = (code: string, opId: string | null, path: string | null, message: string, repairable = true): Diagnostic => ({ code, opId, path, message: message.replace(/"[^"]*"/g, '"…"').slice(0, 300), repairable });

class Unavailable extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");
function edgesByIds(ws: string, ids: string[]): Planned[] {
  return chunkArray(ids, idChunk(1)).map((chunk) => ({ label: "edges_by_id", sql: `SELECT * FROM edges WHERE ${ACCEPTED_EDGE} AND id IN (${marks(chunk.length)})`, params: [ws, ...chunk], reserve: chunk.length }));
}
function incident(ws: string, nodeId: string, dir: "out" | "in", limit: number): Planned {
  const col = dir === "out" ? "source_node_id" : "target_node_id";
  // `ORDER BY type, id` follows idx_edges_acc_{src,tgt}_type, so a hub's window stops early instead of sorting every edge.
  return { label: `incident_${dir}`, sql: `SELECT * FROM edges WHERE ${ACCEPTED_EDGE} AND ${col} = ? ORDER BY type, id LIMIT ?`, params: [ws, nodeId, limit], reserve: limit };
}

interface Plan {
  nodeIds: Set<string>;
  edgeIds: Set<string>;
  removed: Set<string>;
  merged: Set<string>;
}

function planOf(ops: readonly NewPatchOpInput[]): Plan {
  const p: Plan = { nodeIds: new Set(), edgeIds: new Set(), removed: new Set(), merged: new Set() };
  for (const op of ops) {
    switch (op.kind) {
      case "add_node":
        // An explicit new ID is read too: a visible collision is #6's verdict, and a later write to it is drift.
        if (op.node.id) p.nodeIds.add(op.node.id);
        if (op.possibleDuplicateOf) p.nodeIds.add(op.possibleDuplicateOf.nodeId);
        break;
      case "add_edge":
        if (op.edge.id) p.edgeIds.add(op.edge.id);
        p.nodeIds.add(op.edge.sourceId);
        p.nodeIds.add(op.edge.targetId);
        break;
      case "update_edge":
      case "remove_edge":
        p.edgeIds.add(op.edgeId);
        break;
      case "merge_nodes":
        p.nodeIds.add(op.fromId);
        p.nodeIds.add(op.intoId);
        p.merged.add(op.fromId);
        p.merged.add(op.intoId);
        break;
      case "remove_node":
        p.nodeIds.add(op.nodeId);
        p.removed.add(op.nodeId);
        break;
      default:
        p.nodeIds.add(op.nodeId);
    }
  }
  return p;
}

interface Closure {
  graph: Graph;
  anchors: NodeSourceAnchor[];
  touched: { nodes: Set<string>; edges: Set<string>; anchorNodes: Set<string> };
  proven: Set<string>;
  untriedRefs: number[];
}

/** Bounded read of exactly what #6's validator needs, at r, with #20's overlay reads (§5.5 step 2). */
async function loadClosure(session: Session, plan: Plan, refs: readonly EvidenceRef[]): Promise<Closure> {
  const ws = session.ws;
  const states = new NodeStates(session);
  const edgeStates = new Map<string, ExplorationEdge | null>();
  // Read when used, never copied early: every round that reads edges is judged against the delta known after that round.
  const edgeDeltaNow = () => new Map(session.deltaOf("edge").map((c) => [c.entityId, c] as const));
  const refAnchors = new Map<string, NodeSourceAnchor | null>();
  const anchorRead = new Set<string>();
  const windows = new AnchorWindows(session);
  const incidentNodes = [...new Set([...plan.removed, ...plan.merged])];
  const anchorNodes = new Set([...plan.removed, ...[...plan.merged].filter((id) => id !== undefined)]);

  // The incident windows of every removed or merged node are reserved together, before anything is read.
  if (incidentNodes.length * 2 * (LIMITS.incidentEdgesPerOp + 1) > session.limits.maxRowsExamined / 4) throw new Unavailable("LIMIT_EXCEEDED", "the patch removes or merges too many nodes to read their edges");
  const round1 = new Round();
  states.want(round1, [...plan.nodeIds, ...refs.map((r) => r.nodeId)]);
  for (const stmt of edgesByIds(ws, [...plan.edgeIds])) {
    const ids = stmt.params.slice(1) as string[];
    round1.add(stmt, (rows) => {
      if (!rows) return;
      const live = new Map(rows.map((r) => edgeFromRow(r)).map((e) => [e.id, e] as const));
      for (const id of ids) edgeStates.set(id, session.stateOf<ExplorationEdge>("edge", id, live.get(id) ?? null));
    });
  }
  const live = new Map<string, ExplorationEdge[]>();
  for (const nodeId of incidentNodes) {
    for (const dir of ["out", "in"] as const) {
      round1.add(incident(ws, nodeId, dir, LIMITS.incidentEdgesPerOp + 1), (rows) => {
        if (!rows) return;
        const list = rows.map((r) => edgeFromRow(r));
        if (list.length > LIMITS.incidentEdgesPerOp) throw new Unavailable("LIMIT_EXCEEDED", `node ${nodeId} has more than ${LIMITS.incidentEdgesPerOp} incident edges`);
        live.set(`${nodeId}|${dir}`, list);
      });
    }
  }
  for (const nodeId of anchorNodes) windows.want(round1, nodeId, LIMITS.anchors / 2);
  const refAnchorIds = [...new Set(refs.flatMap((r) => (r.anchorId ? [r.anchorId] : [])))];
  for (const stmt of anchorsByIds(ws, refAnchorIds)) {
    const ids = stmt.params.slice(1) as string[];
    round1.add(stmt, (rows) => {
      if (!rows) return;
      const found = new Map(rows.map((r) => anchorFromRow(r)).map((a) => [a.id, a] as const));
      for (const id of ids) {
        refAnchors.set(id, session.stateOf<NodeSourceAnchor>("anchor", id, found.get(id) ?? null));
        anchorRead.add(id);
      }
    });
  }
  await round1.run(session);
  const edgeDelta = edgeDeltaNow(); // incident windows were read with the changes of this very round

  // Incident edges at r: live rows the delta did not touch, plus the delta's `before` states (§6.2 cutoff rule).
  const edges = new Map<string, ExplorationEdge>();
  for (const [id, e] of edgeStates) if (e) edges.set(id, e);
  for (const nodeId of incidentNodes) {
    for (const dir of ["out", "in"] as const) {
      for (const e of live.get(`${nodeId}|${dir}`) ?? []) if (!edgeDelta.has(e.id)) edges.set(e.id, e);
    }
    for (const c of edgeDelta.values()) {
      const before = c.before as ExplorationEdge | null;
      if (before && (before.sourceId === nodeId || before.targetId === nodeId)) edges.set(before.id, before);
    }
  }
  // The cap is on a node's unique incident edges at r (both directions together, delta-restored ones included).
  for (const nodeId of incidentNodes) {
    let n = 0;
    for (const e of edges.values()) if (e.sourceId === nodeId || e.targetId === nodeId) n++;
    if (n > LIMITS.incidentEdgesPerOp) throw new Unavailable("LIMIT_EXCEEDED", `node ${nodeId} has more than ${LIMITS.incidentEdgesPerOp} incident edges`);
  }
  const anchors: NodeSourceAnchor[] = [];
  for (const nodeId of anchorNodes) {
    const w = windows.result.get(nodeId);
    if (w && !w.exact) throw new Unavailable("LIMIT_EXCEEDED", `node ${nodeId} has too many anchors`);
    anchors.push(...(w?.items ?? []));
  }

  // Round 2: the other endpoints, and the edges among the nodes the patch names (duplicate checks).
  const round2 = new Round();
  const endpoints = [...edges.values()].flatMap((e) => [e.sourceId, e.targetId]);
  states.want(round2, endpoints);
  await round2.run(session);
  const direct = [...plan.nodeIds].filter((id) => states.get(id));
  const inducedRows: ExplorationEdge[] = [];
  const round3 = new Round();
  const chunks = chunkArray(direct, INDUCED_BLOCK);
  if (chunks.length * chunks.length > 16) throw new Unavailable("LIMIT_EXCEEDED", "the patch names too many nodes for the duplicate-edge check");
  for (const s of chunks) {
    for (const t of chunks) {
      round3.add(inducedBlock(ws, s, t, LIMITS.edges + 1), (rows) => {
        if (!rows) return;
        if (rows.length > LIMITS.edges) throw new Unavailable("LIMIT_EXCEEDED", "too many edges among the referenced nodes");
        for (const r of rows) inducedRows.push(edgeFromRow(r));
      });
    }
  }
  await round3.run(session);
  // This round's rows are judged against the changes known after this round (an edge written between rounds 1 and 3 shows up here).
  const delta3 = edgeDeltaNow();
  const set = new Set(direct);
  for (const e of inducedRows) if (!delta3.has(e.id)) edges.set(e.id, e);
  for (const c of delta3.values()) {
    const before = c.before as ExplorationEdge | null;
    if (before && set.has(before.sourceId) && set.has(before.targetId)) edges.set(before.id, before);
  }

  const nodes = [...states.states.values()].filter((n): n is ExplorationNode => n !== null).filter((n) => plan.nodeIds.has(n.id) || endpoints.includes(n.id));
  if (nodes.length > LIMITS.nodes) throw new Unavailable("LIMIT_EXCEEDED", "closure node limit");
  if (edges.size > LIMITS.edges) throw new Unavailable("LIMIT_EXCEEDED", "closure edge limit");
  if (anchors.length > LIMITS.anchors) throw new Unavailable("LIMIT_EXCEEDED", "closure anchor limit");

  // Evidence refs (§5.5): resolved from the association visible at r, never from source bytes.
  const proven = new Set<string>();
  const untriedRefs: number[] = [];
  refs.forEach((ref, i) => {
    if (states.unknown.has(ref.nodeId) || (ref.anchorId && !anchorRead.has(ref.anchorId))) return void untriedRefs.push(i);
    const node = states.get(ref.nodeId);
    if (!node) return;
    if (ref.anchorId) {
      const a = refAnchors.get(ref.anchorId);
      if (a && a.nodeId === ref.nodeId && a.sourceId === ref.sourceId && a.anchor) proven.add(ref.sourceId);
    } else if (node.provenance.sourceId === ref.sourceId && node.provenance.anchor) proven.add(ref.sourceId);
  });

  const touchedEdges = new Set([...plan.edgeIds, ...[...edges.keys()]]);
  return { graph: { nodes, edges: [...edges.values()] }, anchors, touched: { nodes: new Set([...plan.nodeIds]), edges: touchedEdges, anchorNodes }, proven, untriedRefs };
}

/** Exact anchor check (§5.5 step 4): lines and quote of every cited span on an authorized source, in UTF-8 bytes. */
async function checkAnchors(session: Session, items: Array<{ opId: string; sourceId: string; lineStart: number; lineEnd: number; quote: string }>): Promise<Diagnostic[]> {
  const out: Diagnostic[] = [];
  const todo: typeof items = [];
  for (const it of items) {
    const n = it.lineEnd - it.lineStart + 1;
    if (!Number.isInteger(it.lineStart) || !Number.isInteger(it.lineEnd) || it.lineStart < 1 || it.lineEnd < it.lineStart || n > LIMITS.anchorLines) out.push(diag("ANCHOR_OUT_OF_RANGE", it.opId, "anchor", "anchor lines are out of range or span more than 200 lines"));
    else todo.push(it);
  }
  if (new Set(todo.map((t) => t.sourceId)).size > LIMITS.sources) throw new Unavailable("LIMIT_EXCEEDED", "too many sources to check");
  const ws = session.ws;
  const spans = new Map<(typeof todo)[number], { from: number; to: number; b0: number } | null>();
  const offsetsOf = new Map<(typeof todo)[number], Map<number, number>>();
  // The terminal row (`block = ceil(lineCount / 128)`) bounds the source: a span beyond it is out of range, a span inside
  // it with a missing row is an unreadable index. Never the same verdict.
  const terminal = new Map<string, number | null>();
  const a = new Round();
  for (const sourceId of new Set(todo.map((t) => t.sourceId))) {
    // The last indexed row is only the end of the source if it says so: its offset must be the source's byte length + 1
    // (a partial index write can lose the terminal row itself, which would otherwise read as "the source ends here").
    a.add(
      {
        label: "source_terminal_block",
        // Bounded probe, not a length: the terminal offset is the end of the source exactly when the byte just before it
        // exists and the byte at it does not. At most two source bytes are touched and charged, whatever the source size.
        sql: `SELECT g.block AS m, (SELECT CASE WHEN LENGTH(substr(CAST(content AS BLOB), g.byte_offset, 1)) = 0 AND (g.byte_offset = 1 OR LENGTH(substr(CAST(content AS BLOB), g.byte_offset - 1, 1)) = 1) THEN 1 ELSE 0 END FROM sources WHERE id = ? AND workspace_id = ?) AS ok FROM graph_source_lines g WHERE g.workspace_id = ? AND g.source_id = ? ORDER BY g.block DESC LIMIT 1`,
        params: [sourceId, ws, ws, sourceId],
        reserve: 1,
        bytes: 2,
      },
      (rows) => {
        if (!rows) return;
        const r = rows[0] as { m: number; ok: number | null } | undefined;
        terminal.set(sourceId, r && Number(r.ok) === 1 ? Number(r.m) : null);
      },
    );
  }
  for (const it of todo) {
    const b0 = Math.floor((it.lineStart - 1) / LINES_PER_BLOCK);
    const b1 = Math.floor((it.lineEnd - 1) / LINES_PER_BLOCK);
    a.add(sourceLineBlocks(ws, it.sourceId, b0, b1 + 1), (rows) => {
      if (rows) offsetsOf.set(it, new Map(rows.map((r) => [(r as { block: number }).block, (r as { byte_offset: number }).byte_offset])));
    });
  }
  await a.run(session);
  for (const it of todo) {
    if (!terminal.has(it.sourceId) || !offsetsOf.has(it)) throw new Unavailable("LIMIT_EXCEEDED", "source reads were skipped by the work caps");
    const top = terminal.get(it.sourceId);
    if (top === null || top === undefined) throw new Unavailable("SOURCE_UNAVAILABLE", "the line index of a cited source is missing or truncated");
    const b0 = Math.floor((it.lineStart - 1) / LINES_PER_BLOCK);
    const b1 = Math.floor((it.lineEnd - 1) / LINES_PER_BLOCK);
    if (b0 >= top) {
      spans.set(it, null); // beyond the end of the source
      continue;
    }
    const offsets = offsetsOf.get(it)!;
    for (let blk = b0; blk <= Math.min(b1 + 1, top); blk++) if (!offsets.has(blk)) throw new Unavailable("SOURCE_UNAVAILABLE", "the line index of a cited source is incomplete");
    spans.set(it, { from: offsets.get(b0)!, to: offsets.get(Math.min(b1 + 1, top))!, b0 });
  }
  const b = new Round();
  const text = new Map<(typeof todo)[number], string | null>();
  const unreadable = new Set<(typeof todo)[number]>();
  for (const it of todo) {
    const sp = spans.get(it);
    if (!sp || sp.to <= sp.from) {
      if (!spans.has(it)) throw new Unavailable("LIMIT_EXCEEDED", "source reads were skipped by the work caps");
      out.push(diag("ANCHOR_OUT_OF_RANGE", it.opId, "anchor", "anchor lines are outside the source"));
      continue;
    }
    b.add(sourceSpan(ws, it.sourceId, sp.from, sp.to - sp.from), (rows) => {
      if (!rows) return;
      // The D1 binding returns a BLOB as an array of numbers, node:sqlite as a Uint8Array: one shared conversion for both.
      const bytes = rows[0] ? toBytes((rows[0] as { chunk: unknown }).chunk) : null;
      if (!bytes) return void unreadable.add(it);
      try {
        text.set(it, new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
      } catch {
        unreadable.add(it); // a source that is not valid UTF-8 at the cited span cannot be compared
      }
    });
  }
  if (b.size) await b.run(session);
  for (const it of todo) {
    const sp = spans.get(it);
    if (!sp || sp.to <= sp.from) continue;
    if (unreadable.has(it)) throw new Unavailable("SOURCE_UNAVAILABLE", "the bytes of a cited source cannot be read");
    if (!text.has(it)) throw new Unavailable("LIMIT_EXCEEDED", "source reads were skipped by the work caps");
    const body = text.get(it);
    const count = it.lineEnd - it.lineStart + 1;
    const skip = it.lineStart - (sp.b0 * LINES_PER_BLOCK + 1);
    const lines = body === null || body === undefined ? [] : splitLines(body).slice(skip, skip + count);
    if (body !== null && body !== undefined && lines.length < count) out.push(diag("ANCHOR_OUT_OF_RANGE", it.opId, "anchor", "anchor lines are outside the source"));
    else if (body === null || body === undefined || quoteOfLines(lines) !== it.quote) out.push(diag("ANCHOR_QUOTE_MISMATCH", it.opId, "anchor.quote", "the quote is not the text of the cited lines"));
  }
  return out;
}

/** The operation as admission will read it: the defaults `materializePatchInputs` applies are written out. */
function normalizeOp(op: NewPatchOpInput): unknown {
  const common = { opId: op.opId ?? null, dependsOn: op.dependsOn ?? [] };
  switch (op.kind) {
    case "add_node": {
      const n = op.node;
      return {
        ...common,
        kind: op.kind,
        possibleDuplicateOf: op.possibleDuplicateOf ?? null,
        node: { ...n, id: n.id ?? null, body: n.body ?? "", status: n.status ?? "open", stopNote: n.stopNote ?? null, confidence: n.confidence ?? null, domain: n.domain ?? "", generationType: n.generationType ?? "import", sourceId: n.sourceId ?? null, anchor: n.anchor ?? null, frontier: n.frontier ?? null, x: n.x ?? null, y: n.y ?? null, claimAttribution: n.claimAttribution ?? sanitizeClaimAttribution(undefined, n.generationType ?? "import") },
      };
    }
    case "add_edge":
      return { ...common, kind: op.kind, edge: { ...op.edge, id: op.edge.id ?? null, generationType: op.edge.generationType ?? "import" } };
    case "attach_source":
      return { ...common, ...op, anchor: op.anchor ?? null, claimAttribution: op.claimAttribution ?? sanitizeClaimAttribution(undefined, "import") };
    default: {
      // `expect` defaults are filled by admission from the target, so they are digested from the materialized operation.
      const { expect: _expect, ...rest } = op as { expect?: unknown } & Record<string, unknown>;
      void _expect;
      return { ...common, ...rest };
    }
  }
}

export async function runValidatePatch(
  db: SqlDatabase,
  grant: ToolGrant,
  args: unknown,
  opts: { toolCallId: string | null; deadlineMs: number; now: () => Date; log?: (l: Record<string, unknown>) => void },
) {
  const input = parseToolInput("graph_validate_patch", args);
  if (input.revision && (input.revision.seq !== grant.revision.seq || input.revision.revisionId !== grant.revision.revisionId)) {
    const { ToolError } = await import("./errors");
    throw new ToolError("REVISION_NOT_GRANTED");
  }
  return validatePatchAtRevision(db, {
    workspaceId: grant.workspaceId,
    principalId: grant.principalId,
    revision: grant.revision,
    producingClaimOrigin: grant.producingClaimOrigin,
    producingSpeaker: null,
    taskSourceIds: grant.turnSourceIds,
  }, input, opts);
}

/** Pure validation shared by the authorized tool and the evaluator at its authoritative S0. */
export async function validatePatchAtRevision(
  db: SqlDatabase,
  context: {
    workspaceId: ToolGrant["workspaceId"];
    principalId: ToolGrant["principalId"];
    revision: ToolGrant["revision"];
    producingClaimOrigin: ToolGrant["producingClaimOrigin"];
    producingSpeaker: string | null;
    taskSourceIds: readonly string[];
  },
  input: ReturnType<typeof parseToolInput<"graph_validate_patch">>,
  opts: { toolCallId: string | null; deadlineMs: number; now: () => Date; log?: (l: Record<string, unknown>) => void },
) {
  const { revision: baseRevision, producingClaimOrigin, producingSpeaker } = context;

  // Schema and normalization: the parser `POST /api/patches` uses. Failures are diagnostics, not exceptions.
  // That parser drops `node.sourceId` (the proposal route supplies one itself); here an explicit citation is kept so it can be checked.
  const diagnostics: Diagnostic[] = [];
  const ops: NewPatchOpInput[] = [];
  const normalized: unknown[] = [];
  input.operations.forEach((raw, i) => {
    try {
      const op = parsePatchOpInput(raw);
      if (op.kind === "attach_source" && !op.sourceId) diagnostics.push(diag("INVALID_ARGS", op.opId ?? null, `operations[${i}].sourceId`, "attach_source requires an explicit sourceId"));
      if (op.kind === "add_node") {
        const cited = (raw as { node?: { sourceId?: unknown } }).node?.sourceId;
        if (cited !== undefined) {
          if (typeof cited !== "string" || cited === "") throw new Error("node.sourceId must be a non-empty string");
          op.node.sourceId = cited;
        }
      }
      const norm = normalizeOp(op);
      ops.push(op);
      normalized.push(norm);
    } catch (err) {
      diagnostics.push(diag("SCHEMA_INVALID", null, `operations[${i}]`, err instanceof Error ? err.message : "invalid operation"));
      normalized.push({ malformed: raw });
    }
  });
  const byKind: Record<string, number> = {};
  for (const op of ops) byKind[op.kind] = (byKind[op.kind] ?? 0) + 1;
  // The digest identifies what received the diagnostics: every operation, malformed ones as received, defaults filled as #6 admission fills them.
  // Once the candidate is materialized, the digest also covers what admission derives from it (defaulted `expect`, generated operations).
  let derived: unknown = null;
  const base = { baseRevision, counts: { operations: input.operations.length, byKind }, validator: VALIDATOR, notice: NOTICE };
  const finish = async (status: Status, head: { seq: number; drift: Drift[] }, d: Diagnostic[]) => ({
    status,
    candidateDigest: "sha256:" + (await sha256Hex(canonicalJson({ contract: VALIDATOR.contract, baseRevision, producingClaimOrigin, operations: normalized, derived }))),
    ...base,
    head,
    diagnostics: d.slice(0, 100).map((x) => ({ ...x, message: x.message.slice(0, 300) })),
  });
  if (diagnostics.length) return finish("invalid", { seq: baseRevision.seq, drift: [] }, diagnostics);

  const session = new Session(
    db,
    { workspaceId: context.workspaceId, principal: { kind: "agent_grant", id: context.principalId }, pinnedRevision: baseRevision },
    { ...DEFAULT_LIMITS, deadlineMs: opts.deadlineMs, maxSourceBytes: LIMITS.sourceBytes },
    { seq: baseRevision.seq, revisionId: baseRevision.revisionId, fromCursor: false },
    { useIndex: false, now: () => Date.now(), queryId: opts.toolCallId ?? "validate" },
  );
  const unavailable = (code: string, message: string) => finish("unavailable", { seq: Math.max(session.head, baseRevision.seq), drift: [] }, [diag(code, null, null, message, false)]);
  try {
    const plan = planOf(ops);
    const closure = await loadClosure(session, plan, input.sourceRefs ?? []);
    if (closure.untriedRefs.length || session.partial.size) {
      return finish("unavailable", { seq: session.head, drift: [] }, [diag("LIMIT_EXCEEDED", null, "sourceRefs", `evidence refs not resolved (work cap): ${closure.untriedRefs.join(", ") || "closure"}`, false)]);
    }
    const authorized = new Set([...closure.proven, ...context.taskSourceIds]);

    let counter = 0;
    let materialized;
    try {
      materialized = materializePatchInputs(ops, {
        acceptedNodes: new Map(closure.graph.nodes.map((n) => [n.id, n])),
        acceptedEdges: closure.graph.edges,
        newId: () => `tmp_${++counter}`,
        ts: opts.now().toISOString(),
        proposalId: "tool_candidate",
        sourceId: CANDIDATE_SOURCE,
        domain: "",
        extractorProvenance: extractorProvenance({ capabilityId: "typed-patch", capabilityVersion: "1" }),
        sessionId: null,
        sanitizeClaimAttribution,
      });
    } catch (err) {
      if (err instanceof UnprocessableError) {
        const opId = typeof err.details?.opId === "string" ? err.details.opId : null;
        return finish("invalid", { seq: session.head, drift: [] }, [diag(err.code ?? "INVALID_PATCH", opId, null, err.message)]);
      }
      throw err;
    }
    derived = materialized.operations.map((o) => ({ id: o.id, op: o.op, dependsOn: o.dependsOn }));
    const offset = materialized.operations.length - ops.length;
    const opIdOf = (i: number) => materialized.operations[offset + i]!.id;

    const validation = validatePatch(materialized.operations, closure.graph, materialized.draftNodes, materialized.draftEdges, {
      validSourceIds: new Set([...authorized, CANDIDATE_SOURCE]),
      producingClaimOrigin,
      producingSpeaker,
    });
    const unauthorizedOps = new Set<string>();
    const anchorItems: Array<{ opId: string; sourceId: string; lineStart: number; lineEnd: number; quote: string }> = [];
    const nodeAtR = new Map(closure.graph.nodes.map((n) => [n.id, n] as const));
    const unauthorized = (i: number, path: string) => {
      unauthorizedOps.add(opIdOf(i));
      // The same code and message whether the source is draft-only, foreign, newer than r or unknown: no existence leak.
      diagnostics.push(diag("SOURCE_NOT_FOUND", opIdOf(i), path, "the source is not authorized for this grant"));
    };
    ops.forEach((op, i) => {
      if (op.kind === "update_node" && (op.set as { sourceRefs?: unknown }).sourceRefs !== undefined) {
        const refs = (op.set as { sourceRefs?: unknown }).sourceRefs;
        // Keeping an ID the node already carries is not a new claim, but only for the node's single `sourceRefs` write:
        // with several, an earlier one may have removed the ID and a later one would be re-adding it (as #26's evaluator rules).
        const writes = ops.filter((o) => o.kind === "update_node" && o.nodeId === op.nodeId && (o.set as { sourceRefs?: unknown }).sourceRefs !== undefined).length;
        const retained = new Set(writes === 1 ? (nodeAtR.get(op.nodeId)?.sourceRefs ?? []) : []);
        if (!Array.isArray(refs) || refs.some((r) => typeof r !== "string")) diagnostics.push(diag("INVALID_ARGS", opIdOf(i), "set.sourceRefs", "sourceRefs must be an array of strings"));
        else if (refs.some((r) => !retained.has(r) && !authorized.has(r))) unauthorized(i, "set.sourceRefs");
        return;
      }
      const anchor = op.kind === "attach_source" ? op.anchor : op.kind === "add_node" ? op.node.anchor : null;
      const sourceId = op.kind === "attach_source" ? op.sourceId : op.kind === "add_node" ? op.node.sourceId : undefined;
      if (!sourceId) {
        // An anchor says where in a source a claim sits; without a source to check it against it cannot be accepted.
        if (anchor) unauthorized(i, "sourceId");
        return;
      }
      if (!authorized.has(sourceId)) return unauthorized(i, "sourceId");
      if (anchor) anchorItems.push({ opId: opIdOf(i), sourceId, lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, quote: anchor.quote });
    });
    // An explicit new ID that already exists at r: admission's insert fails on it (`INVALID_PATCH`), so the tool says so too.
    const edgeAtR = new Set(closure.graph.edges.map((e) => e.id));
    ops.forEach((op, i) => {
      if ((op.kind === "add_node" && op.node.id && nodeAtR.has(op.node.id)) || (op.kind === "add_edge" && op.edge.id && edgeAtR.has(op.edge.id))) {
        diagnostics.push(diag("INVALID_PATCH", opIdOf(i), op.kind === "add_node" ? "node.id" : "edge.id", "an id in this patch is already in use"));
      }
    });
    for (const e of validation.errors) {
      if (e.code === "DANGLING_REFERENCE" && unauthorizedOps.has(e.opId) && e.message.startsWith("source ")) continue;
      diagnostics.push(diag(e.code, e.opId, e.field ?? null, e.message));
    }
    if (validation.valid) {
      const effect = applyPatch(closure.graph, materialized.operations, materialized.draftNodes, materialized.draftEdges, {
        ts: opts.now().toISOString(),
        revisionId: "",
        revisionSeq: baseRevision.seq + 1,
        newId: () => "",
        anchors: closure.anchors,
      });
      for (const v of effect.violations) diagnostics.push(diag(v.code, v.opId, v.field ?? null, v.message));
    }
    if (anchorItems.length) diagnostics.push(...(await checkAnchors(session, anchorItems)));
    if (session.partial.size) return unavailable("LIMIT_EXCEEDED", "a read was skipped by the work caps");

    // Head drift: changes after r to anything the patch reads or writes (#20 delta rule).
    const drift = new Map<string, Drift>();
    const t = closure.touched;
    for (const c of session.changes) {
      if (c.seq <= baseRevision.seq) continue;
      const side = [c.before, c.after] as Array<{ nodeId?: string; sourceId?: string; targetId?: string } | null>;
      const hit =
        ((c.entityType === "node" || c.entityType === "frontier") && t.nodes.has(c.entityId)) ||
        (c.entityType === "edge" && (t.edges.has(c.entityId) || side.some((x) => x && x.sourceId && x.targetId && t.nodes.has(x.sourceId) && t.nodes.has(x.targetId)) || side.some((s) => s && ((s.sourceId && plan.removed.has(s.sourceId)) || (s.targetId && plan.removed.has(s.targetId)) || (s.sourceId && plan.merged.has(s.sourceId)) || (s.targetId && plan.merged.has(s.targetId)))))) ||
        (c.entityType === "anchor" && side.some((s) => s?.nodeId && t.anchorNodes.has(s.nodeId)));
      if (hit) drift.set(`${c.entityType}|${c.entityId}`, { type: c.entityType === "frontier" ? "node" : c.entityType, id: c.entityId });
    }
    const driftList = [...drift.values()].sort((a, b) => (a.type + a.id < b.type + b.id ? -1 : 1));
    const status: Status = diagnostics.length ? "invalid" : driftList.length ? "stale" : "valid";
    opts.log?.({ op: "validate_patch", status, diagnostics: diagnostics.length, statements: session.statements });
    return finish(status, { seq: session.head, drift: driftList }, diagnostics);
  } catch (err) {
    if (err instanceof Unavailable) return unavailable(err.code, err.message);
    if (err instanceof RetrievalError && err.code === "HISTORICAL_DELTA_TOO_LARGE") return unavailable("LIMIT_EXCEEDED", "the pinned revision is too far behind head to validate");
    if (err instanceof RetrievalError && (err.code === "REVISION_NOT_FOUND" || err.code === "REVISION_HISTORY_UNINITIALIZED")) return unavailable("REVISION_UNAVAILABLE", "the pinned revision can no longer be served");
    throw err;
  }
}
