import { emptyDiffSummary } from "../domain/diff";
import {
  normalizeClaimBasis,
  normalizeClaimOrigin,
  normalizeSourceOrigin,
  type ActorType,
  type Authorship,
  type DiffSummary,
  type EdgeType,
  type EntityType,
  type EventType,
  type ExplorationEdge,
  type ExplorationNode,
  type ExplorationSession,
  type ExtractorInfo,
  type GenerationType,
  type GraphCursor,
  type GraphEvent,
  type GraphRevision,
  type GraphRevisionChange,
  type Level,
  type MergeCandidate,
  type NodeContent,
  type NodeRevision,
  type NodeSourceAnchor,
  type NodeStatus,
  type NodeType,
  type OpDecision,
  type PatchOp,
  type PatchOperation,
  type PatchOpStatus,
  type Proposal,
  type ProposalInputKind,
  type ProposalStatus,
  type Provenance,
  type RevisionChangeEntityType,
  type RevisionChangeKind,
  type RevisionKind,
  type RevisionRef,
  type ReviewLogEntry,
  type Source,
  type SourceKind,
  type SourceMetadata,
  type SourceMetadataChange,
} from "../domain/types";

export interface AttributionRow {
  authorship: string;
  generation_type: string;
  provenance: string;
  approved_by_human: number;
  approved_at: string | null;
}

export interface NodeRow extends AttributionRow {
  id: string;
  proposal_id: string | null;
  type: string;
  title: string;
  body: string;
  status: string;
  stop_note: string | null;
  confidence: number | null;
  domain: string;
  source_refs: string;
  claim_origin: string | null;
  claim_speaker: string | null;
  claim_evidence: string | null;
  claim_basis?: string | null;
  x: number | null;
  y: number | null;
  pinned: number;
  created_at: string;
  updated_at: string;
  f_node_id: string | null;
  potential: string | null;
  uncertainty: string | null;
  next_action: string | null;
  blocked_by: string | null;
  reopen_condition: string | null;
  last_explored_at: string | null;
  f_authorship: string | null;
  f_generation_type: string | null;
  f_approved: number | null;
}

export interface EdgeRow extends AttributionRow {
  id: string;
  proposal_id: string | null;
  source_node_id: string;
  target_node_id: string;
  type: string;
  created_at: string;
}

export interface ProposalRow {
  id: string;
  source_id: string;
  source_name: string;
  source_origin: string | null;
  status: string;
  domain: string;
  extractor: string;
  merge_candidates: string;
  base_revision_seq: number | null;
  input_base_revision_seq?: number | null;
  input_base_kind?: string | null;
  review_base_revision_seq?: number | null;
  input_patch_hash?: string | null;
  input_kind: string | null;
  turn_id?: string | null;
  capture_id?: string | null;
  capture_client?: string | null;
  supersedes_proposal_id?: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface SourceRow {
  id: string;
  kind: string;
  origin: string | null;
  name: string;
  content: string;
  content_hash: string | null;
  author?: string | null;
  publisher?: string | null;
  original_url?: string | null;
  published_at?: string | null;
  metadata_seq?: number | null;
  created_at: string;
}

export interface SourceMetadataChangeRow {
  workspace_id: string;
  source_id: string;
  seq: number;
  before: string;
  after: string;
  reason: string | null;
  graph_revision_seq: number | null;
  head_at_write: number;
  head_asserted: number;
  created_at: string;
}

export interface RevisionRow {
  id: string;
  node_id: string;
  previous_revision_id: string | null;
  content: string;
  actor_type: string;
  generation_type: string;
  provenance: string;
  session_id: string | null;
  created_at: string;
}

export interface SessionRow {
  id: string;
  title: string;
  started_at: string;
  ended_at: string | null;
  summary: string | null;
}

export interface EventRow {
  id: string;
  session_id: string | null;
  revision_id: string | null;
  actor_type: string;
  event_type: string;
  entity_type: string;
  entity_id: string;
  before: string | null;
  after: string | null;
  timestamp: string;
}

export interface GraphRevisionRow {
  id: string;
  workspace_id: string;
  seq: number;
  parent_seq: number | null;
  review_base_seq: number | null;
  kind: string;
  actor_type: string;
  proposal_id: string | null;
  session_id: string | null;
  history_complete: number;
  summary: string;
  created_at: string;
}

export interface GraphRevisionChangeRow {
  id: string;
  workspace_id: string;
  revision_id: string;
  revision_seq?: number;
  ord: number;
  op_id: string | null;
  entity_type: string;
  entity_id: string;
  change_kind: string;
  cause: string | null;
  before: string | null;
  after: string | null;
}

export interface ProposalOperationRow {
  id: string;
  workspace_id: string;
  proposal_id: string;
  ord: number;
  kind: string;
  payload: string;
  original_kind?: string | null;
  original_payload?: string | null;
  expect: string;
  depends_on: string;
  status: string;
  conflict: string | null;
  decision: string | null;
  committed_revision_id: string | null;
  committed_revision_seq?: number | null;
  created_at: string;
}

export interface ReviewLogRow {
  id: string;
  proposal_id: string;
  seq: number;
  action: string;
  idempotency_key: string | null;
  request_hash: string;
  result: string;
  revision_id: string | null;
  created_at: string;
}

export function toReviewLogEntry(row: ReviewLogRow): ReviewLogEntry {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    seq: row.seq,
    action: row.action,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    result: JSON.parse(row.result) as unknown,
    revisionId: row.revision_id,
    createdAt: row.created_at,
  };
}

export interface NodeSourceAnchorRow {
  id: string;
  workspace_id: string;
  node_id: string;
  source_id: string;
  line_start: number | null;
  line_end: number | null;
  quote: string | null;
  claim_origin: string;
  claim_speaker: string | null;
  claim_evidence: string | null;
  revision_id: string | null;
  created_at: string;
}

export interface GraphCursorRow {
  workspace_id: string;
  name: string;
  revision_seq: number;
  updated_at: string;
}

/** Max items per IN (...) clause to stay well below D1's 100 bound-parameter limit. */
export const D1_IN_CHUNK_SIZE = 50;

export function chunkArray<T>(items: readonly T[], size = D1_IN_CHUNK_SIZE): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export const isUniqueConstraintError = (err: unknown): boolean => messageMatches(err, /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i);

/** `column` as `table.column`. SQLite and D1 both name it in the message. */
export const isNotNullConstraintError = (err: unknown, column: string): boolean => messageMatches(err, new RegExp(`NOT NULL constraint failed: ${column.replace(".", "\\.")}\\b`, "i"));

function messageMatches(err: unknown, pattern: RegExp): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    const message = current instanceof Error ? current.message : typeof current === "string" ? current : null;
    if (message && pattern.test(message)) return true;
    current = current instanceof Error ? current.cause : null;
  }
  return false;
}

export function isForeignKeyError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    const message = current instanceof Error ? current.message : typeof current === "string" ? current : null;
    if (message && /FOREIGN KEY constraint failed|SQLITE_CONSTRAINT_FOREIGNKEY/i.test(message)) return true;
    current = current instanceof Error ? current.cause : null;
  }
  return false;
}

/** A NOT NULL failure on the head barrier of `source_metadata_changes` (the graph head moved since the read). */
export function isHeadBarrierError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    const message = current instanceof Error ? current.message : typeof current === "string" ? current : null;
    if (message && /NOT NULL constraint failed.*head_asserted/i.test(message)) return true;
    current = current instanceof Error ? current.cause : null;
  }
  return false;
}

export function pick<T>(value: T | null | undefined, fallback: T | null | undefined): T | null {
  return value === undefined ? (fallback ?? null) : value;
}

export function contentOf(n: ExplorationNode): NodeContent {
  return {
    type: n.type,
    title: n.title,
    body: n.body,
    status: n.status,
    stopNote: n.stopNote,
    confidence: n.confidence,
    domain: n.domain,
    claimAttribution: n.claimAttribution,
  };
}

export function extractorProvenance(e: ExtractorInfo): Partial<Provenance> {
  return {
    capabilityId: e.capabilityId,
    capabilityVersion: e.capabilityVersion,
    ...(e.model ? { model: e.model } : {}),
    ...(e.traceId ? { traceId: e.traceId } : {}),
  };
}

export function summarizeEvents(events: GraphEvent[]): string {
  if (events.length === 0) return "No graph changes.";
  const counts = new Map<string, number>();
  for (const e of events) {
    const key = `${e.entityType} ${e.eventType}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, n]) => `${n} ${key}`).join(", ");
}

function attribution(row: AttributionRow) {
  return {
    authorship: row.authorship as Authorship,
    provenance: JSON.parse(row.provenance) as Provenance,
    approvedByHuman: row.approved_by_human === 1,
    approvedAt: row.approved_at,
  };
}

export function toNode(row: NodeRow): ExplorationNode {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    type: row.type as NodeType,
    title: row.title,
    body: row.body,
    status: row.status as NodeStatus,
    stopNote: row.stop_note,
    confidence: row.confidence,
    domain: row.domain,
    sourceRefs: JSON.parse(row.source_refs) as string[],
    claimAttribution: {
      origin: normalizeClaimOrigin(row.claim_origin),
      speaker: row.claim_speaker ?? null,
      evidence: row.claim_evidence ?? null,
      ...(row.claim_basis && row.claim_basis !== "legacy" ? { basis: normalizeClaimBasis(row.claim_basis) } : {}),
    },
    x: row.x,
    y: row.y,
    pinned: row.pinned === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...attribution(row),
    frontier: row.f_node_id
      ? {
          potential: row.potential as Level | null,
          uncertainty: row.uncertainty as Level | null,
          nextAction: row.next_action,
          blockedBy: row.blocked_by,
          reopenCondition: row.reopen_condition,
          lastExploredAt: row.last_explored_at ?? row.updated_at,
          authorship: (row.f_authorship ?? "human") as Authorship,
          generationType: (row.f_generation_type ?? "human") as GenerationType,
          approvedByHuman: row.f_approved === 1,
        }
      : null,
  };
}

export function toEdge(row: EdgeRow): ExplorationEdge {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    sourceId: row.source_node_id,
    targetId: row.target_node_id,
    type: row.type as EdgeType,
    createdAt: row.created_at,
    ...attribution(row),
  };
}

function captureClientName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const name = (JSON.parse(raw) as { name?: unknown }).name;
    return typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : null;
  } catch {
    return null;
  }
}

export function toProposal(row: ProposalRow): Proposal {
  return {
    id: row.id,
    sourceId: row.source_id,
    sourceName: row.source_name,
    sourceOrigin: normalizeSourceOrigin(row.source_origin),
    status: row.status as ProposalStatus,
    domain: row.domain,
    extractor: JSON.parse(row.extractor) as ExtractorInfo,
    mergeCandidates: JSON.parse(row.merge_candidates) as MergeCandidate[],
    baseRevisionSeq: row.base_revision_seq ?? null,
    inputBaseRevisionSeq: row.input_base_revision_seq ?? row.base_revision_seq ?? null,
    inputBaseKind: row.input_base_kind === "migrated_baseline" ? "migrated_baseline" : "recorded",
    reviewBaseRevisionSeq: row.review_base_revision_seq ?? row.base_revision_seq ?? null,
    inputPatchHash: row.input_patch_hash ?? null,
    inputKind: (row.input_kind ?? "import") as ProposalInputKind,
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    ...(row.capture_id ? { capture: { id: row.capture_id, clientName: captureClientName(row.capture_client) } } : {}),
    ...(row.supersedes_proposal_id ? { supersedesProposalId: row.supersedes_proposal_id } : {}),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

export function toSource(row: SourceRow): Source {
  return {
    id: row.id,
    kind: row.kind as SourceKind,
    origin: normalizeSourceOrigin(row.origin),
    name: row.name,
    content: row.content,
    contentHash: row.content_hash ?? null,
    author: row.author ?? null,
    publisher: row.publisher ?? null,
    originalUrl: row.original_url ?? null,
    publishedAt: row.published_at ?? null,
    metadataSeq: row.metadata_seq ?? 0,
    createdAt: row.created_at,
  };
}

export function sourceMetadataOf(source: Source): SourceMetadata {
  return {
    origin: source.origin,
    author: source.author ?? null,
    publisher: source.publisher ?? null,
    originalUrl: source.originalUrl ?? null,
    publishedAt: source.publishedAt ?? null,
  };
}

export function toSourceMetadataChange(row: SourceMetadataChangeRow): SourceMetadataChange {
  return {
    sourceId: row.source_id,
    seq: row.seq,
    before: JSON.parse(row.before) as SourceMetadata,
    after: JSON.parse(row.after) as SourceMetadata,
    reason: row.reason,
    graphRevisionSeq: row.graph_revision_seq,
    headAtWrite: row.head_at_write,
    createdAt: row.created_at,
  };
}

export function toRevision(row: RevisionRow): NodeRevision {
  return {
    id: row.id,
    nodeId: row.node_id,
    previousRevisionId: row.previous_revision_id,
    content: JSON.parse(row.content) as NodeContent,
    actorType: row.actor_type as ActorType,
    generationType: row.generation_type as GenerationType,
    provenance: JSON.parse(row.provenance) as Provenance,
    sessionId: row.session_id,
    createdAt: row.created_at,
  };
}

export function toSession(row: SessionRow): ExplorationSession {
  return { id: row.id, title: row.title, startedAt: row.started_at, endedAt: row.ended_at, summary: row.summary };
}

export function toEvent(row: EventRow): GraphEvent {
  return {
    id: row.id,
    sessionId: row.session_id,
    revisionId: row.revision_id ?? null,
    actorType: row.actor_type as ActorType,
    eventType: row.event_type as EventType,
    entityType: row.entity_type as EntityType,
    entityId: row.entity_id,
    before: row.before == null ? null : JSON.parse(row.before),
    after: row.after == null ? null : JSON.parse(row.after),
    timestamp: row.timestamp,
  };
}

export function baselineLabel(createdAt: string, historyComplete: boolean): string {
  return historyComplete
    ? `Baseline — empty origin (${createdAt})`
    : `Baseline — snapshot taken ${createdAt}; earlier history is not reconstructable`;
}

export function toGraphRevision(row: GraphRevisionRow): GraphRevision {
  const historyComplete = row.history_complete === 1;
  const kind = row.kind as RevisionKind;
  const parsedSummary = row.summary ? (JSON.parse(row.summary) as Partial<DiffSummary>) : {};
  return {
    id: row.id,
    seq: row.seq,
    parentSeq: row.parent_seq,
    reviewBaseSeq: row.review_base_seq,
    kind,
    actorType: row.actor_type as ActorType,
    proposalId: row.proposal_id,
    sessionId: row.session_id,
    historyComplete,
    summary: { ...emptyDiffSummary(), ...parsedSummary },
    createdAt: row.created_at,
    ...(kind === "baseline" ? { label: baselineLabel(row.created_at, historyComplete) } : {}),
  };
}

export function toRevisionRef(rev: GraphRevision): RevisionRef {
  return {
    kind: "revision",
    seq: rev.seq,
    revisionId: rev.id,
    createdAt: rev.createdAt,
    historyComplete: rev.historyComplete,
  };
}

export function toGraphRevisionChange(row: GraphRevisionChangeRow): GraphRevisionChange {
  return {
    id: row.id,
    revisionId: row.revision_id,
    ...(row.revision_seq != null ? { revisionSeq: row.revision_seq } : {}),
    ord: row.ord,
    opId: row.op_id,
    entityType: row.entity_type as RevisionChangeEntityType,
    entityId: row.entity_id,
    changeKind: row.change_kind as RevisionChangeKind,
    ...(row.cause ? { cause: JSON.parse(row.cause) } : {}),
    before: row.before == null ? null : JSON.parse(row.before),
    after: row.after == null ? null : JSON.parse(row.after),
  };
}

export function toPatchOperation(row: ProposalOperationRow): PatchOperation {
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  const expect = row.expect ? (JSON.parse(row.expect) as Record<string, unknown>) : {};
  const kind = row.kind as PatchOp["kind"];
  let op: PatchOp;
  switch (kind) {
    case "update_node":
      op = { kind, nodeId: payload.nodeId as string, set: payload.set as Record<string, unknown>, expect } as PatchOp;
      break;
    case "remove_node":
      op = { kind, nodeId: payload.nodeId as string, expect } as PatchOp;
      break;
    case "update_edge":
      op = { kind, edgeId: payload.edgeId as string, set: payload.set as { type: EdgeType }, expect: expect as { type: EdgeType } };
      break;
    case "remove_edge":
      op = { kind, edgeId: payload.edgeId as string, expect: expect as { type: EdgeType } };
      break;
    case "set_frontier":
      op = {
        kind,
        nodeId: payload.nodeId as string,
        set: payload.set as PatchOp extends { kind: "set_frontier"; set: infer S } ? S : never,
        expect: ("__isNull" in expect && expect.__isNull ? null : (expect as unknown)) as PatchOp extends { kind: "set_frontier"; expect: infer E } ? E : never,
      };
      break;
    case "clear_frontier":
      op = {
        kind,
        nodeId: payload.nodeId as string,
        expect: expect as unknown as PatchOp extends { kind: "clear_frontier"; expect: infer E } ? E : never,
      };
      break;
    case "set_status":
      op = {
        kind,
        nodeId: payload.nodeId as string,
        status: payload.status as NodeStatus,
        stopNote: (payload.stopNote as string | null) ?? null,
        expect: expect as { status: NodeStatus },
      };
      break;
    default: {
      // add_* payloads also carry the full draft content, which is not part of the op view.
      const { node: _node, edge: _edge, ...rest } = payload;
      op = { kind, ...rest } as PatchOp;
      break;
    }
  }
  const decision = row.decision ? (JSON.parse(row.decision) as OpDecision) : null;
  const conflict = row.conflict ? (JSON.parse(row.conflict) as PatchOperation["conflict"]) : undefined;
  return {
    id: row.id,
    proposalId: row.proposal_id,
    ord: row.ord,
    op,
    dependsOn: JSON.parse(row.depends_on) as string[],
    status: row.status as PatchOpStatus,
    decision,
    ...(conflict ? { conflict } : {}),
    committedRevisionId: row.committed_revision_id,
    committedRevisionSeq: row.committed_revision_seq ?? null,
    createdAt: row.created_at,
  };
}

export function serializePatchOp(op: PatchOp): { payload: string; expect: string } {
  switch (op.kind) {
    case "update_node":
      return { payload: JSON.stringify({ nodeId: op.nodeId, set: op.set }), expect: JSON.stringify(op.expect) };
    case "remove_node":
      return { payload: JSON.stringify({ nodeId: op.nodeId }), expect: JSON.stringify(op.expect) };
    case "update_edge":
      return { payload: JSON.stringify({ edgeId: op.edgeId, set: op.set }), expect: JSON.stringify(op.expect) };
    case "remove_edge":
      return { payload: JSON.stringify({ edgeId: op.edgeId }), expect: JSON.stringify(op.expect) };
    case "set_frontier":
      return {
        payload: JSON.stringify({ nodeId: op.nodeId, set: op.set }),
        expect: JSON.stringify(op.expect === null ? { __isNull: true } : op.expect),
      };
    case "clear_frontier":
      return { payload: JSON.stringify({ nodeId: op.nodeId }), expect: JSON.stringify(op.expect) };
    case "set_status":
      return { payload: JSON.stringify({ nodeId: op.nodeId, status: op.status, stopNote: op.stopNote }), expect: JSON.stringify(op.expect) };
    case "add_node":
      return {
        payload: JSON.stringify({
          nodeId: op.nodeId,
          ...(op.possibleDuplicateOf ? { possibleDuplicateOf: op.possibleDuplicateOf } : {}),
        }),
        expect: "{}",
      };
    case "add_edge":
      return { payload: JSON.stringify({ edgeId: op.edgeId }), expect: "{}" };
    case "merge_nodes":
      return { payload: JSON.stringify({ fromId: op.fromId, intoId: op.intoId }), expect: "{}" };
    case "attach_source":
      return {
        payload: JSON.stringify({
          anchorId: op.anchorId,
          nodeId: op.nodeId,
          sourceId: op.sourceId,
          anchor: op.anchor,
          claimAttribution: op.claimAttribution,
        }),
        expect: "{}",
      };
  }
}

export function toNodeSourceAnchor(row: NodeSourceAnchorRow): NodeSourceAnchor {
  return {
    id: row.id,
    nodeId: row.node_id,
    sourceId: row.source_id,
    anchor:
      row.line_start != null && row.line_end != null
        ? { lineStart: row.line_start, lineEnd: row.line_end, quote: row.quote ?? "" }
        : null,
    claimAttribution: {
      origin: normalizeClaimOrigin(row.claim_origin),
      speaker: row.claim_speaker ?? null,
      evidence: row.claim_evidence ?? null,
    },
    revisionId: row.revision_id,
    createdAt: row.created_at,
  };
}

export function toGraphCursor(row: GraphCursorRow): GraphCursor {
  return {
    name: row.name,
    revisionSeq: row.revision_seq,
    updatedAt: row.updated_at,
  };
}
