/**
 * Deep validation of a Workspace Archive (spec §6.2 steps 4–6): history replay, proposal consistency, summaries and
 * historical references. It runs after the structural checks pass, over parsed records only, and never reads a database.
 *
 * Every check recomputes what the application itself wrote: the head state from the change stream (#6 replay), the
 * input patch hash (#3), revision summaries (`computeGraphDiff`), review-log and decision linkage. Nothing is trusted
 * because the archive says so. A check that cannot be made on an archive (an optional feature that is absent) is
 * skipped, never reported as passed.
 */
import { computeGraphDiff, emptyDiffSummary, reconstructAnchorsFromChanges, reconstructGraphFromChanges } from "../../domain/diff";
import type { ExplorationEdge, ExplorationNode, GraphRevisionChange, NodeSourceAnchor } from "../../domain/types";
import { inputPatchHashOf } from "../../storage/sqlGraphRepository";
import { toEdge, toNode, toNodeSourceAnchor } from "../../storage/sqlHelpers";
import type { EdgeRow, NodeRow, NodeSourceAnchorRow } from "../../storage/sqlHelpers";
import { canonicalize } from "../canonical";
import { diag, excerpt, limitDiag, type Diagnostic } from "../diagnostics";
import type { InterchangeLimits } from "../limits";
import { effectiveJson, recordToRow, specFor, type ArchiveRecord } from "./codec";

type Add = (d: Diagnostic) => void;
type Records = Map<string, ArchiveRecord[]>;

/**
 * Layout is a live view of the node row, not history: the stored snapshots carry whatever position was live at the
 * write. `frontier` inside a node snapshot is a convenience copy; frontier state is history in its own `frontier` rows.
 */
const VOLATILE_NODE_FIELDS = ["x", "y", "pinned", "frontier"] as const;

const NODE_SPEC = specFor("node");
const EDGE_SPEC = specFor("edge");
const ANCHOR_SPEC = specFor("anchor");

const pathOf = (record: string, index: number): string => `${specFor(record).path}#${index + 1}`;

function jsonField(record: ArchiveRecord, field: string): unknown {
  const result = effectiveJson(record, field);
  return result.ok ? result.value : null;
}

/** A node as the application would read it from the table: the same conversion the repository uses. */
function nodeFromRecords(record: ArchiveRecord, frontier: ArchiveRecord | undefined): ExplorationNode {
  const row = recordToRow(NODE_SPEC, record) as unknown as NodeRow;
  const f = frontier ? (recordToRow(specFor("frontier"), frontier) as Record<string, unknown>) : null;
  const joined = {
    ...row,
    f_node_id: f ? (f.node_id as string) : null,
    potential: f ? (f.potential as string | null) : null,
    uncertainty: f ? (f.uncertainty as string | null) : null,
    next_action: f ? (f.next_action as string | null) : null,
    blocked_by: f ? (f.blocked_by as string | null) : null,
    reopen_condition: f ? (f.reopen_condition as string | null) : null,
    last_explored_at: f ? (f.last_explored_at as string | null) : null,
    f_authorship: f ? (f.authorship as string | null) : null,
    f_generation_type: f ? (f.generation_type as string | null) : null,
    f_approved: f ? (f.approved_by_human as number | null) : null,
  } as NodeRow;
  return toNode(joined);
}

const withoutLayout = (node: ExplorationNode | Record<string, unknown>): Record<string, unknown> => {
  const copy = { ...(node as Record<string, unknown>) };
  for (const field of VOLATILE_NODE_FIELDS) delete copy[field];
  return copy;
};

/** A frontier's `lastExploredAt` is touched in place whenever an edge is added below it, with no change row of its own. */
const frontierState = (frontier: unknown): unknown => {
  if (!frontier || typeof frontier !== "object") return frontier ?? null;
  const { lastExploredAt: _touched, ...rest } = frontier as Record<string, unknown>;
  return rest;
};

const same = (a: unknown, b: unknown): boolean => {
  try {
    return canonicalize(a) === canonicalize(b);
  } catch {
    return false;
  }
};

interface ChangeRef {
  change: GraphRevisionChange;
  index: number;
}

function toChange(record: ArchiveRecord, seq: number): GraphRevisionChange {
  const cause = jsonField(record, "cause");
  return {
    id: String(record.id),
    revisionId: String(record.revisionId),
    revisionSeq: seq,
    ord: Number(record.ord),
    opId: (record.opId as string | null) ?? null,
    entityType: record.entityType as GraphRevisionChange["entityType"],
    entityId: String(record.entityId),
    changeKind: record.changeKind as GraphRevisionChange["changeKind"],
    ...(cause == null ? {} : { cause }),
    before: jsonField(record, "before") ?? null,
    after: jsonField(record, "after") ?? null,
  };
}

/** Runs every deep check. Reports through `add`; returns nothing. */
export async function deepValidate(records: Records, add: Add, limits: Pick<InterchangeLimits, "replayWork">): Promise<void> {
  const list = (name: string): ArchiveRecord[] => records.get(name) ?? [];
  const revisions = list("revision");
  const revisionById = new Map(revisions.map((r) => [String(r.id), r]));
  const proposals = new Map(list("proposal").map((p) => [String(p.id), p]));
  const operations = list("operation");
  const opsByProposal = new Map<string, ArchiveRecord[]>();
  for (const op of operations) {
    const group = opsByProposal.get(String(op.proposalId)) ?? [];
    group.push(op);
    opsByProposal.set(String(op.proposalId), group);
  }
  const opById = new Map(operations.map((o) => [String(o.id), o]));
  const reviewLog = list("review-log");
  const reviewById = new Map(reviewLog.map((r) => [String(r.id), r]));

  const changes = checkChangeStream(list("revision-change"), revisionById, opById, add);
  const replayed = checkReplay(records, changes, add);
  if (replayed.ok) checkSummaries(revisions, changes, add, limits);
  await checkProposals(records, opsByProposal, reviewById, reviewLog, revisionById, add);
  checkRevisionLinks(revisions, proposals, reviewById, add);
  checkReferences(records, proposals, opsByProposal, changes, add);
  checkCycles(list("turn"), add);
}

// ---------------------------------------------------------------- history: the change stream

function checkChangeStream(
  rows: ArchiveRecord[],
  revisionById: Map<string, ArchiveRecord>,
  opById: Map<string, ArchiveRecord>,
  add: Add,
): ChangeRef[] {
  const out: ChangeRef[] = [];
  const slots = new Set<string>();
  const entities = new Set<string>();
  rows.forEach((row, index) => {
    const path = pathOf("revision-change", index);
    const revision = revisionById.get(String(row.revisionId));
    if (!revision) return; // an unknown revision is already a closure failure
    if (revision.seq !== row.seq) {
      add(diag("HISTORY_MISMATCH", `${path}/seq`, `the change carries seq ${String(row.seq)} but its revision is at seq ${String(revision.seq)}`, { entity: { type: "revision", id: String(revision.id) } }));
      return;
    }
    const slot = `${String(row.seq)}:${String(row.ord)}`;
    if (slots.has(slot)) add(diag("HISTORY_MISMATCH", `${path}/ord`, `two changes of revision ${String(row.seq)} share ord ${String(row.ord)}`));
    slots.add(slot);
    const entity = `${String(row.seq)}:${String(row.entityType)}:${String(row.entityId)}`;
    if (entities.has(entity)) add(diag("HISTORY_MISMATCH", path, `revision ${String(row.seq)} has more than one net change for ${String(row.entityType)} ${excerpt(row.entityId)}`));
    entities.add(entity);
    // The operation that caused a change is an operation of the proposal that produced the revision.
    const causeOps = new Set<string>();
    if (typeof row.opId === "string") causeOps.add(row.opId);
    const cause = jsonField(row, "cause") as { opIds?: unknown; statusOpIds?: unknown } | null;
    const listed = Array.isArray(cause?.opIds) ? (cause!.opIds as unknown[]) : null;
    const statusListed = Array.isArray(cause?.statusOpIds) ? (cause!.statusOpIds as unknown[]) : null;
    for (const id of listed ?? []) if (typeof id === "string") causeOps.add(id);
    if (statusListed) {
      if (!listed) add(diag("HISTORY_MISMATCH", `${path}/cause`, "cause.statusOpIds is present without cause.opIds"));
      else for (const id of statusListed) if (!listed.includes(id)) add(diag("HISTORY_MISMATCH", `${path}/cause/statusOpIds`, "cause.statusOpIds must be a subset of cause.opIds"));
    }
    for (const id of causeOps) {
      const op = opById.get(id);
      if (!op) {
        add(diag("UNKNOWN_REFERENCE", `${path}/opId`, `the change names operation ${excerpt(id)}, which is not in the archive`));
      } else if (revision.proposalId === null || op.proposalId !== revision.proposalId) {
        add(diag("HISTORY_MISMATCH", `${path}/opId`, `operation ${excerpt(id)} does not belong to the proposal that produced revision ${String(revision.seq)}`));
      }
    }
    out.push({ change: toChange(row, Number(row.seq)), index });
  });
  // Replay order: revision, then ord. (The stream is sorted so already; the sort guards a reader that is not.)
  out.sort((a, b) => (a.change.revisionSeq ?? 0) - (b.change.revisionSeq ?? 0) || a.change.ord - b.change.ord);
  return out;
}

interface Replay {
  ok: boolean;
}

/** Replaying every change in order must produce exactly the accepted rows at head, and each `before` must be the previous `after`. */
function checkReplay(records: Records, stream: ChangeRef[], add: Add): Replay {
  const before = new Map<string, unknown>();
  let ok = true;
  for (const { change, index } of stream) {
    const key = `${change.entityType}:${change.entityId}`;
    const path = pathOf("revision-change", index);
    const has = before.has(key);
    const expected = has ? before.get(key) : null;
    const actual = change.before ?? null;
    const comparable = (v: unknown) =>
      change.entityType === "node" && v && typeof v === "object" ? withoutLayout(v as Record<string, unknown>) : change.entityType === "frontier" ? frontierState(v) : v;
    if (change.changeKind === "baseline" ? actual !== null : !same(comparable(expected), comparable(actual))) {
      add(diag("HISTORY_MISMATCH", `${path}/before`, `the recorded before-state of ${change.entityType} ${excerpt(change.entityId)} is not the state the previous change left`, { entity: { type: change.entityType, id: change.entityId } }));
      ok = false;
    }
    const gone = change.changeKind === "deleted" || change.changeKind === "merged" || change.after == null;
    if (gone) before.delete(key);
    else before.set(key, change.after);
  }

  const replay = reconstructGraphFromChanges(stream.map((s) => s.change));
  const replayAnchors = reconstructAnchorsFromChanges(stream.map((s) => s.change));
  const frontiers = new Map(( records.get("frontier") ?? []).map((f) => [String(f.nodeId), f]));
  const accepted = <T extends ArchiveRecord>(rows: T[] | undefined): T[] => (rows ?? []).filter((r) => r.proposalId === null);

  const nodes = new Map<string, ExplorationNode>();
  for (const record of accepted(records.get("node"))) nodes.set(String(record.id), nodeFromRecords(record, frontiers.get(String(record.id))));
  const replayNodes = new Map(replay.nodes.map((n) => [n.id, n]));
  for (const id of new Set([...nodes.keys(), ...replayNodes.keys()])) {
    const have = nodes.get(id);
    const want = replayNodes.get(id);
    if (!have || !want) {
      add(diag("HISTORY_MISMATCH", "graph/nodes.jsonl", have ? `node ${excerpt(id)} is not produced by replaying the history` : `node ${excerpt(id)} is produced by the history but is not in the archive`, { entity: { type: "node", id } }));
      ok = false;
    } else if (!same(withoutLayout(have), withoutLayout(want)) || !same(frontierState(have.frontier), frontierState(want.frontier))) {
        add(diag("HISTORY_MISMATCH", "graph/nodes.jsonl", `node ${excerpt(id)} differs from the state its history produces`, { entity: { type: "node", id } }));
      ok = false;
    }
  }
  const edges = new Map<string, ExplorationEdge>();
  for (const record of accepted(records.get("edge"))) edges.set(String(record.id), toEdge(recordToRow(EDGE_SPEC, record) as unknown as EdgeRow));
  const replayEdges = new Map(replay.edges.map((e) => [e.id, e]));
  for (const id of new Set([...edges.keys(), ...replayEdges.keys()])) {
    const have = edges.get(id);
    const want = replayEdges.get(id);
    if (!have || !want || !same(have, want)) {
      add(diag("HISTORY_MISMATCH", "graph/edges.jsonl", !have ? `edge ${excerpt(id)} is produced by the history but is not in the archive` : !want ? `edge ${excerpt(id)} is not produced by replaying the history` : `edge ${excerpt(id)} differs from the state its history produces`, { entity: { type: "edge", id } }));
      ok = false;
    }
  }
  const anchors = new Map<string, NodeSourceAnchor>();
  for (const record of accepted(records.get("anchor"))) anchors.set(String(record.id), toNodeSourceAnchor(recordToRow(ANCHOR_SPEC, record) as unknown as NodeSourceAnchorRow));
  const replayAnchorMap = new Map(replayAnchors.map((a) => [a.id, a]));
  for (const id of new Set([...anchors.keys(), ...replayAnchorMap.keys()])) {
    const have = anchors.get(id);
    const want = replayAnchorMap.get(id);
    if (!have || !want || !same(have, want)) {
      add(diag("HISTORY_MISMATCH", "graph/anchors.jsonl", !have ? `anchor ${excerpt(id)} is produced by the history but is not in the archive` : !want ? `anchor ${excerpt(id)} is not produced by replaying the history` : `anchor ${excerpt(id)} differs from the state its history produces`, { entity: { type: "anchor", id } }));
      ok = false;
    }
  }
  return { ok };
}

// ---------------------------------------------------------------- summaries

/** A summary is computed from the replayed state, so it is only checked once the replay itself holds. */
function checkSummaries(revisions: ArchiveRecord[], stream: ChangeRef[], add: Add, limits: Pick<InterchangeLimits, "replayWork">): void {
  // Each revision's summary needs the graph as it stood before it: work is revisions × live graph size. Bound it up front.
  let live = 0;
  let work = 0;
  const perRevision = new Map<number, number>();
  const present = new Set<string>();
  for (const { change } of stream) {
    if (change.entityType !== "node" && change.entityType !== "edge") continue;
    const key = `${change.entityType}:${change.entityId}`;
    const gone = change.changeKind === "deleted" || change.changeKind === "merged" || change.after == null;
    if (gone ? present.delete(key) : !present.has(key) && present.add(key)) live += gone ? -1 : 1;
    perRevision.set(change.revisionSeq ?? 0, live);
  }
  let carried = 0;
  for (const revision of revisions) {
    carried = perRevision.get(Number(revision.seq)) ?? carried;
    work += carried;
  }
  if (work > limits.replayWork) {
    add(limitDiag("history/revisions.jsonl", `recomputing the revision summaries takes about ${work} steps; the limit is ${limits.replayWork}`, "replayWork", limits.replayWork));
    return;
  }
  const bySeq = new Map<number, GraphRevisionChange[]>();
  for (const { change } of stream) {
    const group = bySeq.get(change.revisionSeq ?? 0) ?? [];
    group.push(change);
    bySeq.set(change.revisionSeq ?? 0, group);
  }
  const sofar: GraphRevisionChange[] = [];
  revisions.forEach((revision, index) => {
    const seq = Number(revision.seq);
    const own = bySeq.get(seq) ?? [];
    let expected = emptyDiffSummary();
    if (seq > 0) {
      const head = revisions[index - 1]!;
      expected = computeGraphDiff({
        from: { kind: "revision", seq: Number(head.seq), revisionId: String(head.id), createdAt: String(head.createdAt), historyComplete: head.historyComplete === true },
        to: { kind: "revision", seq, revisionId: String(revision.id), createdAt: String(revision.createdAt), historyComplete: true },
        label: `Rev ${seq}`,
        stateAtFrom: reconstructGraphFromChanges(sofar),
        anchorsAtFrom: reconstructAnchorsFromChanges(sofar),
        changes: own,
      }).summary;
    }
    sofar.push(...own);
    const recorded = jsonField(revision, "summary") as Record<string, unknown> | null;
    const merged = { ...emptyDiffSummary(), ...(recorded && typeof recorded === "object" ? recorded : {}) } as Record<string, unknown>;
    for (const [key, value] of Object.entries(expected)) {
      if ((merged[key] ?? 0) !== value) {
        add(diag("SUMMARY_MISMATCH", `${pathOf("revision", index)}/summary/${key}`, `revision ${seq} records ${key} = ${String(merged[key] ?? 0)}, its changes give ${String(value)}`, { entity: { type: "revision", id: String(revision.id) } }));
      }
    }
  });
}

// ---------------------------------------------------------------- proposals

async function checkProposals(
  records: Records,
  opsByProposal: Map<string, ArchiveRecord[]>,
  reviewById: Map<string, ArchiveRecord>,
  reviewLog: ArchiveRecord[],
  revisionById: Map<string, ArchiveRecord>,
  add: Add,
): Promise<void> {
  const logSeqs = new Map<string, Set<number>>();
  reviewLog.forEach((entry, index) => {
    const proposal = String(entry.proposalId);
    const seen = logSeqs.get(proposal) ?? new Set<number>();
    if (seen.has(Number(entry.seq))) add(diag("PROPOSAL_INCONSISTENT", `${pathOf("review-log", index)}/seq`, `proposal ${excerpt(proposal)} has two review-log entries at seq ${String(entry.seq)}`, { entity: { type: "proposal", id: proposal } }));
    seen.add(Number(entry.seq));
    logSeqs.set(proposal, seen);
    if (typeof entry.revisionId === "string") {
      const revision = revisionById.get(entry.revisionId);
      if (revision && revision.proposalId !== entry.proposalId) {
        add(diag("PROPOSAL_INCONSISTENT", `${pathOf("review-log", index)}/revisionId`, "the review-log entry points at a revision of another proposal", { entity: { type: "proposal", id: proposal } }));
      }
    }
  });

  const list = records.get("proposal") ?? [];
  for (const [index, proposal] of list.entries()) {
    const id = String(proposal.id);
    const path = pathOf("proposal", index);
    const entity = { type: "proposal" as const, id };
    const ops = [...(opsByProposal.get(id) ?? [])].sort((a, b) => Number(a.ord) - Number(b.ord));
    const ords = new Set<number>();
    for (const op of ops) {
      if (ords.has(Number(op.ord))) add(diag("PROPOSAL_INCONSISTENT", path, `proposal ${excerpt(id)} has two operations at ord ${String(op.ord)}`, { entity }));
      ords.add(Number(op.ord));
    }
    // #3: the input patch hash is the digest of the original operations; recomputed, never trusted.
    if (typeof proposal.inputPatchHash === "string") {
      const recomputed = await inputPatchHashOf(
        ops.map((op) => ({ id: String(op.id), ord: Number(op.ord), originalKind: String(op.originalKind), originalPayload: jsonField(op, "originalPayload") })),
      );
      if (recomputed !== proposal.inputPatchHash) {
        add(diag("HASH_MISMATCH", `${path}/inputPatchHash`, "inputPatchHash is not the digest of the proposal's original operations", { entity }));
      }
    }
    // Decisions: an accepted operation has a decision, a commit and a revision of this proposal; nothing else has a commit.
    ops.forEach((op) => {
      const opIndex = (records.get("operation") ?? []).indexOf(op);
      const opPath = pathOf("operation", opIndex);
      const status = String(op.status);
      const decision = jsonField(op, "decision") as { reviewLogId?: unknown; legacy?: unknown } | null;
      const committed = op.committedRevisionId;
      if (status === "accepted") {
        if (typeof committed === "string") {
          const revision = revisionById.get(committed);
          if (revision && revision.proposalId !== proposal.id) add(diag("PROPOSAL_INCONSISTENT", `${opPath}/committedRevisionId`, "an accepted operation is committed in a revision of another proposal", { entity }));
        }
        if (decision === null) add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision`, "an accepted operation has no decision", { entity }));
      } else if (committed !== null) {
        add(diag("PROPOSAL_INCONSISTENT", `${opPath}/committedRevisionId`, `a ${status} operation cannot be committed in a revision`, { entity }));
      }
      if ((status === "rejected" || status === "accepted") && decision === null) add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision`, `a ${status} operation has no decision`, { entity }));
      if (decision && typeof decision.reviewLogId === "string") {
        const entry = reviewById.get(decision.reviewLogId);
        if (!entry) add(diag("UNKNOWN_REFERENCE", `${opPath}/decision/reviewLogId`, "the decision names a review-log entry that is not in the archive", { entity }));
        else if (entry.proposalId !== proposal.id) add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision/reviewLogId`, "the decision names a review-log entry of another proposal", { entity }));
      }
    });
    // A proposal that is no longer open has no operation still waiting for a decision.
    if (proposal.status !== "open") {
      for (const op of ops) {
        if (op.status === "pending" || op.status === "conflict") {
          add(diag("PROPOSAL_INCONSISTENT", `${path}/status`, `proposal ${excerpt(id)} is ${String(proposal.status)} but operation ${excerpt(op.id)} is still ${String(op.status)}`, { entity }));
          break;
        }
      }
    }
  }
}

/** A revision of kind `proposal` names the proposal, its review-log entry and the base it was reviewed against. */
function checkRevisionLinks(revisions: ArchiveRecord[], proposals: Map<string, ArchiveRecord>, reviewById: Map<string, ArchiveRecord>, add: Add): void {
  revisions.forEach((revision, index) => {
    const path = pathOf("revision", index);
    const entity = { type: "revision" as const, id: String(revision.id) };
    if (revision.kind === "proposal") {
      if (revision.proposalId === null || !proposals.has(String(revision.proposalId))) add(diag("PROPOSAL_INCONSISTENT", `${path}/proposalId`, "a proposal revision must name its proposal", { entity }));
    } else if (revision.proposalId !== null && revision.kind === "baseline") {
      add(diag("PROPOSAL_INCONSISTENT", `${path}/proposalId`, "a baseline revision has no proposal", { entity }));
    }
    if (typeof revision.reviewLogId === "string") {
      const entry = reviewById.get(revision.reviewLogId);
      if (!entry) add(diag("UNKNOWN_REFERENCE", `${path}/reviewLogId`, "the revision names a review-log entry that is not in the archive", { entity }));
      else if (entry.proposalId !== revision.proposalId) add(diag("PROPOSAL_INCONSISTENT", `${path}/reviewLogId`, "the revision's review-log entry belongs to another proposal", { entity }));
    }
    if (typeof revision.reviewBaseSeq === "number" && revision.reviewBaseSeq >= Number(revision.seq)) {
      add(diag("PROPOSAL_INCONSISTENT", `${path}/reviewBaseSeq`, "a revision cannot be reviewed against itself or a later head", { entity }));
    }
  });
}

// ---------------------------------------------------------------- historical references

/** References the closure check cannot declare as columns: ones that live inside JSON, and the draft-row links. */
function checkReferences(
  records: Records,
  proposals: Map<string, ArchiveRecord>,
  opsByProposal: Map<string, ArchiveRecord[]>,
  stream: ChangeRef[],
  add: Add,
): void {
  const sourceIds = new Set((records.get("source") ?? []).map((s) => String(s.id)));

  // Source references inside history snapshots resolve to a source of the archive (a node snapshot's `sourceRefs`, an edge/node `provenance.sourceId`, an anchor's `sourceId`).
  const unknownSource = (value: unknown, path: string, what: string, entity?: { type: "node" | "edge" | "anchor"; id: string }) => {
    if (typeof value === "string" && !sourceIds.has(value)) add({ ...diag("UNKNOWN_REFERENCE", path, `${what} names a source that is not in the archive`), ...(entity ? { entity } : {}) });
  };
  for (const { change, index } of stream) {
    for (const side of ["before", "after"] as const) {
      const state = change[side] as Record<string, unknown> | null;
      if (!state || typeof state !== "object") continue;
      const path = `${pathOf("revision-change", index)}/${side}`;
      const entity = change.entityType === "node" || change.entityType === "edge" || change.entityType === "anchor" ? { type: change.entityType, id: change.entityId } : undefined;
      if (change.entityType === "node" && Array.isArray(state.sourceRefs)) for (const ref of state.sourceRefs) unknownSource(ref, `${path}/sourceRefs`, "a node snapshot", entity);
      if (change.entityType === "anchor") unknownSource(state.sourceId, `${path}/sourceId`, "an anchor snapshot", entity);
      const provenance = state.provenance as Record<string, unknown> | undefined;
      if (provenance && typeof provenance === "object") unknownSource(provenance.sourceId, `${path}/provenance/sourceId`, "a snapshot's provenance", entity);
    }
  }
  // Draft rows (nodes and edges still owned by a proposal) are the materialized add_* operations of that proposal that
  // were not accepted: rejected ones keep their draft rows, so a resolved proposal may still own some.
  const draftNodes = new Map<string, ArchiveRecord[]>();
  for (const node of records.get("node") ?? []) {
    if (node.proposalId === null) continue;
    const group = draftNodes.get(String(node.proposalId)) ?? [];
    group.push(node);
    draftNodes.set(String(node.proposalId), group);
  }
  const draftEdges = new Map<string, ArchiveRecord[]>();
  for (const edge of records.get("edge") ?? []) {
    if (edge.proposalId === null) continue;
    const group = draftEdges.get(String(edge.proposalId)) ?? [];
    group.push(edge);
    draftEdges.set(String(edge.proposalId), group);
  }
  for (const proposalId of proposals.keys()) {
    const ops = opsByProposal.get(proposalId) ?? [];
    const nodeOps = new Set<string>();
    const edgeOps = new Set<string>();
    for (const op of ops) {
      const payload = jsonField(op, "payload") as Record<string, unknown> | null;
      if (op.status === "accepted") continue; // an accepted draft was promoted; it is an accepted row now
      if (op.kind === "add_node" && payload && typeof payload.nodeId === "string") nodeOps.add(payload.nodeId);
      if (op.kind === "add_edge" && payload && typeof payload.edgeId === "string") edgeOps.add(payload.edgeId);
    }
    for (const node of draftNodes.get(proposalId) ?? []) {
      if (!nodeOps.has(String(node.id))) add(diag("PROPOSAL_INCONSISTENT", "graph/nodes.jsonl", `draft node ${excerpt(node.id)} is not introduced by an undecided or rejected add_node operation of its proposal`, { entity: { type: "node", id: String(node.id) } }));
    }
    for (const edge of draftEdges.get(proposalId) ?? []) {
      if (!edgeOps.has(String(edge.id))) add(diag("PROPOSAL_INCONSISTENT", "graph/edges.jsonl", `draft edge ${excerpt(edge.id)} is not introduced by an undecided or rejected add_edge operation of its proposal`, { entity: { type: "edge", id: String(edge.id) } }));
    }
    for (const op of ops) {
      if (op.status !== "pending" && op.status !== "conflict") continue;
      const payload = jsonField(op, "payload") as Record<string, unknown> | null;
      const owned = (draftNodes.get(proposalId) ?? []).some((n) => payload && n.id === payload.nodeId);
      const ownedEdge = (draftEdges.get(proposalId) ?? []).some((e) => payload && e.id === payload.edgeId);
      if (op.kind === "add_node" && !owned) add(diag("PROPOSAL_INCONSISTENT", pathOf("operation", (records.get("operation") ?? []).indexOf(op)), "a pending add_node operation has no draft node row", { entity: { type: "proposal", id: proposalId } }));
      if (op.kind === "add_edge" && !ownedEdge) add(diag("PROPOSAL_INCONSISTENT", pathOf("operation", (records.get("operation") ?? []).indexOf(op)), "a pending add_edge operation has no draft edge row", { entity: { type: "proposal", id: proposalId } }));
    }
  }
}

// ---------------------------------------------------------------- self-references

/** `conversation_turns.copied_from_turn_id` may point at another turn but never in a cycle (spec §6.3: REFERENCE_CYCLE). */
function checkCycles(turns: ArchiveRecord[], add: Add): void {
  if (turns.length === 0) return;
  const parent = new Map(turns.map((t) => [String(t.id), t.copiedFromTurnId === null ? null : String(t.copiedFromTurnId)]));
  const state = new Map<string, 1 | 2>();
  for (const start of parent.keys()) {
    const trail: string[] = [];
    let current: string | null = start;
    while (current !== null && !state.has(current)) {
      state.set(current, 1);
      trail.push(current);
      current = parent.get(current) ?? null;
    }
    if (current !== null && state.get(current) === 1) {
      add(diag("REFERENCE_CYCLE", "conversations/turns.jsonl", `turn ${excerpt(current)} is part of a copiedFromTurnId cycle`));
    }
    for (const id of trail) state.set(id, 2);
  }
}
