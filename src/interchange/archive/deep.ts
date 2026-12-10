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

/**
 * What migration 0006 (#3) backfilled into `claim_basis` without touching any #6 snapshot, derived from the same facts
 * it used. A snapshot taken before the migration has no `basis`; the row after it has `source` or `merge`. Only that
 * transition, and only where the node's own evidence supports it, is not a change of attribution.
 */
const STRUCTURAL_EVIDENCE = new Set(["Inherited from personal source", "Inherited from external source", "Quoted line in external source", "Unattributed blockquote"]);
function backfilledBasis(node: Record<string, unknown>): "source" | "merge" | null {
  const provenance = (node.provenance ?? {}) as Record<string, unknown>;
  const claim = (node.claimAttribution ?? {}) as Record<string, unknown>;
  if (Number(provenance.mergedCount ?? 0) > 0) return "merge";
  const capability = provenance.capabilityId ?? "structural-import";
  const structural =
    provenance.generationType === "import" &&
    typeof provenance.sourceId === "string" &&
    node.authorship === "human" &&
    capability === "structural-import" &&
    ((typeof claim.evidence === "string" && STRUCTURAL_EVIDENCE.has(claim.evidence)) || (claim.origin === "unknown" && (claim.evidence ?? null) === null));
  return structural ? "source" : null;
}
const basisOf = (node: Record<string, unknown>): string | null => {
  const basis = (node.claimAttribution as Record<string, unknown> | undefined)?.basis;
  return typeof basis === "string" && basis !== "legacy" ? basis : null;
};
const withoutBasis = (node: Record<string, unknown>): Record<string, unknown> => {
  const { basis: _basis, ...claim } = (node.claimAttribution ?? {}) as Record<string, unknown>;
  return { ...node, claimAttribution: claim };
};

/** Two node states are the same history state: layout and the frontier copy aside, and a 0006 backfill is not a change. */
function sameNodeState(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return same(a, b);
  const x = withoutLayout(a as Record<string, unknown>);
  const y = withoutLayout(b as Record<string, unknown>);
  const bx = basisOf(x);
  const by = basisOf(y);
  if (bx === by) return same(x, y);
  const legacy = bx === null ? x : by === null ? y : null;
  const other = bx === null ? by : bx;
  if (legacy && other !== null && backfilledBasis(legacy) === other) return same(withoutBasis(x), withoutBasis(y));
  return false;
}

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

const CHANGE_ENTITIES = ["node", "edge", "frontier", "anchor"] as const;
const CHANGE_KINDS = ["baseline", "created", "updated", "deleted", "merged"] as const;

export interface DeepResult {
  /** Checks that could not be made (a bounded check that hit its limit); empty when every deep check ran. */
  unrun: string[];
}

/** Runs every deep check. Reports through `add`. */
export async function deepValidate(records: Records, add: Add, limits: Pick<InterchangeLimits, "replayWork">): Promise<DeepResult> {
  const list = (name: string): ArchiveRecord[] => records.get(name) ?? [];
  const revisions = list("revision");
  const revisionById = new Map(revisions.map((r) => [String(r.id), r]));
  const proposals = new Map(list("proposal").map((p) => [String(p.id), p]));
  const operations = list("operation");
  const opIndex = new Map(operations.map((o, i) => [o, i]));
  const opsByProposal = new Map<string, ArchiveRecord[]>();
  for (const op of operations) {
    const group = opsByProposal.get(String(op.proposalId)) ?? [];
    group.push(op);
    opsByProposal.set(String(op.proposalId), group);
  }
  const opById = new Map(operations.map((o) => [String(o.id), o]));
  const reviewLog = list("review-log");
  const reviewById = new Map(reviewLog.map((r) => [String(r.id), r]));
  const unrun: string[] = [];

  const stream = checkChangeStream(list("revision-change"), revisionById, opById, add);
  const replayed = stream.ok ? checkReplay(records, stream.changes, add) : { ok: false };
  if (replayed.ok) {
    if (!checkSummaries(revisions, stream.changes, add, limits)) unrun.push("summaries");
  }
  await checkProposals(records, opsByProposal, opIndex, reviewById, reviewLog, revisionById, add);
  checkRevisionLinks(revisions, proposals, reviewById, reviewLog, add);
  checkReferences(records, unrun, proposals, opsByProposal, opIndex, revisionById, stream.changes, add);
  checkCycles(list("turn"), add);
  return { unrun };
}

// ---------------------------------------------------------------- history: the change stream

/** The strings of a list, or nothing when the value is not one: malformed fields are reported elsewhere and never trusted here. */
const idList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function checkChangeStream(
  rows: ArchiveRecord[],
  revisionById: Map<string, ArchiveRecord>,
  opById: Map<string, ArchiveRecord>,
  add: Add,
): { changes: ChangeRef[]; ok: boolean } {
  const out: ChangeRef[] = [];
  const slots = new Set<string>();
  const entities = new Set<string>();
  let ok = true;
  const fail = (d: Diagnostic) => {
    ok = false;
    add(d);
  };
  rows.forEach((row, index) => {
    const path = pathOf("revision-change", index);
    const revision = revisionById.get(String(row.revisionId));
    if (!revision) {
      ok = false; // an unknown revision is already a closure failure
      return;
    }
    if (revision.seq !== row.seq) {
      fail(diag("HISTORY_MISMATCH", `${path}/seq`, `the change carries seq ${String(row.seq)} but its revision is at seq ${String(revision.seq)}`, { entity: { type: "revision", id: String(revision.id) } }));
      return;
    }
    const slot = `${String(row.seq)}:${String(row.ord)}`;
    if (slots.has(slot)) fail(diag("HISTORY_MISMATCH", `${path}/ord`, `two changes of revision ${String(row.seq)} share ord ${String(row.ord)}`));
    slots.add(slot);
    const entity = `${String(row.seq)}:${String(row.entityType)}:${String(row.entityId)}`;
    if (entities.has(entity)) fail(diag("HISTORY_MISMATCH", path, `revision ${String(row.seq)} has more than one net change for ${String(row.entityType)} ${excerpt(row.entityId)}`));
    entities.add(entity);

    // Type and shape: replay only consumes what it recognizes, so what it would ignore is rejected here.
    const entityType = String(row.entityType);
    const kind = String(row.changeKind);
    const before = jsonField(row, "before") ?? null;
    const after = jsonField(row, "after") ?? null;
    const shape = (message: string) => fail(diag("HISTORY_MISMATCH", path, message, { entity: { type: entityType as "node", id: String(row.entityId) } }));
    if (!(CHANGE_ENTITIES as readonly string[]).includes(entityType)) shape(`unknown entity type ${excerpt(entityType)}`);
    else if (!(CHANGE_KINDS as readonly string[]).includes(kind)) shape(`unknown change kind ${excerpt(kind)}`);
    else {
      if ((kind === "baseline") !== (Number(row.seq) === 0)) shape("baseline changes belong to revision 0 and only there");
      if ((kind === "baseline" || kind === "created") && (before !== null || after === null)) shape(`a ${kind} change has no before-state and has an after-state`);
      if (kind === "updated" && (before === null || after === null)) shape("an updated change has both a before- and an after-state");
      if (kind === "deleted" && (before === null || after !== null)) shape("a deleted change has a before-state and no after-state");
      if (kind === "merged") {
        if (entityType !== "node" || before === null || !isObject(after) || typeof after.mergedInto !== "string") shape("only a node can be merged, into a named node");
      }
      for (const [side, state] of [["before", before], ["after", after]] as const) {
        if (state === null || (kind === "merged" && side === "after")) continue;
        if (!isObject(state)) {
          shape(`${side} is not an object`);
          continue;
        }
        if (entityType !== "frontier" && state.id !== row.entityId) shape(`${side} describes ${excerpt(state.id)}, not ${excerpt(row.entityId)}`);
        if ((entityType === "node" || entityType === "edge") && state.proposalId !== null) shape(`${side} is a draft, not part of the accepted history`);
        if (entityType === "edge" && (typeof state.sourceId !== "string" || typeof state.targetId !== "string")) shape(`${side} is not an edge`);
      }
    }

    // The operation behind a change: an accepted operation of the proposal, committed in this very revision.
    const causeOps = new Set<string>();
    if (typeof row.opId === "string") causeOps.add(row.opId);
    const cause = jsonField(row, "cause");
    if (cause !== null && !isObject(cause)) shape("cause is not an object");
    if (isObject(cause)) {
      const textIds = (field: "opIds" | "statusOpIds"): string[] | null => {
        const value = cause[field];
        if (value === undefined) return null;
        if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v === "")) {
          shape(`cause.${field} must be a list of operation IDs`);
          return null;
        }
        return value as string[];
      };
      const listed = textIds("opIds");
      const statusListed = textIds("statusOpIds");
      for (const id of listed ?? []) causeOps.add(id);
      if (statusListed) {
        if (!listed || listed.length < 2 || entityType !== "node") shape("cause.statusOpIds belongs only to a node change that several operations wrote");
        else for (const id of statusListed) if (!listed.includes(id)) fail(diag("HISTORY_MISMATCH", `${path}/cause/statusOpIds`, "cause.statusOpIds must be a subset of cause.opIds"));
      }
    }
    if (revision.proposalId === null && causeOps.size > 0) shape("a manual revision has no operations");
    for (const id of causeOps) {
      const op = opById.get(id);
      if (!op) {
        fail(diag("UNKNOWN_REFERENCE", `${path}/opId`, `the change names operation ${excerpt(id)}, which is not in the archive`));
      } else if (revision.proposalId === null || op.proposalId !== revision.proposalId) {
        fail(diag("HISTORY_MISMATCH", `${path}/opId`, `operation ${excerpt(id)} does not belong to the proposal that produced revision ${String(revision.seq)}`));
      } else if (op.status !== "accepted" || op.committedRevisionId !== revision.id) {
        fail(diag("HISTORY_MISMATCH", `${path}/opId`, `operation ${excerpt(id)} is not an accepted operation committed in revision ${String(revision.seq)}`));
      }
    }
    out.push({ change: toChange(row, Number(row.seq)), index });
  });
  // Replay order: revision, then ord. (The stream is sorted so already; the sort guards a reader that is not.)
  out.sort((a, b) => (a.change.revisionSeq ?? 0) - (b.change.revisionSeq ?? 0) || a.change.ord - b.change.ord);
  return { changes: out, ok };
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
    const expected = before.has(key) ? before.get(key) : null;
    const actual = change.before ?? null;
    const unchanged =
      change.changeKind === "baseline"
        ? actual === null
        : change.entityType === "node"
          ? expected === null || actual === null
            ? expected === actual
            : sameNodeState(expected, actual)
          : change.entityType === "frontier"
            ? same(frontierState(expected), frontierState(actual))
            : same(expected, actual);
    if (!unchanged) {
      add(diag("HISTORY_MISMATCH", `${path}/before`, `the recorded before-state of ${change.entityType} ${excerpt(change.entityId)} is not the state the previous change left`, { entity: { type: change.entityType, id: change.entityId } }));
      ok = false;
    }
    const gone = change.changeKind === "deleted" || change.changeKind === "merged" || change.after == null;
    if (gone) before.delete(key);
    else before.set(key, change.after);
  }

  const replay = reconstructGraphFromChanges(stream.map((s) => s.change));
  const replayAnchors = reconstructAnchorsFromChanges(stream.map((s) => s.change));
  const frontiers = new Map((records.get("frontier") ?? []).map((f) => [String(f.nodeId), f]));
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
    } else if (!sameNodeState(have, want) || !same(frontierState(have.frontier), frontierState(want.frontier))) {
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

/** The accepted state, advanced one revision at a time: the work of a step is the revision's own changes. */
class RunningState {
  readonly nodes = new Map<string, ExplorationNode>();
  readonly edges = new Map<string, ExplorationEdge>();
  readonly frontiers = new Map<string, unknown>();
  readonly anchors = new Map<string, NodeSourceAnchor>();
  apply(change: GraphRevisionChange): void {
    const gone = change.changeKind === "deleted" || change.changeKind === "merged" || change.after == null;
    if (change.entityType === "node") {
      if (gone) this.nodes.delete(change.entityId);
      else this.nodes.set(change.entityId, change.after as ExplorationNode);
    } else if (change.entityType === "edge") {
      if (gone) this.edges.delete(change.entityId);
      else this.edges.set(change.entityId, change.after as ExplorationEdge);
    } else if (change.entityType === "frontier") {
      if (gone) this.frontiers.delete(change.entityId);
      else this.frontiers.set(change.entityId, change.after);
    } else if (gone) this.anchors.delete(change.entityId);
    else this.anchors.set(change.entityId, change.after as NodeSourceAnchor);
  }
  get size(): number {
    return this.nodes.size + this.edges.size + this.anchors.size;
  }
  graph() {
    return {
      nodes: [...this.nodes.values()].map((n) => ({ ...n, frontier: (this.frontiers.get(n.id) as ExplorationNode["frontier"]) ?? null })),
      edges: [...this.edges.values()],
    };
  }
}

const SUMMARY_KEYS = Object.keys(emptyDiffSummary());

/**
 * Each revision's summary is recomputed from the state before it and its own changes. The work is, per revision, the
 * size of that state plus its changes, counted before any of it is done. Returns false when the limit stopped it.
 */
function checkSummaries(revisions: ArchiveRecord[], stream: ChangeRef[], add: Add, limits: Pick<InterchangeLimits, "replayWork">): boolean {
  const bySeq = new Map<number, GraphRevisionChange[]>();
  for (const { change } of stream) {
    const group = bySeq.get(change.revisionSeq ?? 0) ?? [];
    group.push(change);
    bySeq.set(change.revisionSeq ?? 0, group);
  }
  let work = stream.length;
  const counting = new RunningState();
  for (const revision of revisions) {
    const own = bySeq.get(Number(revision.seq)) ?? [];
    work += counting.size + own.length;
    if (work > limits.replayWork) {
      add(limitDiag("history/revisions.jsonl", `recomputing the revision summaries takes more than ${limits.replayWork} steps; the limit is ${limits.replayWork}`, "replayWork", limits.replayWork));
      return false;
    }
    for (const change of own) counting.apply(change);
  }

  const state = new RunningState();
  revisions.forEach((revision, index) => {
    const seq = Number(revision.seq);
    const own = bySeq.get(seq) ?? [];
    let expected = emptyDiffSummary();
    if (seq > 0) {
      const previous = revisions[index - 1]!;
      expected = computeGraphDiff({
        from: { kind: "revision", seq: Number(previous.seq), revisionId: String(previous.id), createdAt: String(previous.createdAt), historyComplete: previous.historyComplete === true },
        to: { kind: "revision", seq, revisionId: String(revision.id), createdAt: String(revision.createdAt), historyComplete: true },
        label: `Rev ${seq}`,
        stateAtFrom: state.graph(),
        anchorsAtFrom: [...state.anchors.values()],
        changes: own,
      }).summary;
    }
    for (const change of own) state.apply(change);
    const path = `${pathOf("revision", index)}/summary`;
    const entity = { type: "revision" as const, id: String(revision.id) };
    const recorded = jsonField(revision, "summary");
    if (!isObject(recorded)) {
      add(diag("SUMMARY_MISMATCH", path, `revision ${seq} has no summary object`, { entity }));
      return;
    }
    for (const key of Object.keys(recorded)) {
      if (!SUMMARY_KEYS.includes(key)) add(diag("SUMMARY_MISMATCH", `${path}/${key}`, `revision ${seq} records a summary field this format does not define`, { entity }));
    }
    for (const [key, value] of Object.entries(expected)) {
      const have = recorded[key];
      // A field a revision written before it existed does not carry is zero; anything present must be a count.
      if (have !== undefined && (typeof have !== "number" || !Number.isSafeInteger(have) || have < 0)) {
        add(diag("SUMMARY_MISMATCH", `${path}/${key}`, `revision ${seq} records ${key} as something other than a count`, { entity }));
      } else if ((have ?? 0) !== value) {
        add(diag("SUMMARY_MISMATCH", `${path}/${key}`, `revision ${seq} records ${key} = ${String(have ?? 0)}, its changes give ${String(value)}`, { entity }));
      }
    }
  });
  return true;
}

// ---------------------------------------------------------------- proposals

/** The hash covers the operations the proposal was created with; operations added by hand later are not part of the input. */
const HAND = "hand";

async function checkProposals(
  records: Records,
  opsByProposal: Map<string, ArchiveRecord[]>,
  opIndex: Map<ArchiveRecord, number>,
  reviewById: Map<string, ArchiveRecord>,
  reviewLog: ArchiveRecord[],
  revisionById: Map<string, ArchiveRecord>,
  add: Add,
): Promise<void> {
  // Review slots are taken one after another from 1: no gap, no repeat.
  const logSeqs = new Map<string, number[]>();
  reviewLog.forEach((entry, index) => {
    const proposal = String(entry.proposalId);
    const seqs = logSeqs.get(proposal) ?? [];
    seqs.push(Number(entry.seq));
    logSeqs.set(proposal, seqs);
    if (typeof entry.revisionId === "string") {
      const revision = revisionById.get(entry.revisionId);
      if (revision && revision.proposalId !== entry.proposalId) {
        add(diag("PROPOSAL_INCONSISTENT", `${pathOf("review-log", index)}/revisionId`, "the review-log entry points at a revision of another proposal", { entity: { type: "proposal", id: proposal } }));
      } else if (revision && revision.reviewLogId !== entry.id) {
        add(diag("PROPOSAL_INCONSISTENT", `${pathOf("review-log", index)}/revisionId`, "the revision the review-log entry produced does not name that entry", { entity: { type: "proposal", id: proposal } }));
      }
    }
  });
  for (const [proposal, seqs] of logSeqs) {
    const sorted = [...seqs].sort((a, b) => a - b);
    if (sorted.some((seq, i) => seq !== i + 1)) add(diag("PROPOSAL_INCONSISTENT", "proposals/review-log.jsonl", `the review-log entries of proposal ${excerpt(proposal)} are not numbered 1..${sorted.length} without gaps or repeats`, { entity: { type: "proposal", id: proposal } }));
  }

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
    // #3: the input patch hash is the digest of the operations the proposal was created with, in their original order.
    const original = ops.filter((op) => op.originalKind !== HAND);
    if (typeof proposal.inputPatchHash === "string") {
      const recomputed = await inputPatchHashOf(
        original.map((op) => ({ id: String(op.id), ord: Number(op.ord), originalKind: String(op.originalKind), originalPayload: jsonField(op, "originalPayload") })),
      );
      if (recomputed !== proposal.inputPatchHash) {
        add(diag("HASH_MISMATCH", `${path}/inputPatchHash`, "inputPatchHash is not the digest of the proposal's original operations", { entity }));
      }
    } else if (ops.length > 0) {
      // Only a proposal from before operations existed has no hash, and then it has no operations at all.
      add(diag("HASH_MISMATCH", `${path}/inputPatchHash`, "a proposal with operations must record the hash of its original input", { entity }));
    }
    // Decisions: an accepted operation has a decision, and commit and review-log entry agree with each other.
    for (const op of ops) {
      const opPath = pathOf("operation", opIndex.get(op) ?? 0);
      const status = String(op.status);
      const decision = jsonField(op, "decision") as { reviewLogId?: unknown; legacy?: unknown } | null;
      const committed = op.committedRevisionId;
      const revision = typeof committed === "string" ? revisionById.get(committed) : undefined;
      if (status === "accepted") {
        if (typeof committed === "string" && revision && revision.proposalId !== proposal.id) add(diag("PROPOSAL_INCONSISTENT", `${opPath}/committedRevisionId`, "an accepted operation is committed in a revision of another proposal", { entity }));
        if (decision === null) add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision`, "an accepted operation has no decision", { entity }));
      } else if (committed !== null) {
        add(diag("PROPOSAL_INCONSISTENT", `${opPath}/committedRevisionId`, `a ${status} operation cannot be committed in a revision`, { entity }));
      }
      if ((status === "rejected" || status === "accepted") && decision === null) add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision`, `a ${status} operation has no decision`, { entity }));
      if (status === "accepted" && !(decision && typeof decision.reviewLogId === "string")) {
        // `legacy` marks a decision on an operation synthesized for a pre-#6 proposal; it was still taken by a recorded decide.
        add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision/reviewLogId`, "an accepted operation must name the decide entry that accepted it", { entity }));
      }
      if (decision && typeof decision.reviewLogId === "string") {
        const entry = reviewById.get(decision.reviewLogId);
        if (!entry) add(diag("UNKNOWN_REFERENCE", `${opPath}/decision/reviewLogId`, "the decision names a review-log entry that is not in the archive", { entity }));
        else if (entry.proposalId !== proposal.id) add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision/reviewLogId`, "the decision names a review-log entry of another proposal", { entity }));
        else if (status === "accepted") {
          // An accepted operation's decision is the decide that wrote its revision; one with no effect has a decide with none.
          if (entry.action !== "decide") add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision/reviewLogId`, "an accepted operation's decision must be a decide entry", { entity }));
          if (typeof committed === "string" ? entry.revisionId !== committed : entry.revisionId !== null) {
            add(diag("PROPOSAL_INCONSISTENT", `${opPath}/decision/reviewLogId`, "the decision's review-log entry and the operation's committed revision disagree", { entity }));
          }
          if (typeof committed === "string" && revision && (revision.kind !== "proposal" || revision.reviewLogId !== entry.id)) {
            add(diag("PROPOSAL_INCONSISTENT", `${opPath}/committedRevisionId`, "an accepted operation is committed in a revision that is not the product of its decision", { entity }));
          }
        }
      }
    }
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

/** A revision of kind `proposal` is the product of exactly one decision of its proposal, which names it back. */
function checkRevisionLinks(revisions: ArchiveRecord[], proposals: Map<string, ArchiveRecord>, reviewById: Map<string, ArchiveRecord>, reviewLog: ArchiveRecord[], add: Add): void {
  const decided = new Map<string, number>();
  for (const entry of reviewLog) if (typeof entry.revisionId === "string") decided.set(entry.revisionId, (decided.get(entry.revisionId) ?? 0) + 1);
  const claimed = new Map<string, string>();
  revisions.forEach((revision, index) => {
    const path = pathOf("revision", index);
    const entity = { type: "revision" as const, id: String(revision.id) };
    if (revision.kind === "proposal") {
      if (revision.proposalId === null || !proposals.has(String(revision.proposalId))) add(diag("PROPOSAL_INCONSISTENT", `${path}/proposalId`, "a proposal revision must name its proposal", { entity }));
      if (typeof revision.reviewLogId !== "string") add(diag("PROPOSAL_INCONSISTENT", `${path}/reviewLogId`, "a proposal revision must name the decision that wrote it", { entity }));
    } else if (revision.proposalId !== null && revision.kind === "baseline") {
      add(diag("PROPOSAL_INCONSISTENT", `${path}/proposalId`, "a baseline revision has no proposal", { entity }));
    }
    if (typeof revision.reviewLogId === "string") {
      const entry = reviewById.get(revision.reviewLogId);
      if (!entry) add(diag("UNKNOWN_REFERENCE", `${path}/reviewLogId`, "the revision names a review-log entry that is not in the archive", { entity }));
      else {
        if (entry.proposalId !== revision.proposalId) add(diag("PROPOSAL_INCONSISTENT", `${path}/reviewLogId`, "the revision's review-log entry belongs to another proposal", { entity }));
        if (revision.kind === "proposal" && entry.action !== "decide") add(diag("PROPOSAL_INCONSISTENT", `${path}/reviewLogId`, "a proposal revision is the product of a decide entry", { entity }));
        if (entry.revisionId !== revision.id) add(diag("PROPOSAL_INCONSISTENT", `${path}/reviewLogId`, "the revision's review-log entry does not name the revision back", { entity }));
        const other = claimed.get(String(entry.id));
        if (other) add(diag("PROPOSAL_INCONSISTENT", `${path}/reviewLogId`, `two revisions (${excerpt(other)}) claim the same decision`, { entity }));
        claimed.set(String(entry.id), String(revision.id));
      }
    }
    if (typeof revision.reviewBaseSeq === "number" && revision.reviewBaseSeq >= Number(revision.seq)) {
      add(diag("PROPOSAL_INCONSISTENT", `${path}/reviewBaseSeq`, "a revision cannot be reviewed against itself or a later head", { entity }));
    }
  });
}

// ---------------------------------------------------------------- historical references

type Interval = [from: number, to: number];

/** Revisions during which an entity was part of the accepted graph: alive after revision s when from <= s < to. */
function lifetimes(stream: ChangeRef[], entityType: "node" | "edge"): Map<string, Interval[]> {
  const out = new Map<string, Interval[]>();
  for (const { change } of stream) {
    if (change.entityType !== entityType) continue;
    const seq = change.revisionSeq ?? 0;
    const gone = change.changeKind === "deleted" || change.changeKind === "merged" || change.after == null;
    const list = out.get(change.entityId) ?? [];
    const open = list.length > 0 && list[list.length - 1]![1] === Infinity;
    if (gone) {
      if (open) list[list.length - 1]![1] = seq;
    } else if (!open) list.push([seq, Infinity]);
    out.set(change.entityId, list);
  }
  return out;
}
const aliveAt = (intervals: Interval[] | undefined, seq: number): boolean => (intervals ?? []).some(([from, to]) => from <= seq && seq < to);

interface Targets {
  nodes: string[];
  edges: string[];
  sources: string[];
  anchors: string[];
  introduces: { node?: string; edge?: string };
}

/**
 * The entity references an operation payload carries, by what they must resolve to. `payload` is either the current
 * payload or the immutable original (which also embeds the draft `node` / `edge` content, so an `add_edge` names its endpoints).
 */
function targetsOfPayload(kind: string, p: Record<string, unknown>): Targets {
  const str = (v: unknown): string[] => (typeof v === "string" ? [v] : []);
  const none: Targets = { nodes: [], edges: [], sources: [], anchors: [], introduces: {} };
  switch (kind) {
    case "update_node":
    case "remove_node":
    case "set_frontier":
    case "clear_frontier":
    case "set_status":
      return { ...none, nodes: str(p.nodeId) };
    case "update_edge":
    case "remove_edge":
      return { ...none, edges: str(p.edgeId) };
    case "merge_nodes":
      return { ...none, nodes: [...str(p.fromId), ...str(p.intoId)] };
    case "attach_source":
      return { ...none, nodes: str(p.nodeId), sources: str(p.sourceId), anchors: str(p.anchorId) };
    case "add_node":
      return { ...none, nodes: isObject(p.possibleDuplicateOf) ? str(p.possibleDuplicateOf.nodeId) : [], introduces: { node: typeof p.nodeId === "string" ? p.nodeId : undefined } };
    case "add_edge": {
      const edge = isObject(p.edge) ? p.edge : {};
      return { ...none, nodes: [...str(edge.sourceId), ...str(edge.targetId)], introduces: { edge: typeof p.edgeId === "string" ? p.edgeId : undefined } };
    }
    default:
      return none;
  }
}
const targetsOf = (op: ArchiveRecord): Targets => targetsOfPayload(String(op.kind), isObject(jsonField(op, "payload")) ? (jsonField(op, "payload") as Record<string, unknown>) : {});
const originalTargetsOf = (op: ArchiveRecord): Targets | null => {
  const original = jsonField(op, "originalPayload");
  return op.originalKind === "hand" || !isObject(original) ? null : targetsOfPayload(String(op.originalKind), original);
};

/**
 * Historical references: snapshots and operations resolve against the history. An accepted operation's targets existed
 * in the revision before its commit (or are introduced by the same proposal); a deletion later on does not matter.
 * Draft rows are the add_* operations of their proposal that were not accepted.
 */
function checkReferences(
  records: Records,
  unverified: string[],
  proposals: Map<string, ArchiveRecord>,
  opsByProposal: Map<string, ArchiveRecord[]>,
  opIndex: Map<ArchiveRecord, number>,
  revisionById: Map<string, ArchiveRecord>,
  stream: ChangeRef[],
  add: Add,
): void {
  const sourceIds = new Set((records.get("source") ?? []).map((s) => String(s.id)));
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

  const nodeLife = lifetimes(stream, "node");
  const edgeLife = lifetimes(stream, "edge");
  // An edge or an evidence anchor in a snapshot hangs on nodes that are part of the graph at that revision.
  const anchorsBySeq = new Map<string, GraphRevisionChange>();
  const mergedAt = new Map<string, string>();
  for (const { change, index } of stream) {
    const state = change.after as Record<string, unknown> | null;
    if (change.entityType === "node" && change.changeKind === "merged" && isObject(state)) mergedAt.set(`${change.revisionSeq ?? 0}:${change.entityId}`, String(state.mergedInto));
    if (!state || change.changeKind === "deleted" || change.changeKind === "merged" || typeof state !== "object") continue;
    const seq = change.revisionSeq ?? 0;
    const path = `${pathOf("revision-change", index)}/after`;
    const ends = change.entityType === "edge" ? [state.sourceId, state.targetId] : change.entityType === "anchor" ? [state.nodeId] : [];
    for (const end of ends) {
      if (typeof end !== "string" || !aliveAt(nodeLife.get(end), seq)) add(diag("UNKNOWN_REFERENCE", path, `${change.entityType} ${excerpt(change.entityId)} hangs on node ${excerpt(end)}, which is not part of the graph at revision ${seq}`, { entity: { type: change.entityType as "edge", id: change.entityId } }));
    }
    if (change.entityType === "anchor") anchorsBySeq.set(`${seq}:${change.entityId}`, change);
  }
  const currentNodeIds = new Set((records.get("node") ?? []).map((n) => String(n.id)));
  const draftAnchorIds = new Set((records.get("anchor") ?? []).filter((a) => a.proposalId !== null).map((a) => `${String(a.proposalId)}:${String(a.id)}`));
  const draftNodes = new Map<string, ArchiveRecord[]>();
  for (const node of records.get("node") ?? []) {
    if (node.proposalId === null) continue;
    draftNodes.set(String(node.proposalId), [...(draftNodes.get(String(node.proposalId)) ?? []), node]);
  }
  const draftEdges = new Map<string, ArchiveRecord[]>();
  for (const edge of records.get("edge") ?? []) {
    if (edge.proposalId === null) continue;
    draftEdges.set(String(edge.proposalId), [...(draftEdges.get(String(edge.proposalId)) ?? []), edge]);
  }

  for (const [proposalId, ops] of opsByProposal) {
    const entity = { type: "proposal" as const, id: proposalId };
    const introducedNodes = new Set<string>();
    const introducedEdges = new Set<string>();
    const draftNodeIds = new Set((draftNodes.get(proposalId) ?? []).map((n) => String(n.id)));
    const draftEdgeIds = new Set((draftEdges.get(proposalId) ?? []).map((e) => String(e.id)));
    // What the proposal adds, by what it was created with (immutable) and by what its operations are now (rewritable).
    const originalNodes = new Set<string>();
    const originalEdges = new Set<string>();
    for (const op of ops) {
      const { introduces } = targetsOf(op);
      if (introduces.node) introducedNodes.add(introduces.node);
      if (introduces.edge) introducedEdges.add(introduces.edge);
      const created = originalTargetsOf(op)?.introduces;
      if (created?.node) originalNodes.add(created.node);
      if (created?.edge) originalEdges.add(created.edge);
    }
    // Draft rows <-> the add_* operations that were not accepted (rejected ones keep their drafts; an accepted one was promoted).
    const open = new Set<string>();
    const openEdges = new Set<string>();
    for (const op of ops) {
      if (op.status === "accepted") continue;
      const { introduces } = targetsOf(op);
      if (introduces.node) open.add(introduces.node);
      if (introduces.edge) openEdges.add(introduces.edge);
    }
    for (const node of draftNodes.get(proposalId) ?? []) {
      if (!open.has(String(node.id))) add(diag("PROPOSAL_INCONSISTENT", "graph/nodes.jsonl", `draft node ${excerpt(node.id)} is not introduced by an undecided or rejected add_node operation of its proposal`, { entity: { type: "node", id: String(node.id) } }));
    }
    for (const edge of draftEdges.get(proposalId) ?? []) {
      if (!openEdges.has(String(edge.id))) add(diag("PROPOSAL_INCONSISTENT", "graph/edges.jsonl", `draft edge ${excerpt(edge.id)} is not introduced by an undecided or rejected add_edge operation of its proposal`, { entity: { type: "edge", id: String(edge.id) } }));
    }
    for (const op of ops) {
      const path = pathOf("operation", opIndex.get(op) ?? 0);
      const targets = targetsOf(op);
      if ((op.status === "pending" || op.status === "conflict") && targets.introduces.node && !draftNodeIds.has(targets.introduces.node)) add(diag("PROPOSAL_INCONSISTENT", path, "a pending add_node operation has no draft node row", { entity }));
      // A pending add_edge may have lost its draft row only because deleting a node took the draft edges on it away (the
      // operation waits to be refreshed into a conflict). That needs evidence that an endpoint is gone: the endpoints in the
      // operation's current payload (hand-made and edited operations keep the edge content there), the ones it was created
      // with, and the drafts it depends on. With no endpoint recorded anywhere the loss cannot be explained or refuted, and
      // the result says so (`draft-edge-endpoints`) instead of claiming a full validation.
      if ((op.status === "pending" || op.status === "conflict") && targets.introduces.edge && !draftEdgeIds.has(targets.introduces.edge)) {
        // The operation's current payload is the authority on where the edge hangs now; an edit may have re-pointed it, so
        // the original endpoints say nothing about it. They (and the drafts it depends on) are only a fallback for an
        // operation that was never edited and so cannot have been re-pointed.
        const current = targets.nodes.length === 2 ? targets.nodes : null;
        const decision = jsonField(op, "decision");
        const edited = isObject(decision) && decision.editedFrom !== undefined;
        const endpoints = new Set<string>(current ?? (edited ? [] : (originalTargetsOf(op)?.nodes ?? [])));
        if (!current && !edited) {
          for (const dependency of idList(jsonField(op, "dependsOn"))) {
            const dependent = ops.find((o) => o.id === dependency);
            const introduced = dependent ? targetsOf(dependent).introduces.node : undefined;
            if (introduced) endpoints.add(introduced);
          }
        }
        if (endpoints.size === 0) {
          if (!unverified.includes("draft-edge-endpoints")) unverified.push("draft-edge-endpoints");
        } else if (![...endpoints].some((id) => !currentNodeIds.has(id))) {
          add(diag("PROPOSAL_INCONSISTENT", path, "a pending add_edge operation has no draft edge row, and none of its endpoints is gone", { entity }));
        }
      }
      for (const source of targets.sources) if (!sourceIds.has(source)) add(diag("UNKNOWN_REFERENCE", `${path}/payload/sourceId`, "the operation names a source that is not in the archive", { entity }));
      const revision = typeof op.committedRevisionId === "string" ? revisionById.get(op.committedRevisionId) : undefined;
      const seq = revision ? Number(revision.seq) : null;
      // The evidence anchor an attach_source declares: written in its revision when it took effect, a draft row while it
      // is undecided. A batch may accept it together with the removal of its target (no effect, no anchor); a target that
      // is gone also takes the draft anchor away, which leaves the operation a conflict.
      if (op.kind === "attach_source" && op.status !== "rejected") {
        const payload = isObject(jsonField(op, "payload")) ? (jsonField(op, "payload") as Record<string, unknown>) : {};
        for (const anchorId of targets.anchors) {
          let found = true;
          if (op.status === "accepted") {
            const nodeId = String(payload.nodeId);
            const tookEffect = seq !== null && aliveAt(nodeLife.get(nodeId), seq);
            const written = seq === null ? undefined : anchorsBySeq.get(`${seq}:${anchorId}`);
            const after = written?.after as { sourceId?: unknown; nodeId?: unknown } | null | undefined;
            const attributed = written !== undefined && (written.opId === op.id || (isObject(written.cause) && idList(written.cause.opIds).includes(String(op.id))));
            // The anchor sits on the node the operation named, or on the node that absorbed it in the same revision.
            const onNode = after !== null && after !== undefined && (after.nodeId === nodeId || (seq !== null && mergedAt.get(`${seq}:${nodeId}`) === after.nodeId));
            found = !tookEffect || (written !== undefined && written.changeKind === "created" && attributed && after?.sourceId === payload.sourceId && onNode);
          } else {
            const targetPresent = currentNodeIds.has(String(payload.nodeId));
            found = !targetPresent || draftAnchorIds.has(`${proposalId}:${anchorId}`);
          }
          if (!found) add(diag("UNKNOWN_REFERENCE", `${path}/payload/anchorId`, `the operation's anchor ${excerpt(anchorId)} is ${op.status === "accepted" ? "not written in the revision that committed it" : "not a draft anchor of its proposal"}`, { entity }));
        }
      }
      // The immutable original resolves against the input base the proposal was made on (or its own additions).
      const original = originalTargetsOf(op);
      const base = proposals.get(proposalId)?.inputBaseRevisionSeq;
      if (original && typeof base === "number") {
        for (const source of original.sources) if (!sourceIds.has(source)) add(diag("UNKNOWN_REFERENCE", `${path}/originalPayload/sourceId`, "the original operation names a source that is not in the archive", { entity }));
        for (const [targetsOfKind, life, introduced, label] of [
          [original.nodes, nodeLife, originalNodes, "node"],
          [original.edges, edgeLife, originalEdges, "edge"],
        ] as const) {
          for (const target of targetsOfKind) {
            if (!introduced.has(target) && !aliveAt(life.get(target), base)) add(diag("UNKNOWN_REFERENCE", `${path}/originalPayload`, `the original operation targets ${label} ${excerpt(target)}, which was not part of the input base (revision ${base})`, { entity }));
          }
        }
      }
      for (const [targetsOfKind, life, introduced, drafts, label] of [
        [targets.nodes, nodeLife, introducedNodes, draftNodeIds, "node"],
        [targets.edges, edgeLife, introducedEdges, draftEdgeIds, "edge"],
      ] as const) {
        for (const target of targetsOfKind) {
          if (introduced.has(target) && (op.status !== "accepted" || seq === null || (life.get(target)?.[0]?.[0] ?? Infinity) <= seq)) continue;
          const ok =
            op.status === "accepted" && seq !== null
              ? aliveAt(life.get(target), seq - 1)
              : life.has(target) || drafts.has(target) || introduced.has(target);
          if (!ok) add(diag("UNKNOWN_REFERENCE", `${path}/payload`, `the operation targets ${label} ${excerpt(target)}, which ${op.status === "accepted" ? "did not exist in the revision before its commit" : "never existed"}`, { entity }));
        }
      }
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
