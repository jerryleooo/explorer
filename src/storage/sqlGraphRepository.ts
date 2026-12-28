import { findRemovedReferences, type RemovedReference } from "../domain/removedReferences";
import { relationsDigest } from "../domain/relationsDigest";
import { assembleInputComparison, assembleRevisionComparison, parseCompare } from "../domain/comparisonView";
import type { CompareSpec, ComparisonQuery, ComparisonView } from "../domain/comparisonView";
import { snapshotHistory, type DiffProjection, type SnapshotHistory, type TimeResolution } from "../domain/canonicalDiff";
import {
  composeCommitted,
  computeGraphDiff,
  emptyDiffSummary,
  monotonicTimestamp,
  projectDiff,
  resolveRevisionAt,
  resolveTimeRange,
  frontierKnowledge,
  frontierKnowledgeEqual,
  nodeKnowledgeEqual,
  reconstructAnchorsFromChanges,
  reconstructGraphFromChanges,
} from "../domain/diff";
import {
  RECLASSIFIED_SUFFIX,
  attributionConflict,
  attributionViolation,
  confirmationMatches,
  perspectiveOf,
  producerClaimBasis,
  withClaimBasis,
} from "../domain/attribution";
import {
  applyPatch,
  checkSelectionDependencies,
  detectConflicts,
  edgeKey,
  findDependentOps,
  mergeClaimAttribution,
  mergedAnchorId,
  validatePatch,
} from "../domain/patch";
import { materializePatchInputs, pickExpectFromNode } from "../domain/patchAdmission";
import {
  ConflictError,
  StorageIntegrityError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
  type CreationReceipt,
  type CursorStatus,
  type DecideOperationsInput,
  type DecideOperationsResult,
  type EditOperationInput,
  type GraphRepository,
  type GraphRevisionDetail,
  type KeptSeparatePair,
  type AttachEvidenceInput,
  type AttachEvidenceResult,
  type NewPatchOpInput,
  type NewPatchProposal,
  type NewProposal,
  type PatchProposalResult,
  type RefreshProposalResult,
  type ReviewOptions,
} from "../domain/repository";
import {
  authorshipOf,
  claimBasisOf,
  normalizeClaimOrigin,
  normalizeSourceOrigin,
  type ActorType,
  type ClaimAttribution,
  type CommittedDiff,
  type Authorship,
  type BlockedOp,
  type ConflictInfo,
  type EdgeType,
  type EntityType,
  type EventType,
  type ClaimOrigin,
  type ExplorationEdge,
  type ExplorationNode,
  type ExplorationSession,
  type FrontierInput,
  type FrontierState,
  type GenerationType,
  type Graph,
  type GraphDiff,
  type GraphEvent,
  type GraphExport,
  type GraphRevision,
  type GraphRevisionChange,
  type MergeCandidate,
  type MergeConflictConfirmation,
  type NewEdge,
  type NewNode,
  type NodeFieldsPatch,
  type NodePatch,
  type NodeRevision,
  type NodeSourceAnchor,
  type OpDecision,
  type PatchOp,
  type PatchOperation,
  type Proposal,
  type ProposalDiff,
  type ProposalView,
  type Provenance,
  type ReviewLogEntry,
  type Source,
  type SourceMetadata,
  type SourceMetadataChange,
  type SourceMetadataSnapshot,
  type SourcePatch,
  type SourcePatchResult,
  type InterchangeRef,
} from "../domain/types";
import { sanitizeClaimAttribution } from "../import/extraction";
import { deriveFromSourceOrigin, isQuotedLine } from "../import/heuristicExtractor";
import { extractionToPatch, hashSourceContent } from "../import/extractionToPatch";
import { sameClaim } from "../conversation/equivalence";
import { LOCK_TIMEOUT_MARGIN_MS, PRODUCER_TIMEOUT_MS } from "../conversation/types";
import {
  HYBRID_MAP,
  KNOWN_VIEWS,
  normalizeSpatial,
  planNodeLayout,
  spatialOf,
  type SpatialChange,
  staleLayout,
  type LayoutBatchInput,
  type LayoutBatchResult,
  type NodeLayoutInput,
  type NodeLayoutResult,
  type PlacementPage,
  type PlacementQuery,
  type SpatialState,
} from "../domain/spatial";
import {
  bumpVersion,
  decodeToken,
  encodeToken,
  ensurePlacementRows,
  envelopeGuards,
  headGuard,
  insertPlacement,
  isLayoutGuardError,
  nodeGuard,
  normalizedFromRow,
  releaseGuard,
  stampGuard,
  stampMatches,
  targetGuards,
  writeEnvelopes,
  writeNodeSpatial,
  writeTargets,
  type LayoutStamp,
} from "./mapPlacements";
import { withIndexMaintenance } from "../retrieval/maintenance";
import type { RetrievalPort } from "../retrieval/port";
import { GraphQueryService, type ContextQuery, type NeighborhoodQuery, type SearchQuery } from "../retrieval/service";
import type { QueryContext } from "../retrieval/types";
import { ensureRetrievalReady, type EnsureOptions, type EnsureResult } from "../retrieval/searchIndex";
import { indexSourceLines } from "../retrieval/sourceLines";
import type { SqlDatabase, SqlStatement, SqlValue } from "./sql";
import { SqlConversationRepository } from "./sqlConversationRepository";
import {
  baselineLabel,
  chunkArray,
  contentOf,
  extractorProvenance,
  isForeignKeyError,
  isUniqueConstraintError,
  pick,
  serializePatchOp,
  summarizeEvents,
  toEdge,
  toEvent,
  toGraphCursor,
  toGraphRevision,
  toGraphRevisionChange,
  toNode,
  toNodeSourceAnchor,
  toPatchOperation,
  toProposal,
  toRevision,
  toReviewLogEntry,
  toRevisionRef,
  toSession,
  toSource,
  toSourceMetadataChange,
  sourceMetadataOf,
  isHeadBarrierError,
  type EdgeRow,
  type EventRow,
  type GraphCursorRow,
  type GraphRevisionChangeRow,
  type GraphRevisionRow,
  type NodeRow,
  type NodeSourceAnchorRow,
  type ProposalOperationRow,
  type ProposalRow,
  type ReviewLogRow,
  type RevisionRow,
  type SessionRow,
  type SourceMetadataChangeRow,
  type SourceRow,
} from "./sqlHelpers";

export { summarizeEvents };

const MAX_REASON = 280;

const NODE_SELECT = `
  SELECT n.*, f.node_id AS f_node_id, f.potential, f.uncertainty, f.next_action, f.blocked_by,
         f.reopen_condition, f.last_explored_at, f.authorship AS f_authorship,
         f.generation_type AS f_generation_type, f.approved_by_human AS f_approved
  FROM nodes n LEFT JOIN frontiers f ON f.node_id = n.id`;

const PROPOSAL_SELECT = `SELECT p.*, s.name AS source_name, s.origin AS source_origin FROM proposals p JOIN sources s ON s.id = p.source_id`;

export interface RepositoryOptions {
  workspaceId?: string;
  now?: () => Date;
  newId?: () => string;
  /** A processing turn older than this is overdue and may be claimed as timed out (#9 §4.0). */
  lockTimeoutMs?: number;
  /** Test hook between planning a review mutation and its batch. */
  beforeDecisionCommit?: () => Promise<void>;
  /** Test hook between planning a source update and its batch. */
  beforeSourceCommit?: () => Promise<void>;
  /**
   * Keeps the retrieval search index (#20) current: after every committed graph revision a bounded
   * `ensureRetrievalReady` runs as a separate step. Default on; `false` leaves maintenance to explicit callers.
   */
  maintainSearchIndex?: boolean | EnsureOptions;
}

type ReviewAction = "decide" | "edit" | "refresh";

interface ReviewState {
  head: GraphRevision;
  proposal: Proposal;
  operations: PatchOperation[];
  reviewLogId: string;
  ts: string;
  session: ExplorationSession | null;
}

/** What a merge-candidate review edit stores in the review log (the durable Keep separate record). */
interface MergeCandidateResult {
  decision: "merge" | "keep";
  proposedNodeId?: string;
  existingNodeId?: string;
  proposedAttribution?: { origin: ClaimOrigin; speaker: string | null } | null;
  existingAttribution?: { origin: ClaimOrigin; speaker: string | null } | null;
}

interface ReviewPlan<T> {
  result: T;
  statements: SqlStatement[];
  /** Set when the plan commits a graph revision. */
  revisionId?: string;
  /** Set when the plan writes no revision but is only valid on the head it read. */
  pinsHead?: boolean;
}

interface ReviewContext {
  graph: Graph;
  draftNodes: Map<string, ExplorationNode>;
  draftEdges: Map<string, ExplorationEdge>;
  anchors: NodeSourceAnchor[];
  changes: GraphRevisionChange[];
  validSourceIds: Set<string>;
}

export interface ProposalSource {
  id: string;
  name: string;
  origin: Source["origin"];
  insert: SqlStatement | null;
  /** Line-offset rows of a newly inserted source (§7.1), written in the same batch. */
  lineStmts?: SqlStatement[];
}

/** Everything `prepareProposal` needs; the head and graph are the ones the proposal is based on (§4.1 step 2). */
/** The id of the stand-in baseline a read-only check uses before a workspace has any revision history. */
export const STAND_IN_BASELINE_ID = "unmaterialized-baseline";

export interface ProposalDraft {
  head: GraphRevision;
  graph: Graph;
  /** Accepted evidence at that same head. Read at the current head when omitted. */
  anchors?: NodeSourceAnchor[];
  proposalId?: string;
  /**
   * An explicit input/review base below `head` (#16 §7.4): `graph` and `anchors` are then the accepted state at that
   * base, and `previewContext` carries what the review reads at the head, exactly as a proposal that waited there would.
   */
  baseSeq?: number;
  /** Rows of sources created by this very batch (a reviewed import's own sources); ops may reference them. */
  extraSources?: Array<{ id: string; insert: SqlStatement; lineStmts: SqlStatement[] }>;
  /** Statements committed with the proposal, after its rows and before the receipt (the interchange job row). */
  withProposal?: (created: PatchProposalResult) => SqlStatement[];
  previewContext?: { graph: Graph; anchors: NodeSourceAnchor[]; changes: GraphRevisionChange[] };
  /**
   * What a first import must create with its proposal, in the SAME batch: the workspace's namespace and baseline. If the batch
   * fails for any reason, none of it exists afterwards. `creates` says what the statements stand for, so a lost race is told apart
   * from an id clash.
   */
  initialization?: { statements: SqlStatement[]; creates: { namespace: boolean; baseline: boolean } };
  ts: string;
  source: ProposalSource;
  domain: string;
  extractor: Proposal["extractor"];
  inputKind: NonNullable<Proposal["inputKind"]>;
  operations: readonly NewPatchOpInput[];
  mergeCandidates: MergeCandidate[];
  producingClaimOrigin?: NewPatchProposal["producingClaimOrigin"];
  producingSpeaker?: string | null;
  receipt?: CreationReceipt;
  receiptBody?: (result: PatchProposalResult) => unknown;
  /**
   * The head the caller's input was produced from. The write is guarded in its own batch: if the accepted head is no longer
   * this seq, nothing (source, proposal, receipt) is written and the call fails with `HEAD_MOVED`.
   */
  expectedHeadSeq?: number;
  /** Set for a conversation turn (#9): it owns the proposal, covers several source occurrences and may refine a draft. */
  turn?: {
    turnId: string;
    /** Every readable source occurrence of the turn, in order. The first is the proposal's primary source. */
    sourceIds: string[];
    supersedes?: { proposalId: string; retainedNodeIds: ReadonlySet<string>; retainedEdgeIds: ReadonlySet<string> };
  };
}

export interface PreparedProposal extends PatchProposalResult {
  /** The proposal INSERT. A refinement places its review CAS between this and `rows`. */
  header: SqlStatement;
  rows: SqlStatement[];
}

type DraftContent = { node?: ExplorationNode; edge?: ExplorationEdge };
type OriginalPayload = Record<string, unknown> & DraftContent & { dependsOn: string[] };

/** GraphRepository over any SQLite-dialect database (D1 in web mode, local SQLite in tests/desktop). */
type LayoutField = "x" | "y" | "pinned";
const LAYOUT_FIELDS: readonly LayoutField[] = ["x", "y", "pinned"];
const LIVE_LAYOUT: Record<LayoutField, string> = { x: "n.x", y: "n.y", pinned: "json(CASE n.pinned WHEN 1 THEN 'true' ELSE 'false' END)" };
const NODE_PATCH_COLUMNS: ReadonlyArray<[Exclude<keyof NodeFieldsPatch, LayoutField>, string]> = [
  ["type", "type"],
  ["title", "title"],
  ["body", "body"],
  ["status", "status"],
  ["stopNote", "stop_note"],
  ["confidence", "confidence"],
  ["domain", "domain"],
  ["sourceRefs", "source_refs"],
];

export class SqlGraphRepository implements GraphRepository, RetrievalPort {
  private readonly ws: string;
  private readonly rawDb: SqlDatabase;
  private readonly db: SqlDatabase;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly beforeDecisionCommit?: () => Promise<void>;
  private readonly lockTimeoutMs: number;
  private readonly beforeSourceCommit?: () => Promise<void>;
  private revisionSchemaCache: boolean | null = null;
  private conversationPort: SqlConversationRepository | null = null;
  private layoutSchemaCache: boolean | null = null;

  constructor(
    db: SqlDatabase,
    options: RepositoryOptions = {},
  ) {
    this.ws = options.workspaceId ?? "default";
    this.rawDb = db;
    this.db = options.maintainSearchIndex === false ? db : withIndexMaintenance(db, this.ws, typeof options.maintainSearchIndex === "object" ? options.maintainSearchIndex : {});
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.beforeDecisionCommit = options.beforeDecisionCommit;
    this.beforeSourceCommit = options.beforeSourceCommit;
    this.lockTimeoutMs = options.lockTimeoutMs ?? PRODUCER_TIMEOUT_MS + LOCK_TIMEOUT_MARGIN_MS;
  }

  /** The conversation port (#9): turns, messages and the atomic turn outcome, over the same database and workspace. */
  get conversation(): SqlConversationRepository {
    this.conversationPort ??= new SqlConversationRepository(this.db, this, {
      workspaceId: this.ws,
      now: this.now,
      newId: this.newId,
      lockTimeoutMs: this.lockTimeoutMs,
    });
    return this.conversationPort;
  }

  /** The conversation port bound to one dedicated thread, over the same database and workspace (#42: one thread per capture). */
  conversationForThread(threadId: string): SqlConversationRepository {
    return new SqlConversationRepository(this.db, this, { workspaceId: this.ws, now: this.now, newId: this.newId, lockTimeoutMs: this.lockTimeoutMs, threadId });
  }

  /**
   * Accepted graph and evidence exactly as they stood at revision `seq` (the head by default), without writing
   * anything: a turn's proposal is normalized and validated against its pinned base (#9 §4.1 step 2).
   */
  async acceptedStateAt(seq?: number): Promise<{
    head: GraphRevision;
    graph: Graph;
    anchors: NodeSourceAnchor[];
    sourceHashes: Map<string, string>;
    liveNodeIds: Set<string>;
  }> {
    const current = await this.ensureBaseline();
    const target = seq ?? current.seq;
    const head = target === current.seq ? current : await this.requireGraphRevision(target);
    const state = await this.snapshotAt(target);
    const rows = await this.db.all<SourceRow>(`SELECT * FROM sources WHERE workspace_id = ?`, [this.ws]);
    const sourceHashes = new Map<string, string>();
    for (const row of rows) sourceHashes.set(row.id, row.content_hash ?? (await hashSourceContent(row.content)));
    const live = await this.db.all<{ id: string }>(`SELECT id FROM nodes WHERE workspace_id = ?`, [this.ws]);
    return { head, graph: state.graph, anchors: state.anchors, sourceHashes, liveNodeIds: new Set(live.map((n) => n.id)) };
  }

  /** Write-path helper (§5.6): initializes history if needed, then advances the search index by at most `maxSteps`. */
  async ensureRetrievalReady(opts?: EnsureOptions): Promise<EnsureResult> {
    if (!(await this.hasRevisionSchema()) || !(await this.hasSearchIndexSchema())) return { status: "unsupported", steps: 0, indexedThroughSeq: null };
    await this.ensureBaseline();
    return ensureRetrievalReady(this.rawDb, this.ws, opts);
  }

  private searchIndexSchemaCache: boolean | null = null;

  private async hasSearchIndexSchema(): Promise<boolean> {
    if (this.searchIndexSchemaCache === true) return true;
    const row = await this.rawDb.first<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'graph_source_lines'`);
    this.searchIndexSchemaCache = row !== null;
    return this.searchIndexSchemaCache;
  }

  private retrieval(): { svc: GraphQueryService; ctx: QueryContext } {
    return {
      svc: new GraphQueryService(this.rawDb),
      ctx: { workspaceId: this.ws, principal: { kind: "user", id: "repository" } },
    };
  }

  retrieveContext(query: ContextQuery) {
    const { svc, ctx } = this.retrieval();
    return svc.retrieveContext(ctx, query);
  }

  searchNodes(query: SearchQuery) {
    const { svc, ctx } = this.retrieval();
    return svc.search(ctx, query);
  }

  getNeighborhood(query: NeighborhoodQuery) {
    const { svc, ctx } = this.retrieval();
    return svc.getNeighborhood(ctx, query);
  }

  private async reviewConflict(proposalId: string, reviewSeq: number): Promise<never> {
    const ops = await this.db.all<{ id: string; status: string }>(
      `SELECT id, status FROM proposal_operations WHERE workspace_id = ? AND proposal_id = ? ORDER BY ord`,
      [this.ws, proposalId],
    );
    throw new ConflictError("proposal review changed concurrently", "REVIEW_CONFLICT", {
      reviewSeq,
      operations: ops.map((op) => ({ opId: op.id, status: op.status })),
    });
  }

  private async hasRevisionSchema(): Promise<boolean> {
    if (this.revisionSchemaCache !== null) return this.revisionSchemaCache;
    const row = await this.db.first<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'graph_revisions'`,
    );
    this.revisionSchemaCache = row !== null;
    return this.revisionSchemaCache;
  }

  /** False on a database that has not applied the map presentation migration yet; its writes then skip the mirror. */
  private async hasLayoutSchema(): Promise<boolean> {
    if (this.layoutSchemaCache !== null) return this.layoutSchemaCache;
    const row = await this.db.first<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'map_placements'`);
    this.layoutSchemaCache = row !== null;
    return this.layoutSchemaCache;
  }

  /** Spatial writes have no safe fallback without the tables: refuse before anything is written. */
  private async requireLayoutSchema(): Promise<void> {
    if (!(await this.hasLayoutSchema())) {
      throw new Error("no such table: map_placements (apply migration 0005_map_presentation.sql before writing layout)");
    }
  }

  /**
   * Idempotently ensures revision seq = 0 (baseline) and the `last_seen` cursor exist for this workspace.
   * Safe under concurrent first requests via UNIQUE(workspace_id, seq).
   */
  private async ensureBaseline(): Promise<GraphRevision> {
    const plan = await this.planBaseline();
    if (plan.statements.length === 0) return plan.revision;
    try {
      await this.db.batch(plan.statements);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const winner = await this.db.first<GraphRevisionRow>(
          `SELECT * FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`,
          [this.ws],
        );
        if (winner) return toGraphRevision(winner);
      }
      throw err;
    }
    return plan.revision;
  }

  /**
   * The baseline this workspace has, or the one `ensureBaseline` would write, WITHOUT writing it: `statements` is empty when it
   * exists. A caller that must create the baseline atomically with something else (a first import) writes `statements` in its own batch.
   */
  async planBaseline(): Promise<{ revision: GraphRevision; statements: SqlStatement[] }> {
    const existing = await this.db.first<GraphRevisionRow>(
      `SELECT * FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`,
      [this.ws],
    );
    if (existing) return { revision: toGraphRevision(existing), statements: [] };

    const [graph, hasProp, hasEvt] = await Promise.all([
      this.getGraph(),
      this.db.first<{ id: string }>(`SELECT id FROM proposals WHERE workspace_id = ? LIMIT 1`, [this.ws]),
      this.db.first<{ id: string }>(`SELECT id FROM session_events WHERE workspace_id = ? LIMIT 1`, [this.ws]),
    ]);

    const isMigrated = graph.nodes.length > 0 || graph.edges.length > 0 || hasProp !== null || hasEvt !== null;
    const historyComplete = !isMigrated;
    const ts = this.timestamp();
    const revId = this.newId();
    const summary = emptyDiffSummary();

    const statements: SqlStatement[] = [
      {
        sql: `INSERT INTO graph_revisions (id, workspace_id, seq, parent_seq, kind, actor_type, history_complete, summary, created_at)
              VALUES (?, ?, 0, NULL, 'baseline', 'human', ?, ?, ?)`,
        params: [revId, this.ws, historyComplete ? 1 : 0, JSON.stringify(summary), ts],
      },
    ];

    const anchors = await this.loadAcceptedAnchors();
    const baselineRow = (entityType: GraphRevisionChange["entityType"], entityId: string, after: unknown): GraphRevisionChange => ({
      id: this.newId(),
      revisionId: revId,
      revisionSeq: 0,
      ord: 0,
      opId: null,
      entityType,
      entityId,
      changeKind: "baseline",
      before: null,
      after,
    });
    const baseline: GraphRevisionChange[] = [];
    for (const node of graph.nodes) {
      baseline.push(baselineRow("node", node.id, node));
      if (node.frontier) baseline.push(baselineRow("frontier", node.id, node.frontier));
    }
    for (const edge of graph.edges) baseline.push(baselineRow("edge", edge.id, edge));
    for (const anchor of anchors) baseline.push(baselineRow("anchor", anchor.id, anchor));
    statements.push(...baseline.map((ch, ord) => this.insertRevisionChangeStmt({ ...ch, ord })));

    statements.push({
      sql: `INSERT OR IGNORE INTO graph_cursors (workspace_id, name, revision_seq, updated_at) VALUES (?, 'last_seen', 0, ?)`,
      params: [this.ws, ts],
    });

    return {
      statements,
      revision: {
        id: revId,
        seq: 0,
        parentSeq: null,
        reviewBaseSeq: null,
        kind: "baseline",
        actorType: "human",
        proposalId: null,
        sessionId: null,
        historyComplete,
        summary,
        createdAt: ts,
        label: baselineLabel(ts, historyComplete),
      },
    };
  }

  /**
   * Head that a commit builds on. Read it before the entities the commit is computed from: a writer that
   * lands in between then takes head + 1 and aborts this batch instead of being overwritten.
   */
  private async pinHead(): Promise<GraphRevision | null> {
    return (await this.hasRevisionSchema()) ? this.ensureBaseline() : null;
  }

  /** Retries a manual knowledge commit once if a concurrent writer took head + 1. */
  private async withManualRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt === 0 && err instanceof ConflictError && err.code === "HEAD_MOVED") continue;
        throw err;
      }
    }
    throw new ConflictError("head moved concurrently", "HEAD_MOVED");
  }

  /**
   * A hand edit of draft rows is a review step (§7.3): it takes the next review slot, so a decision planned on the
   * old drafts cannot apply, and keeps the operation list in step with the rows.
   */
  private async draftEditStmts(
    proposalId: string | null,
    ts: string,
    edit: {
      addedNode?: ExplorationNode;
      addedEdge?: ExplorationEdge;
      removedNodeIds?: string[];
      removedEdgeIds?: string[];
      repointedEdges?: ExplorationEdge[];
    } = {},
  ): Promise<SqlStatement[]> {
    if (proposalId === null || !(await this.hasRevisionSchema())) return [];
    const proposal = await this.requireProposal(proposalId);
    if (proposal.status !== "open") return [];
    const { operations } = await this.ensureProposalOperations(proposal);
    const slot = (await this.lastReviewSeq(proposalId)) + 1;
    const statements: SqlStatement[] = [
      this.reviewLogStmt({ id: this.newId(), proposalId, seq: slot, action: "edit", key: null, requestHash: "hand-edit", result: {}, revisionId: null, ts }),
    ];

    const removedNodes = new Set(edit.removedNodeIds);
    const removedEdges = new Set(edit.removedEdgeIds);
    const nodeOpIds = new Map<string, string>();
    for (const { id, op, status } of operations) {
      if (op.kind === "add_node" && status !== "rejected" && !removedNodes.has(op.nodeId)) nodeOpIds.set(op.nodeId, id);
      const gone = ("nodeId" in op && removedNodes.has(op.nodeId)) || (op.kind === "add_edge" && removedEdges.has(op.edgeId));
      if (!gone || (status !== "pending" && status !== "conflict")) continue;
      statements.push({
        sql: `UPDATE proposal_operations SET status = 'rejected', decision = ? WHERE id = ?`,
        params: [JSON.stringify({ at: ts, reason: "removed by hand" }), id],
      });
    }

    let ord = operations.reduce((max, op) => Math.max(max, op.ord), -1);
    const add = (id: string, op: PatchOp, dependsOn: string[], content: DraftContent) => {
      const row: PatchOperation = { id, proposalId, ord: ++ord, op, dependsOn, status: "pending", decision: null, committedRevisionId: null, committedRevisionSeq: null, createdAt: ts };
      statements.push(this.insertProposalOpStmt(row, "{}", content, "hand"));
    };
    if (edit.addedNode) {
      const id = this.newId();
      nodeOpIds.set(edit.addedNode.id, id);
      add(id, { kind: "add_node", nodeId: edit.addedNode.id }, [], { node: edit.addedNode });
    }
    const dependenciesOf = (edge: ExplorationEdge) => [edge.sourceId, edge.targetId].flatMap((nodeId) => nodeOpIds.get(nodeId) ?? []);
    if (edit.addedEdge) {
      add(this.newId(), { kind: "add_edge", edgeId: edit.addedEdge.id }, dependenciesOf(edit.addedEdge), { edge: edit.addedEdge });
    }
    for (const edge of edit.repointedEdges ?? []) {
      const own = operations.find((o) => o.op.kind === "add_edge" && o.op.edgeId === edge.id);
      if (own) statements.push({ sql: `UPDATE proposal_operations SET depends_on = ? WHERE id = ?`, params: [JSON.stringify(dependenciesOf(edge)), own.id] });
    }
    return statements;
  }

  async getGraph(): Promise<Graph> {
    const [nodeRows, edgeRows] = await Promise.all([
      this.db.all<NodeRow>(`${NODE_SELECT} WHERE n.workspace_id = ? AND n.proposal_id IS NULL ORDER BY n.created_at`, [this.ws]),
      this.db.all<EdgeRow>(`SELECT * FROM edges WHERE workspace_id = ? AND proposal_id IS NULL ORDER BY created_at`, [this.ws]),
    ]);
    return { nodes: nodeRows.map(toNode), edges: edgeRows.map(toEdge) };
  }

  async getNode(id: string): Promise<ExplorationNode | null> {
    const row = await this.db.first<NodeRow>(`${NODE_SELECT} WHERE n.workspace_id = ? AND n.id = ?`, [this.ws, id]);
    return row ? toNode(row) : null;
  }

  async createNode(input: NewNode): Promise<{ node: ExplorationNode; edge: ExplorationEdge | null }> {
    const title = input.title.trim();
    if (!title) throw new ValidationError("title is required");

    await this.hasLayoutSchema();
    return this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      const parent = input.parent ? await this.requireNode(input.parent.nodeId) : null;
      const proposalId = parent?.proposalId ?? null;
      const useRevisions = proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;

      const ts = this.timestamp();
      const session = await this.getActiveSession();
      // A new node is unplaced unless the caller gives an explicit canvas position; the map settles it (#8 §4.2).
      const spatial = this.creationSpatial(input.x, input.y, input.pinned);
      const { x, y } = spatial;
      const node: ExplorationNode = {
        id: this.newId(),
        proposalId,
        type: input.type,
        title,
        body: input.body ?? "",
        status: "open",
        stopNote: null,
        confidence: null,
        domain: input.domain?.trim() || parent?.domain || "",
        sourceRefs: [],
        claimAttribution: {
          ...(input.claimAttribution
            ? sanitizeClaimAttribution(input.claimAttribution, "human")
            : { origin: "personal" as const, speaker: null, evidence: null }),
          basis: "human",
        },
        x,
        y,
        pinned: spatial.pinned,
        createdAt: ts,
        updatedAt: ts,
        frontier: null,
        ...this.humanAttribution(proposalId, session, ts),
      };

      const revId = useRevisions ? this.newId() : null;
      const statements: SqlStatement[] = [];
      const changes: GraphRevisionChange[] = [];
      let edge: ExplorationEdge | null = null;
      if (parent && input.parent) {
        edge = {
          id: this.newId(),
          proposalId,
          sourceId: parent.id,
          targetId: node.id,
          type: input.parent.edgeType,
          createdAt: ts,
          ...this.humanAttribution(proposalId, session, ts),
        };
      }

      if (useRevisions && head && revId) {
        const nextSeq = head.seq + 1;
        changes.push({
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: 0,
          opId: null,
          entityType: "node",
          entityId: node.id,
          changeKind: "created",
          before: null,
          after: node,
        });
        if (edge) {
          changes.push({
            id: this.newId(),
            revisionId: revId,
            revisionSeq: nextSeq,
            ord: 1,
            opId: null,
            entityType: "edge",
            entityId: edge.id,
            changeKind: "created",
            before: null,
            after: edge,
          });
        }
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: parent ? { nodes: [parent], edges: [] } : { nodes: [], edges: [] },
          changes,
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }

      statements.push(...this.insertNode(node, "human", session, null, ts, revId));
      if (parent && edge) {
        statements.push(...this.insertEdge(edge, "human", session, ts, revId), ...this.touchFrontier(parent, ts));
      }
      for (const ch of changes) statements.push(this.insertRevisionChangeStmt(ch));
      statements.push(...(await this.draftEditStmts(proposalId, ts, { addedNode: node, addedEdge: edge ?? undefined })));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if ((useRevisions || proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return { node, edge };
    });
  }

  async updateNode(id: string, input: NodePatch): Promise<ExplorationNode> {
    const { claimAttribution: correction, attributionReason, expectedAttribution, expectedUpdatedAt, ...patch } = input;
    if (correction?.origin !== undefined && normalizeClaimOrigin(correction.origin) !== correction.origin) {
      throw new ValidationError(`invalid claimAttribution.origin ${String(correction.origin)}`);
    }
    if (attributionReason !== undefined && attributionReason.length > MAX_REASON) {
      throw new ValidationError(`attributionReason must be at most ${MAX_REASON} characters`);
    }
    if (patch.title !== undefined && !patch.title.trim()) throw new ValidationError("title cannot be empty");
    if (patch.confidence != null && (patch.confidence < 0 || patch.confidence > 1)) {
      throw new ValidationError("confidence must be between 0 and 1");
    }
    // Spatial fields take the same guards as the dedicated layout route (§8.1); they never write a knowledge revision.
    const { x, y, pinned: pin, ...knowledgePatch } = patch;
    const change = this.legacySpatialChange(x, y, pin);
    if (change) await this.requireLayoutSchema();
    // A purely spatial request is not a knowledge commit, so it must not even create the #6 baseline.
    const spatialOnly = change !== null && Object.values(knowledgePatch).every((v) => v === undefined);

    return this.withManualRetry(async () => {
      const pinned = spatialOnly ? null : await this.pinHead();
      const before = await this.requireNode(id);
      this.assertNodeVersion(before, expectedUpdatedAt);
      const ts = this.timestamp();
      const after: ExplorationNode = { ...before, ...knowledgePatch, title: knowledgePatch.title?.trim() ?? before.title, updatedAt: ts };
      const textChanged = after.title !== before.title || after.body !== before.body;
      if (textChanged && before.authorship === "ai") after.authorship = "mixed";
      if (correction) {
        const next = this.correctedAttribution(before, correction, attributionReason, expectedAttribution);
        if (next) after.claimAttribution = next;
      }
      if (after.frontier) after.frontier = { ...after.frontier, lastExploredAt: ts };

      const knowledgeChanged = !nodeKnowledgeEqual(before, after);
      // The server-read state is the legacy caller's compare-and-swap expectation.
      const current = spatialOf(before);
      const nextSpatial = change ? planNodeLayout(current, change, current) : null;
      if (change && !knowledgeChanged) {
        if (nextSpatial) await this.commitNodeLayout(id, current, nextSpatial, ts);
        return this.requireNode(id);
      }
      if (nextSpatial) Object.assign(after, nextSpatial);
      const moved = nextSpatial ? LAYOUT_FIELDS.filter((key) => nextSpatial[key] !== current[key]) : [];

      const useRevisions = before.proposalId === null && knowledgeChanged && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;
      const revId = useRevisions ? this.newId() : null;
      const session = await this.getActiveSession();

      const statements: SqlStatement[] = [];
      let revisionChange: GraphRevisionChange | null = null;
      const batchId = this.newId();
      const layoutOn = nextSpatial !== null;
      if (nextSpatial && layoutOn) {
        statements.push(...ensurePlacementRows(this.ws, [id], ts), nodeGuard(this.ws, batchId, id, current));
      }

      if (useRevisions && head && revId) {
        const nextSeq = head.seq + 1;
        revisionChange = {
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: 0,
          opId: null,
          entityType: "node",
          entityId: id,
          changeKind: "updated",
          before,
          after,
        };
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: { nodes: [before], edges: [] },
          changes: [revisionChange],
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }

      // Knowledge columns only, and only under the head CAS: layout writes skip it, so rewriting a whole pre-read row
      // would undo whatever landed in between. Coordinates and pins are written by the layout statements instead.
      const written = NODE_PATCH_COLUMNS.filter(([key]) => knowledgePatch[key] !== undefined && knowledgeChanged);
      const assignments: Array<[string, SqlValue]> = written.map(([key, column]) => [
        column,
        key === "sourceRefs" ? JSON.stringify(after.sourceRefs) : (after[key] as SqlValue),
      ]);
      if (after.authorship !== before.authorship) assignments.push(["authorship", after.authorship]);
      if (knowledgeChanged && after.claimAttribution !== before.claimAttribution) {
        assignments.push(
          ["claim_origin", after.claimAttribution.origin],
          ["claim_speaker", after.claimAttribution.speaker],
          ["claim_evidence", after.claimAttribution.evidence],
          ["claim_basis", claimBasisOf(after.claimAttribution)],
        );
      }
      assignments.push(["updated_at", ts]);
      // Ahead of the updates, so the change row reads the layout as it stands inside this batch.
      if (revisionChange) statements.push(this.insertRevisionChangeStmt(revisionChange, moved));
      if (nextSpatial) statements.push(...writeNodeSpatial(this.ws, id, nextSpatial, ts));
      statements.push(
        {
          sql: `UPDATE nodes SET ${assignments.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ? AND workspace_id = ?`,
          params: [...assignments.map(([, value]) => value), id, this.ws],
        },
        ...this.touchFrontier(before, ts),
        this.event(session, "human", "updated", "node", id, before, after, ts, revId),
      );
      if (JSON.stringify(contentOf(before)) !== JSON.stringify(contentOf(after))) {
        const previous = await this.latestRevisionId(id);
        statements.push(this.revision(after, "human", { generationType: "human" }, session, previous, ts));
      }
      if (knowledgeChanged) statements.push(...(await this.draftEditStmts(before.proposalId, ts)));
      if (nextSpatial && layoutOn) statements.push(releaseGuard(batchId));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (isLayoutGuardError(err)) throw await this.staleNode(id);
        if ((useRevisions || before.proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return this.requireNode(id);
    });
  }

  /**
   * The attribution a human correction produces, or null when it changes nothing (no write, no revision).
   * Throws `STALE_ATTRIBUTION` when the caller corrected a value that is no longer current.
   */
  private correctedAttribution(
    before: ExplorationNode,
    correction: NonNullable<NodePatch["claimAttribution"]>,
    reason: string | undefined,
    expected: NodePatch["expectedAttribution"],
  ): ClaimAttribution | null {
    const current = before.claimAttribution;
    if (expected && (expected.origin !== current.origin || (expected.speaker ?? null) !== current.speaker)) {
      throw new ConflictError("the attribution changed since you opened it", "STALE_ATTRIBUTION", { current });
    }
    const origin = correction.origin ?? current.origin;
    const violation = attributionViolation(before.provenance.generationType, { origin });
    if (violation) throw new UnprocessableError(violation, "ATTRIBUTION_NOT_ALLOWED", { nodeId: before.id });
    const note = reason?.trim();
    const explicit = typeof correction.evidence === "string" && correction.evidence.trim();
    const clean = sanitizeClaimAttribution(
      { origin, speaker: correction.speaker, evidence: explicit || `Corrected by you${note ? `: ${note}` : ""}` },
      "human",
    );
    if (clean.origin === current.origin && clean.speaker === current.speaker) return null;
    return { ...clean, basis: "human" };
  }

  /** The spatial part of a legacy node patch: both coordinates or neither, never null. */
  private legacySpatialChange(x: number | null | undefined, y: number | null | undefined, pinned: boolean | undefined): SpatialChange | null {
    if (x === undefined && y === undefined && pinned === undefined) return null;
    if ((x === undefined) !== (y === undefined)) throw new ValidationError("x and y must be provided together");
    if (x !== undefined && (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y))) {
      throw new ValidationError("x and y must be finite numbers");
    }
    return { ...(x !== undefined ? { x, y: y as number } : {}), ...(pinned !== undefined ? { pinned } : {}) };
  }

  /** The conflict for a node whose layout moved or whose row went away between read and commit. */
  private async staleNode(id: string): Promise<ConflictError> {
    const row = await this.db.first<{ x: number | null; y: number | null; pinned: number }>(
      `SELECT x, y, pinned FROM nodes WHERE workspace_id = ? AND id = ?`,
      [this.ws, id],
    );
    return staleLayout(row ? normalizeSpatial({ x: row.x, y: row.y, pinned: row.pinned === 1 }) : null);
  }

  /** One guarded spatial write for a single node: placement row, `nodes` mirror and layout version in one batch. */
  private async commitNodeLayout(id: string, expect: SpatialState, next: SpatialState, ts: string): Promise<number> {
    const batchId = this.newId();
    try {
      await this.db.batch([
        ...ensurePlacementRows(this.ws, [id], ts),
        nodeGuard(this.ws, batchId, id, expect),
        ...writeNodeSpatial(this.ws, id, next, ts),
        releaseGuard(batchId),
      ]);
    } catch (err) {
      if (isLayoutGuardError(err)) throw await this.staleNode(id);
      throw err;
    }
    return this.layoutVersion();
  }

  private async layoutVersion(): Promise<number> {
    const row = await this.db.first<{ version: number }>(`SELECT version FROM map_layout_versions WHERE workspace_id = ? AND view_id = ?`, [this.ws, HYBRID_MAP]);
    return row?.version ?? 0;
  }

  /** A caller that confirmed an older version of a node (a stale form or dialog) must not overwrite what changed since. */
  private assertNodeVersion(node: ExplorationNode, expectedUpdatedAt: string | undefined): void {
    if (expectedUpdatedAt !== undefined && node.updatedAt !== expectedUpdatedAt) {
      throw new ConflictError("the node changed since you opened it; reload it and try again", "STALE_ENTITY", { id: node.id, expectedUpdatedAt, currentUpdatedAt: node.updatedAt });
    }
  }

  /**
   * Attaches a source excerpt to an accepted node as one #6 `manual` revision (§8.4). The change is computed by the same
   * `applyPatch` an accepted `attach_source` op goes through, so validation and the revision rows are identical; it
   * never touches a pending draft. The excerpt keeps the node's own perspective.
   */
  async attachEvidence(nodeId: string, input: AttachEvidenceInput): Promise<AttachEvidenceResult> {
    const quote = input.quote.trim();
    if (!quote) throw new ValidationError("quote cannot be empty");
    if (!Number.isInteger(input.lineStart) || !Number.isInteger(input.lineEnd) || input.lineStart < 1 || input.lineEnd < input.lineStart) {
      throw new ValidationError("lines must be whole numbers with 1 <= lineStart <= lineEnd");
    }
    const source = await this.getSource(input.sourceId);
    const lines = source.content.split(/\r?\n/);
    if (input.lineEnd > lines.length) throw new ValidationError(`source ${source.name} has ${lines.length} lines`);
    const squash = (text: string) => text.replace(/\s+/g, " ").trim();
    if (!squash(lines.slice(input.lineStart - 1, input.lineEnd).join("\n")).includes(squash(quote))) {
      throw new ValidationError("the quote does not appear in those lines of the source");
    }

    return this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      if (!pinned) throw new Error("no such table: graph_revisions (apply the revision migrations before attaching evidence)");
      const before = await this.requireNode(nodeId);
      if (before.proposalId !== null) throw new ValidationError("evidence can only be attached to an accepted node; review the draft first");
      this.assertNodeVersion(before, input.expectedUpdatedAt);
      const anchors = await this.loadAcceptedAnchors();
      const squashed = squash(quote);
      const existing = anchors.find(
        (a) => a.nodeId === nodeId && a.sourceId === input.sourceId && a.anchor && a.anchor.lineStart === input.lineStart && a.anchor.lineEnd === input.lineEnd && squash(a.anchor.quote) === squashed,
      );
      if (existing) return { node: before, anchor: existing, revisionSeq: null };

      const ts = this.timestamp();
      const revId = this.newId();
      const nextSeq = pinned.seq + 1;
      const anchorId = this.newId();
      const operation: PatchOperation = {
        id: `manual-${anchorId}`,
        proposalId: "manual",
        ord: 0,
        op: {
          kind: "attach_source",
          anchorId,
          nodeId,
          sourceId: input.sourceId,
          anchor: { lineStart: input.lineStart, lineEnd: input.lineEnd, quote },
          claimAttribution: before.claimAttribution,
        },
        dependsOn: [],
        status: "pending",
        decision: null,
        committedRevisionId: null,
        committedRevisionSeq: null,
        createdAt: ts,
      };
      const graph = await this.getGraph();
      const applied = applyPatch(graph, [operation], new Map(), new Map(), { ts, revisionId: revId, revisionSeq: nextSeq, newId: () => this.newId(), anchors });
      if (applied.violations.length > 0) throw new UnprocessableError(applied.violations[0]!.message, applied.violations[0]!.code, { errors: applied.violations });
      const anchor = applied.anchorsAdded[0];
      if (!anchor) throw new UnprocessableError("the evidence could not be attached", "ATTACH_REFUSED");
      const changes = applied.changes.map((c) => ({ ...c, opId: null }));
      const summary = computeGraphDiff({
        from: toRevisionRef(pinned),
        to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
        label: `Rev ${nextSeq}`,
        stateAtFrom: graph,
        anchorsAtFrom: anchors,
        changes,
      }).summary;
      const session = await this.getActiveSession();
      const statements: SqlStatement[] = [
        this.insertGraphRevisionStmt({ id: revId, head: pinned, kind: "manual", session, summary, ts }),
        ...changes.map((c) => this.insertRevisionChangeStmt(c)),
      ];
      for (const node of applied.updatedNodes.values()) {
        statements.push({ sql: `UPDATE nodes SET source_refs = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`, params: [JSON.stringify(node.sourceRefs), ts, node.id, this.ws] });
      }
      statements.push(this.insertAnchorStmt(anchor));
      for (const ev of applied.events) statements.push(this.event(session, ev.actorType, ev.eventType, ev.entityType, ev.entityId, ev.before, ev.after, ts, revId));
      try {
        await this.db.batch(statements);
      } catch (err) {
        if (isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return { node: await this.requireNode(nodeId), anchor, revisionSeq: nextSeq };
    });
  }

  /** The confirmation showed these relations; if the accepted set around the node differs now, nothing is written. */
  private assertRelations(node: ExplorationNode, edges: ExplorationEdge[], expected: string | undefined): void {
    if (expected === undefined) return;
    const current = relationsDigest(edges.filter((e) => e.proposalId === null && (e.sourceId === node.id || e.targetId === node.id)));
    if (current !== expected) {
      throw new ConflictError("the relationships of this node changed since you opened it; reload it and try again", "STALE_ENTITY", { id: node.id, expectedRelations: expected, currentRelations: current });
    }
  }

  async deleteNode(id: string, expect: { updatedAt?: string; relations?: string } = {}): Promise<void> {
    await this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      const before = await this.requireNode(id);
      this.assertNodeVersion(before, expect.updatedAt);
      const edges = await this.edgesTouching([id]);
      this.assertRelations(before, edges, expect.relations);
      const acceptedEdges = edges.filter((e) => e.proposalId === null);
      const anchorRows = await this.db.all<NodeSourceAnchorRow>(
        `SELECT * FROM node_source_anchors WHERE workspace_id = ? AND node_id = ? AND proposal_id IS NULL`,
        [this.ws, id],
      );
      const useRevisions = before.proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;
      const revId = useRevisions ? this.newId() : null;
      const ts = this.timestamp();
      const session = await this.getActiveSession();

      const statements: SqlStatement[] = [];
      const changes: GraphRevisionChange[] = [];

      if (useRevisions && head && revId) {
        const nextSeq = head.seq + 1;
        let ord = 0;
        for (const e of acceptedEdges) {
          changes.push({
            id: this.newId(),
            revisionId: revId,
            revisionSeq: nextSeq,
            ord: ord++,
            opId: null,
            entityType: "edge",
            entityId: e.id,
            changeKind: "deleted",
            before: e,
            after: null,
          });
        }
        if (before.frontier) {
          changes.push({
            id: this.newId(),
            revisionId: revId,
            revisionSeq: nextSeq,
            ord: ord++,
            opId: null,
            entityType: "frontier",
            entityId: id,
            changeKind: "deleted",
            before: before.frontier,
            after: null,
          });
        }
        for (const row of anchorRows) {
          const anchor = toNodeSourceAnchor(row);
          changes.push({
            id: this.newId(),
            revisionId: revId,
            revisionSeq: nextSeq,
            ord: ord++,
            opId: null,
            entityType: "anchor",
            entityId: anchor.id,
            changeKind: "deleted",
            before: anchor,
            after: null,
          });
        }
        changes.push({
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: ord++,
          opId: null,
          entityType: "node",
          entityId: id,
          changeKind: "deleted",
          before,
          after: null,
        });
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: { nodes: [before], edges: acceptedEdges },
          anchorsAtFrom: anchorsBefore(changes),
          changes,
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }

      statements.push(
        ...changes.map((ch) => this.insertRevisionChangeStmt(ch)),
        ...edges.map((e) => this.event(session, "human", "deleted", "edge", e.id, e, null, ts, revId)),
        { sql: `DELETE FROM edges WHERE workspace_id = ? AND (source_node_id = ? OR target_node_id = ?)`, params: [this.ws, id, id] },
        { sql: `DELETE FROM frontiers WHERE node_id = ?`, params: [id] },
        { sql: `DELETE FROM node_source_anchors WHERE workspace_id = ? AND node_id = ?`, params: [this.ws, id] },
        { sql: `DELETE FROM nodes WHERE id = ? AND workspace_id = ?`, params: [id, this.ws] },
        this.event(session, "human", "deleted", "node", id, before, null, ts, revId),
        ...(await this.draftEditStmts(before.proposalId, ts, { removedNodeIds: [id], removedEdgeIds: edges.map((e) => e.id) })),
      );

      try {
        await this.db.batch(statements);
      } catch (err) {
        if ((useRevisions || before.proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
    });
  }

  async mergeNodes(fromId: string, intoId: string, options: { confirm?: MergeConflictConfirmation; updatedAt?: string; relations?: string; intoUpdatedAt?: string; intoRelations?: string } = {}): Promise<ExplorationNode> {
    const expect = options;
    if (fromId === intoId) throw new ValidationError("cannot merge a node into itself");

    return this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      const [from, into] = await Promise.all([this.requireNode(fromId), this.requireNode(intoId)]);
      this.assertNodeVersion(from, expect.updatedAt);
      this.assertNodeVersion(into, expect.intoUpdatedAt);
      if (into.proposalId !== null && into.proposalId !== from.proposalId) {
        throw new ValidationError("a draft node can only absorb drafts from the same proposal");
      }
      // What can never be allowed is refused before asking anyone to confirm it.
      const mergedViolation = attributionViolation(into.provenance.generationType, mergeClaimAttribution(into, from));
      if (mergedViolation) throw new UnprocessableError(mergedViolation, "ATTRIBUTION_NOT_ALLOWED", { nodeId: intoId });
      // Blending different perspectives is never silent: the caller must confirm the pair as it reads now.
      const pair = { fromId, intoId, from: perspectiveOf(from.claimAttribution), into: perspectiveOf(into.claimAttribution) };
      if (attributionConflict(pair.from, pair.into) && !confirmationMatches(options.confirm, pair)) {
        throw new ConflictError("merging across perspectives needs your confirmation", "ATTRIBUTION_CONFLICT", {
          pairs: [{ ...pair, reason: options.confirm ? "stale" : "unconfirmed" }],
        });
      }
      const useRevisions = into.proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;
      const revId = useRevisions ? this.newId() : null;
      const ts = this.timestamp();
      const session = await this.getActiveSession();

      const edges = await this.edgesTouching([fromId, intoId]);
      this.assertRelations(from, edges, expect.relations);
      this.assertRelations(into, edges, expect.intoRelations);
      const kept = new Set(edges.filter((e) => e.sourceId !== fromId && e.targetId !== fromId).map(edgeKey));

      const entityStmts: SqlStatement[] = [];
      const droppedEdgeIds: string[] = [];
      const repointedEdges: ExplorationEdge[] = [];
      const changes: GraphRevisionChange[] = [];
      let ord = 0;
      const nextSeq = head ? head.seq + 1 : 0;

      for (const e of edges.filter((e) => e.sourceId === fromId || e.targetId === fromId)) {
        const moved = { ...e, sourceId: e.sourceId === fromId ? intoId : e.sourceId, targetId: e.targetId === fromId ? intoId : e.targetId };
        if (moved.sourceId === moved.targetId || kept.has(edgeKey(moved))) {
          droppedEdgeIds.push(e.id);
          entityStmts.push({ sql: `DELETE FROM edges WHERE id = ?`, params: [e.id] });
          entityStmts.push(this.event(session, "human", "deleted", "edge", e.id, e, null, ts, revId));
          if (useRevisions && revId && e.proposalId === null) {
            changes.push({
              id: this.newId(),
              revisionId: revId,
              revisionSeq: nextSeq,
              ord: ord++,
              opId: null,
              entityType: "edge",
              entityId: e.id,
              changeKind: "deleted",
              cause: { mergedFrom: fromId, mergedInto: intoId },
              before: e,
              after: null,
            });
          }
        } else {
          kept.add(edgeKey(moved));
          repointedEdges.push(moved);
          entityStmts.push({ sql: `UPDATE edges SET source_node_id = ?, target_node_id = ? WHERE id = ?`, params: [moved.sourceId, moved.targetId, e.id] });
          entityStmts.push(this.event(session, "human", "updated", "edge", e.id, e, moved, ts, revId));
          if (useRevisions && revId && e.proposalId === null) {
            changes.push({
              id: this.newId(),
              revisionId: revId,
              revisionSeq: nextSeq,
              ord: ord++,
              opId: null,
              entityType: "edge",
              entityId: e.id,
              changeKind: "updated",
              cause: { mergedFrom: fromId, mergedInto: intoId },
              before: e,
              after: moved,
            });
          }
        }
      }

      const fromAnchors = await this.db.all<NodeSourceAnchorRow>(
        `SELECT * FROM node_source_anchors WHERE workspace_id = ? AND node_id = ? AND proposal_id IS NULL`,
        [this.ws, fromId],
      );
      for (const row of fromAnchors) {
        const anchor = toNodeSourceAnchor(row);
        const movedAnchor = { ...anchor, nodeId: intoId };
        entityStmts.push({
          sql: `UPDATE node_source_anchors SET node_id = ? WHERE id = ? AND workspace_id = ?`,
          params: [intoId, anchor.id, this.ws],
        });
        if (useRevisions && revId && from.proposalId === null) {
          changes.push({
            id: this.newId(),
            revisionId: revId,
            revisionSeq: nextSeq,
            ord: ord++,
            opId: null,
            entityType: "anchor",
            entityId: anchor.id,
            changeKind: "updated",
            cause: { mergedFrom: fromId, mergedInto: intoId },
            before: anchor,
            after: movedAnchor,
          });
        }
      }
      const primaryAnchor = from.provenance.anchor;
      if (primaryAnchor && from.proposalId === null && useRevisions && revId) {
        const anchorId = mergedAnchorId(fromId);
        const materialized: NodeSourceAnchor = {
          id: anchorId,
          nodeId: intoId,
          sourceId: from.provenance.sourceId ?? "",
          anchor: primaryAnchor,
          claimAttribution: from.claimAttribution,
          revisionId: revId,
          createdAt: ts,
        };
        entityStmts.push(this.insertAnchorStmt(materialized));
        changes.push({
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: ord++,
          opId: null,
          entityType: "anchor",
          entityId: anchorId,
          changeKind: "created",
          cause: { mergedFrom: fromId, mergedInto: intoId },
          before: null,
          after: materialized,
        });
      }

      if (from.frontier && !into.frontier) {
        entityStmts.push({ sql: `UPDATE frontiers SET node_id = ? WHERE node_id = ?`, params: [intoId, fromId] });
        if (useRevisions && revId) {
          changes.push({
            id: this.newId(),
            revisionId: revId,
            revisionSeq: nextSeq,
            ord: ord++,
            opId: null,
            entityType: "frontier",
            entityId: intoId,
            changeKind: "created",
            before: null,
            after: from.frontier,
          });
          if (from.proposalId === null) {
            changes.push({
              id: this.newId(),
              revisionId: revId,
              revisionSeq: nextSeq,
              ord: ord++,
              opId: null,
              entityType: "frontier",
              entityId: fromId,
              changeKind: "deleted",
              before: from.frontier,
              after: null,
            });
          }
        }
      } else {
        entityStmts.push({ sql: `DELETE FROM frontiers WHERE node_id = ?`, params: [fromId] });
        if (useRevisions && revId && from.frontier && from.proposalId === null) {
          changes.push({
            id: this.newId(),
            revisionId: revId,
            revisionSeq: nextSeq,
            ord: ord++,
            opId: null,
            entityType: "frontier",
            entityId: fromId,
            changeKind: "deleted",
            before: from.frontier,
            after: null,
          });
        }
      }

      const sourceRefs = [
        ...new Set([
          ...into.sourceRefs,
          ...from.sourceRefs,
          ...(into.provenance.sourceId ? [into.provenance.sourceId] : []),
          ...(from.provenance.sourceId ? [from.provenance.sourceId] : []),
        ]),
      ];
      const mergedCount = (into.provenance.mergedCount ?? 0) + 1 + (from.provenance.mergedCount ?? 0);
      const provenance: Provenance = { ...into.provenance, mergedCount };
      const claimAttribution = mergeClaimAttribution(into, from);
      const mergeViolation = attributionViolation(into.provenance.generationType, claimAttribution);
      if (mergeViolation) throw new UnprocessableError(mergeViolation, "ATTRIBUTION_NOT_ALLOWED", { nodeId: intoId });
      const merged: ExplorationNode = {
        ...into,
        sourceRefs,
        claimAttribution,
        provenance,
        frontier: into.frontier ?? from.frontier,
        updatedAt: ts,
      };

      if (useRevisions && revId) {
        if (from.proposalId === null) {
          changes.push({
            id: this.newId(),
            revisionId: revId,
            revisionSeq: nextSeq,
            ord: ord++,
            opId: null,
            entityType: "node",
            entityId: fromId,
            changeKind: "merged",
            before: from,
            after: { mergedInto: intoId },
          });
        }
        changes.push({
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: ord++,
          opId: null,
          entityType: "node",
          entityId: intoId,
          changeKind: "updated",
          before: into,
          after: merged,
        });
      }

      entityStmts.push(
        {
          sql: `UPDATE nodes SET source_refs = ?, claim_origin = ?, claim_speaker = ?, claim_evidence = ?, claim_basis = ?, provenance = ?, updated_at = ?
                WHERE id = ? AND workspace_id = ?`,
          params: [
            JSON.stringify(sourceRefs),
            claimAttribution.origin,
            claimAttribution.speaker,
            claimAttribution.evidence,
            claimBasisOf(claimAttribution),
            JSON.stringify(provenance),
            ts,
            intoId,
            this.ws,
          ],
        },
        // Another proposal's pending evidence for the absorbed node now shows up as a conflict there.
        { sql: `DELETE FROM node_source_anchors WHERE workspace_id = ? AND node_id = ? AND proposal_id IS NOT NULL`, params: [this.ws, fromId] },
        { sql: `DELETE FROM nodes WHERE id = ? AND workspace_id = ?`, params: [fromId, this.ws] },
        this.event(session, "human", "merged", "node", fromId, from, { mergedInto: intoId }, ts, revId),
        this.event(session, "human", "updated", "node", intoId, into, merged, ts, revId),
      );

      const statements: SqlStatement[] = [];
      if (useRevisions && head && revId) {
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: { nodes: [from, into].filter((n) => n.proposalId === null), edges: edges.filter((e) => e.proposalId === null) },
          anchorsAtFrom: anchorsBefore(changes),
          changes,
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }
      statements.push(...changes.map((ch) => this.insertRevisionChangeStmt(ch)), ...entityStmts);
      statements.push(...(await this.draftEditStmts(from.proposalId, ts, { removedNodeIds: [fromId], removedEdgeIds: droppedEdgeIds, repointedEdges })));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if ((useRevisions || from.proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return merged;
    });
  }

  async listRevisions(nodeId: string): Promise<NodeRevision[]> {
    const rows = await this.db.all<RevisionRow>(
      `SELECT * FROM node_revisions WHERE workspace_id = ? AND node_id = ? ORDER BY created_at, rowid`,
      [this.ws, nodeId],
    );
    return rows.map(toRevision);
  }

  async createEdge(input: NewEdge): Promise<ExplorationEdge> {
    if (input.sourceId === input.targetId) throw new ValidationError("an edge cannot connect a node to itself");

    return this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      const [source, target] = await Promise.all([this.requireNode(input.sourceId), this.requireNode(input.targetId)]);
      const duplicate = await this.db.first<EdgeRow>(
        `SELECT * FROM edges WHERE workspace_id = ? AND source_node_id = ? AND target_node_id = ? AND type = ? AND proposal_id IS ?`,
        [this.ws, input.sourceId, input.targetId, input.type, source.proposalId ?? target.proposalId],
      );
      if (duplicate) return toEdge(duplicate);

      const proposalId = source.proposalId ?? target.proposalId;
      const useRevisions = proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;
      const revId = useRevisions ? this.newId() : null;
      const ts = this.timestamp();
      const session = await this.getActiveSession();
      const edge: ExplorationEdge = { id: this.newId(), proposalId, ...input, createdAt: ts, ...this.humanAttribution(proposalId, session, ts) };

      const statements: SqlStatement[] = [];
      let change: GraphRevisionChange | null = null;
      if (useRevisions && head && revId) {
        const nextSeq = head.seq + 1;
        change = {
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: 0,
          opId: null,
          entityType: "edge",
          entityId: edge.id,
          changeKind: "created",
          before: null,
          after: edge,
        };
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: { nodes: [source, target], edges: [] },
          changes: [change],
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }

      statements.push(...this.insertEdge(edge, "human", session, ts, revId), ...this.touchFrontier(source, ts));
      if (change) statements.push(this.insertRevisionChangeStmt(change));
      statements.push(...(await this.draftEditStmts(proposalId, ts, { addedEdge: edge })));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if ((useRevisions || proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return edge;
    });
  }

  async updateEdge(id: string, type: EdgeType, expect: { type?: EdgeType } = {}): Promise<ExplorationEdge> {
    return this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      const before = await this.requireEdge(id);
      if (expect.type !== undefined && before.type !== expect.type) {
        throw new ConflictError("the relationship changed since you opened it; reload it and try again", "STALE_ENTITY", { id, expectedType: expect.type, currentType: before.type });
      }
      const after = { ...before, type };
      const changed = before.type !== type;
      const useRevisions = before.proposalId === null && changed && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;
      const revId = useRevisions ? this.newId() : null;
      const ts = this.timestamp();
      const session = await this.getActiveSession();

      const statements: SqlStatement[] = [];
      let change: GraphRevisionChange | null = null;
      if (useRevisions && head && revId) {
        const nextSeq = head.seq + 1;
        change = {
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: 0,
          opId: null,
          entityType: "edge",
          entityId: id,
          changeKind: "updated",
          before,
          after,
        };
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: { nodes: [], edges: [before] },
          changes: [change],
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }

      statements.push(
        { sql: `UPDATE edges SET type = ? WHERE id = ? AND workspace_id = ?`, params: [type, id, this.ws] },
        this.event(session, "human", "updated", "edge", id, before, after, ts, revId),
      );
      if (change) statements.push(this.insertRevisionChangeStmt(change));
      if (changed) statements.push(...(await this.draftEditStmts(before.proposalId, ts)));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if ((useRevisions || before.proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return after;
    });
  }

  async deleteEdge(id: string): Promise<void> {
    await this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      const before = await this.requireEdge(id);
      const useRevisions = before.proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;
      const revId = useRevisions ? this.newId() : null;
      const ts = this.timestamp();
      const session = await this.getActiveSession();

      const statements: SqlStatement[] = [];
      let change: GraphRevisionChange | null = null;
      if (useRevisions && head && revId) {
        const nextSeq = head.seq + 1;
        change = {
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: 0,
          opId: null,
          entityType: "edge",
          entityId: id,
          changeKind: "deleted",
          before,
          after: null,
        };
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: { nodes: [], edges: [before] },
          changes: [change],
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }

      statements.push(
        { sql: `DELETE FROM edges WHERE id = ? AND workspace_id = ?`, params: [id, this.ws] },
        this.event(session, "human", "deleted", "edge", id, before, null, ts, revId),
      );
      if (change) statements.push(this.insertRevisionChangeStmt(change));
      statements.push(...(await this.draftEditStmts(before.proposalId, ts, { removedEdgeIds: [id] })));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if ((useRevisions || before.proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
    });
  }

  async setFrontier(nodeId: string, input: FrontierInput): Promise<ExplorationNode> {
    return this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      const node = await this.requireNode(nodeId);
      const ts = this.timestamp();
      const before = node.frontier;
      const after: FrontierState = {
        potential: pick(input.potential, before?.potential),
        uncertainty: pick(input.uncertainty, before?.uncertainty),
        nextAction: pick(input.nextAction, before?.nextAction),
        blockedBy: pick(input.blockedBy, before?.blockedBy),
        reopenCondition: pick(input.reopenCondition, before?.reopenCondition),
        lastExploredAt: before && !input.touch ? before.lastExploredAt : ts,
        authorship: before?.authorship ?? "human",
        generationType: before?.generationType ?? "human",
        approvedByHuman: before?.approvedByHuman ?? node.proposalId === null,
      };

      const knowledgeChanged = !frontierKnowledgeEqual(before, after);
      const useRevisions = node.proposalId === null && knowledgeChanged && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;
      const revId = useRevisions ? this.newId() : null;
      const session = await this.getActiveSession();

      const statements: SqlStatement[] = [];
      let change: GraphRevisionChange | null = null;
      if (useRevisions && head && revId) {
        const nextSeq = head.seq + 1;
        change = {
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: 0,
          opId: null,
          entityType: "frontier",
          entityId: nodeId,
          changeKind: before ? "updated" : "created",
          before,
          after,
        };
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: { nodes: [node], edges: [] },
          changes: [change],
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }

      statements.push(
        {
          sql: `INSERT INTO frontiers (node_id, workspace_id, potential, uncertainty, next_action, blocked_by, reopen_condition,
                  authorship, generation_type, approved_by_human, last_explored_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (node_id) DO UPDATE SET potential = excluded.potential, uncertainty = excluded.uncertainty,
                  next_action = excluded.next_action, blocked_by = excluded.blocked_by,
                  reopen_condition = excluded.reopen_condition, last_explored_at = excluded.last_explored_at`,
          params: [
            nodeId,
            this.ws,
            after.potential,
            after.uncertainty,
            after.nextAction,
            after.blockedBy,
            after.reopenCondition,
            after.authorship,
            after.generationType,
            after.approvedByHuman ? 1 : 0,
            after.lastExploredAt,
            ts,
          ],
        },
        this.event(session, "human", before ? "updated" : "created", "frontier", nodeId, before, after, ts, revId),
      );
      if (change) statements.push(this.insertRevisionChangeStmt(change));
      statements.push(...(await this.draftEditStmts(node.proposalId, ts)));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if ((useRevisions || node.proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return { ...node, frontier: after };
    });
  }

  async clearFrontier(nodeId: string): Promise<ExplorationNode> {
    return this.withManualRetry(async () => {
      const pinned = await this.pinHead();
      const node = await this.requireNode(nodeId);
      if (!node.frontier) return node;
      const useRevisions = node.proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? pinned : null;
      const revId = useRevisions ? this.newId() : null;
      const ts = this.timestamp();
      const session = await this.getActiveSession();

      const statements: SqlStatement[] = [];
      let change: GraphRevisionChange | null = null;
      if (useRevisions && head && revId) {
        const nextSeq = head.seq + 1;
        change = {
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: 0,
          opId: null,
          entityType: "frontier",
          entityId: nodeId,
          changeKind: "deleted",
          before: node.frontier,
          after: null,
        };
        const summary = computeGraphDiff({
          from: toRevisionRef(head),
          to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
          label: `Rev ${nextSeq}`,
          stateAtFrom: { nodes: [node], edges: [] },
          changes: [change],
        }).summary;
        statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      }

      statements.push(
        { sql: `DELETE FROM frontiers WHERE node_id = ?`, params: [nodeId] },
        this.event(session, "human", "deleted", "frontier", nodeId, node.frontier, null, ts, revId),
      );
      if (change) statements.push(this.insertRevisionChangeStmt(change));
      statements.push(...(await this.draftEditStmts(node.proposalId, ts)));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if ((useRevisions || node.proposalId) && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return { ...node, frontier: null };
    });
  }

  /** Lazily backfills content_hash for legacy sources and finds any existing source matching contentHash. */
  private async resolveOrReuseSource(
    sourceInput: { kind: Source["kind"]; origin?: Source["origin"]; name: string; content: string },
    ts: string,
  ): Promise<{ sourceId: string; contentHash: string; insertStmt: SqlStatement | null; lineStmts: SqlStatement[]; sourceHashesById: Map<string, string> }> {
    const contentHash = await hashSourceContent(sourceInput.content);
    const allSources = await this.db.all<SourceRow>(`SELECT * FROM sources WHERE workspace_id = ?`, [this.ws]);
    const sourceHashesById = new Map<string, string>();
    const backfillStmts: SqlStatement[] = [];
    let matchedId: string | null = null;

    for (const s of allSources) {
      let h = s.content_hash;
      if (!h) {
        h = await hashSourceContent(s.content);
        backfillStmts.push({ sql: `UPDATE sources SET content_hash = ? WHERE id = ?`, params: [h, s.id] });
      }
      sourceHashesById.set(s.id, h);
      // Reuse needs the same bytes *and* the same origin and kind, so an origin is never inherited (#9 §3.3). The name is
      // not part of the key: #6's re-import contract reuses a source across file names.
      if (!matchedId && h === contentHash && s.origin === normalizeSourceOrigin(sourceInput.origin) && s.kind === sourceInput.kind) matchedId = s.id;
    }

    if (backfillStmts.length > 0) {
      await this.db.batch(backfillStmts);
    }

    if (matchedId) {
      return { sourceId: matchedId, contentHash, insertStmt: null, lineStmts: [], sourceHashesById };
    }

    const sourceId = this.newId();
    const sourceOrigin = normalizeSourceOrigin(sourceInput.origin);
    sourceHashesById.set(sourceId, contentHash);
    return {
      sourceId,
      contentHash,
      sourceHashesById,
      // A database that has not run migration 0005 yet still accepts imports; the index build backfills these rows.
      lineStmts: (await this.hasSearchIndexSchema()) ? indexSourceLines(this.ws, sourceId, sourceInput.content) : [],
      insertStmt: {
        sql: `INSERT INTO sources (id, workspace_id, kind, origin, name, content, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [sourceId, this.ws, sourceInput.kind, sourceOrigin, sourceInput.name, sourceInput.content, contentHash, ts],
      },
    };
  }

  private async loadExistingAnchorsByNodeId(): Promise<Map<string, NodeSourceAnchor[]>> {
    const map = new Map<string, NodeSourceAnchor[]>();
    for (const anchor of await this.loadAcceptedAnchors()) {
      const list = map.get(anchor.nodeId);
      if (list) list.push(anchor);
      else map.set(anchor.nodeId, [anchor]);
    }
    return map;
  }

  async withCreationKey<T extends object>(
    key: string | undefined,
    request: unknown,
    create: (receipt: CreationReceipt | undefined) => Promise<T>,
  ): Promise<T & { replayed?: boolean }> {
    if (!key) return create(undefined);
    const receipt = { key, hash: await sha256Hex(canonicalJson(request)) };
    const replay = async () => {
      const row = await this.db.first<{ request_hash: string; response_body: string }>(
        `SELECT request_hash, response_body FROM proposal_creation_requests WHERE workspace_id = ? AND idempotency_key = ?`,
        [this.ws, key],
      );
      if (!row) return null;
      if (row.request_hash !== receipt.hash) throw keyReused();
      return { ...(JSON.parse(row.response_body) as T), replayed: true };
    };
    const stored = await replay();
    if (stored) return stored;
    try {
      return await create(receipt);
    } catch (err) {
      // A concurrent winner may have committed even if this attempt failed before reaching its receipt (§4.1.1).
      const winner = await replay();
      if (winner) return winner;
      throw err;
    }
  }

  async createProposal(input: NewProposal): Promise<Proposal> {
    const { extraction } = input;
    if (extraction.nodes.length === 0) throw new ValidationError("nothing to extract from this source");

    if (!(await this.hasRevisionSchema())) {
      return this.createProposalLegacy(input);
    }

    // Head before graph: a commit in between then shows up as a change since this input's base.
    const head = await this.ensureBaseline();
    if (input.expectedBaseSeq !== undefined && head.seq !== input.expectedBaseSeq) {
      throw new ConflictError("the graph changed while the proposal was being produced; retry the import", "HEAD_MOVED", { expectedBaseSeq: input.expectedBaseSeq, headSeq: head.seq });
    }
    const ts = this.timestamp();
    const graph = await this.getGraph();
    const existingAnchorsByNodeId = await this.loadExistingAnchorsByNodeId();
    const resolved = await this.resolveOrReuseSource(input.source, ts);
    const adapted = extractionToPatch(extraction, graph, {
      sourceId: resolved.sourceId,
      sourceContentHash: resolved.contentHash,
      domain: input.domain,
      sourceHashesById: resolved.sourceHashesById,
      existingAnchorsByNodeId,
      mergeCandidates: input.mergeCandidates,
      attachTo: input.attachTo,
      newId: () => this.newId(),
    });

    const created = await this.persistProposal({
      head,
      graph,
      ts,
      source: { id: resolved.sourceId, name: input.source.name, origin: normalizeSourceOrigin(input.source.origin), insert: resolved.insertStmt, lineStmts: resolved.lineStmts },
      domain: input.domain,
      extractor: extraction.extractor,
      inputKind: input.inputKind ?? (input.attachTo ? "explore_next" : "import"),
      operations: adapted.operations,
      mergeCandidates: adapted.mergeCandidates,
      receipt: input.receipt,
      receiptBody: (result) => result.proposal,
      ...(input.expectedBaseSeq !== undefined ? { expectedHeadSeq: input.expectedBaseSeq } : {}),
    });
    return created.proposal;
  }

  /** Pre-0004 fallback used only when a legacy 0001–0003 DB has not been migrated to 0004 yet. */
  private async createProposalLegacy(input: NewProposal): Promise<Proposal> {
    await this.hasLayoutSchema();
    const { extraction } = input;
    const ts = this.timestamp();
    const session = await this.getActiveSession();
    const sourceId = this.newId();
    const proposalId = this.newId();
    const ids = new Map(extraction.nodes.map((n) => [n.key, this.newId()]));
    const baseProvenance = (generationType: GenerationType, extra: Partial<Provenance> = {}): Provenance => ({
      generationType,
      sourceId,
      ...extractorProvenance(extraction.extractor),
      ...(session ? { sessionId: session.id } : {}),
      ...extra,
    });
    const mergeCandidates: MergeCandidate[] = input.mergeCandidates.flatMap((c) => {
      const proposedNodeId = ids.get(c.key);
      return proposedNodeId ? [{ proposedNodeId, existingNodeId: c.existingNodeId, likelihood: c.likelihood, reason: c.reason }] : [];
    });
    const sourceOrigin = normalizeSourceOrigin(input.source.origin);
    const proposal: Proposal = {
      id: proposalId,
      sourceId,
      sourceName: input.source.name,
      sourceOrigin,
      status: "open",
      domain: input.domain,
      extractor: extraction.extractor,
      mergeCandidates,
      baseRevisionSeq: null,
      inputKind: "import",
      createdAt: ts,
      resolvedAt: null,
    };
    const statements: SqlStatement[] = [
      {
        sql: `INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: [sourceId, this.ws, input.source.kind, sourceOrigin, input.source.name, input.source.content, ts],
      },
      {
        sql: `INSERT INTO proposals (id, workspace_id, source_id, status, domain, extractor, merge_candidates, created_at)
              VALUES (?, ?, ?, 'open', ?, ?, ?, ?)`,
        params: [proposalId, this.ws, sourceId, input.domain, JSON.stringify(extraction.extractor), JSON.stringify(mergeCandidates), ts],
      },
    ];
    for (const extracted of extraction.nodes) {
      const authorship = authorshipOf(extracted.generationType);
      const actor: ActorType = authorship === "ai" ? "ai" : "human";
      const node: ExplorationNode = {
        id: ids.get(extracted.key)!,
        proposalId,
        type: extracted.type,
        title: extracted.title,
        body: extracted.body,
        status: "open",
        stopNote: null,
        confidence: extracted.confidence,
        domain: input.domain,
        sourceRefs: [sourceId],
        claimAttribution: withClaimBasis(
          sanitizeClaimAttribution(extracted.claimAttribution, extracted.generationType),
          extracted.generationType,
          producerClaimBasis(extracted.generationType, extracted.claimBasis),
        ),
        x: null,
        y: null,
        pinned: false,
        createdAt: ts,
        updatedAt: ts,
        frontier: extracted.frontier && {
          ...extracted.frontier,
          blockedBy: null,
          reopenCondition: null,
          lastExploredAt: ts,
          authorship,
          generationType: extracted.generationType,
          approvedByHuman: false,
        },
        authorship,
        provenance: baseProvenance(extracted.generationType, extracted.anchor ? { anchor: extracted.anchor } : {}),
        approvedByHuman: false,
        approvedAt: null,
      };
      statements.push(...this.insertNode(node, actor, session, null, ts));
      if (node.frontier) statements.push(this.insertFrontier(node.id, node.frontier, ts));
    }
    for (const extracted of extraction.edges) {
      const edge: ExplorationEdge = {
        id: this.newId(),
        proposalId,
        sourceId: ids.get(extracted.sourceKey)!,
        targetId: ids.get(extracted.targetKey)!,
        type: extracted.type,
        createdAt: ts,
        authorship: authorshipOf(extracted.generationType),
        provenance: baseProvenance(extracted.generationType),
        approvedByHuman: false,
        approvedAt: null,
      };
      statements.push(...this.insertEdge(edge, edge.authorship === "ai" ? "ai" : "human", session, ts));
    }
    statements.push(this.event(session, extraction.extractor.model ? "ai" : "human", "created", "proposal", proposalId, null, proposal, ts));
    await this.db.batch(statements);
    return proposal;
  }

  async createPatchProposal(input: NewPatchProposal): Promise<PatchProposalResult & { replayed?: boolean }> {
    return this.withCreationKey(input.idempotencyKey, creationRequest(input), (receipt) => this.createPatchProposalCore(input, receipt));
  }

  /** A source row that is always new: a reviewed import never reuses a source by content hash alone (#16 §7.1). */
  async newSourceRow(
    spec: { id?: string; kind: string; origin: Source["origin"]; name: string; content: string; contentHash?: string; author?: string | null; publisher?: string | null; originalUrl?: string | null; publishedAt?: string | null; createdAt?: string },
    ts: string,
  ): Promise<{ id: string; insert: SqlStatement; lineStmts: SqlStatement[]; contentHash: string }> {
    const id = spec.id ?? this.newId();
    const contentHash = spec.contentHash ?? (await hashSourceContent(spec.content));
    return {
      id,
      contentHash,
      lineStmts: (await this.hasSearchIndexSchema()) ? indexSourceLines(this.ws, id, spec.content) : [],
      insert: {
        sql: `INSERT INTO sources (id, workspace_id, kind, origin, name, content, content_hash, author, publisher, original_url, published_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [id, this.ws, spec.kind, normalizeSourceOrigin(spec.origin), spec.name, spec.content, contentHash, spec.author ?? null, spec.publisher ?? null, spec.originalUrl ?? null, spec.publishedAt ?? null, spec.createdAt ?? ts],
      },
    };
  }

  /**
   * The creation path itself, callable inside a caller's own `withCreationKey` (the reviewed import hashes its artifact and options,
   * not the ops it minted IDs for). `extras` adds what that import writes in the same batch: its own source rows, the proposal's
   * fixed source and the job row, so that all of it commits or none of it does.
   */
  async createPatchProposalCore(
    input: NewPatchProposal,
    receipt: CreationReceipt | undefined,
    extras: {
      source?: ProposalSource;
      extraSources?: ProposalDraft["extraSources"];
      withProposal?: ProposalDraft["withProposal"];
      receiptBody?: ProposalDraft["receiptBody"];
      /** A first import's own initialization (see `planInitialization`), written in the creation batch. `baseline` is the head it plans. */
      initialization?: ProposalDraft["initialization"] & { baseline?: GraphRevision };
    } = {},
  ): Promise<PatchProposalResult> {
    {
      if (input.base !== undefined) {
        // A base this workspace cannot have is refused before the lazy baseline/last_seen rows are written (zero-write).
        const latest = await this.db.first<{ seq: number }>(`SELECT seq FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`, [this.ws]);
        const knownHead = latest?.seq ?? 0;
        if (!Number.isInteger(input.base) || input.base < 0 || input.base > knownHead) {
          throw new UnprocessableError(`base ${input.base} is not a revision of this workspace (head is ${knownHead})`, "BASE_REVISION_UNKNOWN", { base: input.base, headSeq: knownHead });
        }
      }
      const head = extras.initialization?.baseline ?? (await this.ensureBaseline());
      const ts = this.timestamp();
      const { graph, baseSeq, explicit } = await this.planPatchBase(input, head);
      const baseGraph = graph;

      let source: ProposalSource;
      if (extras.source) {
        source = extras.source;
      } else if (input.sourceId) {
        const existing = await this.getSource(input.sourceId);
        source = { id: existing.id, name: existing.name, origin: existing.origin, insert: null };
      } else {
        const submitted = input.source ?? {
          kind: "text" as const,
          origin: "unknown" as const,
          name: "Typed patch",
          content: JSON.stringify(input.operations),
        };
        const resolved = await this.resolveOrReuseSource(submitted, ts);
        source = { id: resolved.sourceId, name: submitted.name, origin: normalizeSourceOrigin(submitted.origin), insert: resolved.insertStmt, lineStmts: resolved.lineStmts };
      }

      try {
        return await this.persistProposal({
          head,
          graph,
          ...explicit,
          ts,
          source,
          domain: input.domain ?? "",
          extractor: input.extractor ?? { capabilityId: "typed-patch", capabilityVersion: "1" },
          inputKind: input.inputKind ?? "patch",
          operations: input.operations,
          mergeCandidates: input.mergeCandidates ?? [],
          producingClaimOrigin: input.producingClaimOrigin,
          producingSpeaker: input.producingSpeaker,
          ...(extras.extraSources ? { extraSources: extras.extraSources } : {}),
          ...(extras.withProposal ? { withProposal: extras.withProposal } : {}),
          ...(extras.initialization ? { initialization: { statements: extras.initialization.statements, creates: extras.initialization.creates } } : {}),
          receipt,
          receiptBody: extras.receiptBody ?? ((result) => result),
        });
      } catch (err) {
        if (isForeignKeyError(err)) return this.explainForeignKeyRace(input, baseGraph, baseSeq, head.seq);
        throw err;
      }
    }
  }

  /** The graph a patch is validated against and the preview context of an explicit base (shared by creation and preview). */
  private async planPatchBase(input: NewPatchProposal, head: GraphRevision): Promise<{ graph: Graph; baseSeq: number; explicit: Pick<ProposalDraft, "baseSeq" | "previewContext" | "anchors"> }> {
    const headGraph = await this.getGraph();
    let graph = headGraph;
    let baseSeq = head.seq;
    let explicit: Pick<ProposalDraft, "baseSeq" | "previewContext" | "anchors"> = {};
    if (input.base !== undefined) {
      if (!Number.isInteger(input.base) || input.base < 0 || input.base > head.seq) {
        throw new UnprocessableError(`base ${input.base} is not a revision of this workspace (head is ${head.seq})`, "BASE_REVISION_UNKNOWN", { base: input.base, headSeq: head.seq });
      }
      if (input.base < head.seq) {
        const at = await this.snapshotAt(input.base);
        const changes = await this.loadChangesInRange(input.base, head.seq);
        // Creating ops that point at a node removed since the base cannot be stored as draft rows: refuse before any write.
        const removed = findRemovedReferences(input.operations, at.graph, headGraph, changes);
        if (removed.length > 0) throw removedReferences(removed, input.base, head.seq);
        baseSeq = input.base;
        explicit = {
          baseSeq: input.base,
          anchors: at.anchors,
          previewContext: { graph: headGraph, anchors: await this.loadAcceptedAnchors(), changes },
        };
        graph = at.graph;
      }
    }
    return { graph, baseSeq, explicit };
  }

  /**
   * What `createPatchProposalCore` would create, WITHOUT writing anything (#17 §5.5): the operations with the proposal's own
   * pending preview (`conflict` / `blocked` per op from the change rows in `(base, head]`). The workspace must already have a
   * baseline (a preview never creates one). `extraSources` are the IDs the artifact's new sources would get.
   */
  async previewPatchProposal(input: NewPatchProposal, extras: { extraSourceIds?: string[] } = {}): Promise<{ operations: PatchOperation[]; preview: GraphDiff; head: GraphRevision; baseSeq: number }> {
    const head = await this.readOnlyHead();
    const ts = this.timestamp();
    const { graph, baseSeq, explicit } = await this.planPatchBase(input, head);
    const prepared = await this.prepareProposal({
      head,
      graph,
      ...explicit,
      ts,
      source: { id: this.newId(), name: "preview", origin: "unknown", insert: null },
      domain: input.domain ?? "",
      extractor: input.extractor ?? { capabilityId: "typed-patch", capabilityVersion: "1" },
      inputKind: input.inputKind ?? "patch",
      operations: input.operations,
      mergeCandidates: input.mergeCandidates ?? [],
      producingClaimOrigin: input.producingClaimOrigin,
      producingSpeaker: input.producingSpeaker,
      extraSources: (extras.extraSourceIds ?? []).map((id) => ({ id, insert: { sql: "", params: [] }, lineStmts: [] })),
      receiptBody: (result) => result,
    });
    return { operations: prepared.operations, preview: prepared.preview, head, baseSeq };
  }

  /**
   * The head a read-only check runs against: the real one, or, for a workspace with no revision history yet, a stand-in at seq 0
   * over the live graph (the baseline the first import would write). Never writes.
   */
  private async readOnlyHead(): Promise<GraphRevision> {
    if ((await this.peekHistory()).baselined) return (await this.getHead()).revision;
    return { id: STAND_IN_BASELINE_ID, seq: 0, parentSeq: null, reviewBaseSeq: null, kind: "baseline", actorType: "human", proposalId: null, sessionId: null, historyComplete: false, summary: emptyDiffSummary(), createdAt: this.timestamp() };
  }

  /**
   * The head moved between the existence check and the creation batch and the batch rolled back on a foreign key: report why,
   * from the head as it is now, never as a 500 (#17 §5.3). A removed reference is a 409 `REFERENCE_REMOVED_SINCE_BASE`;
   * if every reference is still there the caller's view is simply out of date (`PREVIEW_STALE`).
   */
  private async explainForeignKeyRace(input: NewPatchProposal, baseGraph: Graph, baseSeq: number, checkedHeadSeq: number): Promise<never> {
    // read-only: a failed FIRST import rolled its baseline back with the proposal, and explaining the failure must not write it again
    const head = await this.readOnlyHead();
    const [headGraph, changes] = await Promise.all([this.getGraph(), this.loadChangesInRange(baseSeq, head.seq)]);
    const removed = findRemovedReferences(input.operations, baseGraph, headGraph, changes);
    if (removed.length > 0) {
      throw new ConflictError("a node this patch points at was removed while the proposal was being created", "REFERENCE_REMOVED_SINCE_BASE", removedDetails(removed, baseSeq, head.seq));
    }
    if (head.seq > checkedHeadSeq) {
      throw new ConflictError("the graph changed while the proposal was being created; preview again", "PREVIEW_STALE", { base: baseSeq, headSeq: head.seq });
    }
    // every reference is present and the head did not move: drift does not explain the failure, so re-previewing would not fix it
    throw new StorageIntegrityError("the proposal could not be stored although every reference exists and the head did not move", {
      base: baseSeq,
      headSeq: head.seq,
      opIds: input.operations.map((o) => o.opId).filter((id): id is string => typeof id === "string").slice(0, 50),
    });
  }

  /** The single creation batch for imports, explore-next and typed patches (§4.1). */
  private async persistProposal(draft: ProposalDraft): Promise<PatchProposalResult> {
    const { header, rows, ...created } = await this.prepareProposal(draft);
    const statements: SqlStatement[] = [...(draft.initialization?.statements ?? [])];
    const guardId = draft.expectedHeadSeq !== undefined ? this.newId() : null;
    if (guardId !== null) statements.push(headGuard(this.ws, guardId, draft.expectedHeadSeq!));
    if (draft.source.insert) statements.push(draft.source.insert, ...(draft.source.lineStmts ?? []));
    for (const extra of draft.extraSources ?? []) statements.push(extra.insert, ...extra.lineStmts);
    statements.push(header, ...rows);
    if (draft.withProposal) statements.push(...draft.withProposal(created));
    if (draft.receipt) {
      statements.push(this.creationReceipt(draft.receipt, created.proposal.id, draft.receiptBody?.(created) ?? created));
    }
    if (guardId !== null) statements.push(releaseGuard(guardId));
    try {
      await this.db.batch(statements);
    } catch (err) {
      if (guardId !== null && isLayoutGuardError(err)) {
        throw new ConflictError("the graph changed while the proposal was being produced; retry the import", "HEAD_MOVED", { expectedBaseSeq: draft.expectedHeadSeq });
      }
      if (isUniqueConstraintError(err)) {
        if (draft.initialization && (await this.initializedSince(draft.initialization.creates))) {
          throw new ConflictError("the workspace was initialized by another request while this import was being created; preview again", "HEAD_MOVED", {});
        }
        throw new UnprocessableError("an id in this patch is already in use", "INVALID_PATCH");
      }
      throw err;
    }
    return created;
  }

  /** Did another request create the namespace or the baseline this request planned to create? */
  private async initializedSince(creates: { namespace: boolean; baseline: boolean }): Promise<boolean> {
    if (creates.baseline && (await this.peekHistory()).baselined) return true;
    if (creates.namespace && (await this.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [this.ws]))) return true;
    return false;
  }

  /**
   * Builds, without running, every statement that creates a draft proposal (#9 §4.6): the header, the draft rows,
   * the operation rows and the audit event. A conversation turn runs them inside its own outcome batch so the
   * proposal and the turn can never be half written.
   */
  async prepareProposal(draft: ProposalDraft): Promise<PreparedProposal> {
    await this.hasLayoutSchema();
    const { head, graph: acceptedGraph, ts, source, domain, extractor } = draft;
    const baseSeq = draft.baseSeq ?? head.seq;
    const sourceId = source.id;
    const turn = draft.turn;
    const session = await this.getActiveSession();
    const acceptedNodes = new Map(acceptedGraph.nodes.map((n) => [n.id, n]));
    const existingSources = await this.db.all<{ id: string }>(`SELECT id FROM sources WHERE workspace_id = ?`, [this.ws]);
    const validSourceIds = new Set([...existingSources.map((s) => s.id), sourceId, ...(draft.extraSources ?? []).map((x) => x.id)]);
    const proposalId = draft.proposalId ?? this.newId();
    const retainedNodes = new Set(turn?.supersedes?.retainedNodeIds ?? []);
    const retainedEdges = new Set(turn?.supersedes?.retainedEdgeIds ?? []);

    const materialized = materializePatchInputs(draft.operations, {
      acceptedNodes,
      acceptedEdges: acceptedGraph.edges,
      newId: () => this.newId(),
      ts,
      proposalId,
      sourceId,
      domain,
      extractorProvenance: extractorProvenance(extractor),
      sessionId: session ? session.id : null,
      sanitizeClaimAttribution,
    });
    const { draftNodes, draftEdges, draftAnchors } = materialized;
    let allOps = materialized.operations;

    // Validate entire patch before persisting anything (§4.2)
    const validation = validatePatch(allOps, acceptedGraph, draftNodes, draftEdges, {
      validSourceIds,
      producingClaimOrigin: draft.producingClaimOrigin,
      producingSpeaker: draft.producingSpeaker,
    });
    if (!validation.valid) {
      throw new UnprocessableError(
        `patch validation failed: ${validation.errors.map((e) => e.message).join("; ")}`,
        "INVALID_PATCH",
        { errors: validation.errors },
      );
    }

    const acceptedAnchors = draft.anchors ?? (await this.loadAcceptedAnchors());
    const effect = applyPatch(acceptedGraph, allOps, draftNodes, draftEdges, {
      ts,
      revisionId: "",
      revisionSeq: baseSeq + 1,
      assumeConfirmed: true,
      newId: () => "",
      anchors: acceptedAnchors,
    });
    if (effect.violations.length > 0) {
      throw new UnprocessableError(
        `patch validation failed: ${effect.violations.map((e) => e.message).join("; ")}`,
        "INVALID_PATCH",
        { errors: effect.violations },
      );
    }
    if (effect.changes.length === 0) allOps = [];

    const status = allOps.length === 0 ? "no_change" : "open";
    const originals = allOps.map((op) => originalOpPayload(op, draftNodes, draftEdges));
    const inputPatchHash = await patchHash(allOps, originals);
    const proposal: Proposal = {
      id: proposalId,
      sourceId,
      sourceName: source.name,
      sourceOrigin: source.origin,
      status,
      domain,
      extractor,
      mergeCandidates: status === "open" ? draft.mergeCandidates : [],
      baseRevisionSeq: baseSeq,
      inputBaseRevisionSeq: baseSeq,
      reviewBaseRevisionSeq: baseSeq,
      inputBaseKind: "recorded",
      inputPatchHash,
      inputKind: draft.inputKind,
      operationCount: allOps.length,
      ...(turn ? { turnId: turn.turnId } : {}),
      ...(turn?.supersedes ? { supersedesProposalId: turn.supersedes.proposalId } : {}),
      createdAt: ts,
      resolvedAt: status === "no_change" ? ts : null,
    };

    const columns = ["id", "workspace_id", "source_id", "status", "domain", "extractor", "merge_candidates", "base_revision_seq", "input_base_revision_seq", "review_base_revision_seq", "input_base_kind", "input_patch_hash", "input_kind", "created_at", "resolved_at"];
    const values: SqlValue[] = [proposalId, this.ws, sourceId, status, domain, JSON.stringify(extractor), JSON.stringify(proposal.mergeCandidates), baseSeq, baseSeq, baseSeq, "recorded", inputPatchHash, draft.inputKind, ts, proposal.resolvedAt];
    if (turn) {
      columns.push("turn_id", "supersedes_proposal_id");
      values.push(turn.turnId, turn.supersedes?.proposalId ?? null);
    }
    const header: SqlStatement = {
      sql: `INSERT INTO proposals (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      params: values,
    };

    const rows: SqlStatement[] = [];
    for (const node of draftNodes.values()) {
      const actor: ActorType = node.authorship === "ai" ? "ai" : "human";
      if (retainedNodes.has(node.id) && turn?.supersedes) {
        rows.push(...(await this.transferNodeStmts(node, turn.supersedes.proposalId, actor, session, ts)));
        continue;
      }
      rows.push(...this.insertNode(node, actor, session, null, ts));
      if (node.frontier) rows.push(this.insertFrontier(node.id, node.frontier, ts));
    }
    for (const edge of draftEdges.values()) {
      const actor: ActorType = edge.authorship === "ai" ? "ai" : "human";
      if (retainedEdges.has(edge.id) && turn?.supersedes) {
        rows.push(this.transferEdgeStmt(edge, turn.supersedes.proposalId), this.event(session, actor, "updated", "edge", edge.id, null, edge, ts));
        continue;
      }
      rows.push(...this.insertEdge(edge, actor, session, ts));
    }
    for (const anchor of draftAnchors) rows.push(this.insertAnchorStmt(anchor, proposalId));
    allOps.forEach((op, i) => rows.push(this.insertProposalOpStmt(op, originals[i]!, draftContent(op.op, draftNodes, draftEdges))));
    rows.push(this.event(session, extractor.model ? "ai" : "human", "created", "proposal", proposalId, null, proposal, ts));
    if (turn) {
      turn.sourceIds.forEach((id, ord) =>
        rows.push({ sql: `INSERT INTO proposal_sources (proposal_id, source_id, ord) VALUES (?, ?, ?)`, params: [proposalId, id, ord] }),
      );
    }

    const preview = this.buildDraftPreview({
      proposal,
      head,
      operations: allOps,
      reviewLogSeq: 0,
      context: { ...(draft.previewContext ?? { graph: acceptedGraph, changes: [], anchors: acceptedAnchors }), draftNodes, draftEdges, validSourceIds },
    });
    return { proposal, operations: allOps, preview, header, rows };
  }

  /** A refinement keeps the draft entity's identity: the row changes owner and content, never its id (I5). */
  private async transferNodeStmts(
    node: ExplorationNode,
    fromProposalId: string,
    actor: ActorType,
    session: ExplorationSession | null,
    ts: string,
  ): Promise<SqlStatement[]> {
    return [
      {
        sql: `UPDATE nodes SET proposal_id = ?, type = ?, title = ?, body = ?, status = ?, stop_note = ?, confidence = ?, domain = ?, source_refs = ?,
                claim_origin = ?, claim_speaker = ?, claim_evidence = ?, authorship = ?, generation_type = ?, provenance = ?, updated_at = ?
              WHERE id = ? AND workspace_id = ? AND proposal_id = ?`,
        params: [
          node.proposalId,
          node.type,
          node.title,
          node.body,
          node.status,
          node.stopNote,
          node.confidence,
          node.domain,
          JSON.stringify(node.sourceRefs),
          node.claimAttribution.origin,
          node.claimAttribution.speaker,
          node.claimAttribution.evidence,
          node.authorship,
          node.provenance.generationType,
          JSON.stringify(node.provenance),
          ts,
          node.id,
          this.ws,
          fromProposalId,
        ],
      },
      { sql: `DELETE FROM frontiers WHERE node_id = ?`, params: [node.id] },
      ...(node.frontier ? [this.insertFrontier(node.id, node.frontier, ts)] : []),
      this.revision(node, actor, node.provenance, session, await this.latestRevisionId(node.id), ts),
      this.event(session, actor, "updated", "node", node.id, null, node, ts),
    ];
  }

  private transferEdgeStmt(edge: ExplorationEdge, fromProposalId: string): SqlStatement {
    return {
      sql: `UPDATE edges SET proposal_id = ?, source_node_id = ?, target_node_id = ?, type = ?, authorship = ?, generation_type = ?, provenance = ?
            WHERE id = ? AND workspace_id = ? AND proposal_id = ?`,
      params: [
        edge.proposalId,
        edge.sourceId,
        edge.targetId,
        edge.type,
        edge.authorship,
        edge.provenance.generationType,
        JSON.stringify(edge.provenance),
        edge.id,
        this.ws,
        fromProposalId,
      ],
    };
  }

  private buildDraftPreview(input: {
    proposal: Proposal;
    head: GraphRevision;
    operations: readonly PatchOperation[];
    context: ReviewContext;
    reviewLogSeq: number;
  }): GraphDiff {
    const { proposal, head, operations, context, reviewLogSeq } = input;
    const reviewBase = proposal.reviewBaseRevisionSeq ?? proposal.baseRevisionSeq ?? head.seq;
    const active = operations.filter(isActive);
    const { conflicts, invalid } = detectConflicts({ ...context, selected: active, allOps: operations, reviewBaseSeq: reviewBase, headSeq: head.seq });

    const blocked = new Map<string, BlockedOp>();
    const block = (entry: BlockedOp) => {
      if (!blocked.has(entry.opId)) blocked.set(entry.opId, entry);
    };
    const blockDependents = (code: NonNullable<BlockedOp["code"]>, prerequisites: ReadonlySet<string>) => {
      const dependents = new Set(findDependentOps(operations, prerequisites));
      for (const op of operations.filter((o) => dependents.has(o.id))) {
        const dependencyOpIds = op.dependsOn.filter((id) => prerequisites.has(id) || dependents.has(id));
        const state = code === "rejected_dependency" ? "were rejected or depend on a rejected one" : "cannot be accepted yet";
        block({ opId: op.id, code, dependencyOpIds, reason: `depends on operations that ${state}: ${dependencyOpIds.join(", ")}` });
      }
    };
    // First: unlike a stale conflict, a rejected prerequisite is not repaired by refreshing.
    blockDependents("rejected_dependency", new Set(operations.filter((o) => o.status === "rejected").map((o) => o.id)));
    for (const op of active) {
      if (op.status === "conflict") block({ ...(op.conflict ?? { reason: "operation is in conflict" }), opId: op.id });
    }
    conflicts.forEach(block);
    for (const error of invalid) block({ opId: error.opId, reason: error.message });
    blockDependents("blocked_dependency", new Set(blocked.keys()));

    // An op that only becomes invalid on the state the earlier ops produce is blocked too, as the commit refuses it.
    let changeCount = 0;
    let applied: ReturnType<typeof applyPatch>;
    let sequenceInvalid = false;
    for (;;) {
      applied = applyPatch(
        context.graph,
        active.filter((op) => op.status === "pending" && !blocked.has(op.id)),
        context.draftNodes,
        context.draftEdges,
        { ts: this.timestamp(), revisionId: `preview:${proposal.id}`, revisionSeq: head.seq + 1, newId: () => `pending-${proposal.id}-${changeCount++}`, anchors: context.anchors, assumeConfirmed: true },
      );
      const fresh = applied.violations.filter((v) => !blocked.has(v.opId)).map((v) => ({ opId: v.opId, message: v.message }));
      if (fresh.length === 0) break;
      sequenceInvalid = true;
      for (const error of fresh) block({ opId: error.opId, reason: error.message });
      blockDependents("blocked_dependency", new Set(blocked.keys()));
      changeCount = 0;
    }
    const conflicted = sequenceInvalid || conflicts.length > 0 || invalid.length > 0 || active.some((op) => op.status === "conflict");
    return computeGraphDiff({
      from: toRevisionRef(head),
      to: {
        kind: "draft",
        proposalId: proposal.id,
        baseSeq: reviewBase,
        headSeq: head.seq,
        reviewLogSeq,
        part: "pending",
        state: conflicted ? "conflicted" : head.seq > reviewBase ? "rebasable" : "current",
      },
      fromRef: `r${head.seq}`,
      toRef: `d${proposal.id}.${reviewLogSeq}`,
      label: `Input: ${proposal.sourceName} (base rev ${reviewBase})`,
      stateAtFrom: context.graph,
      anchorsAtFrom: context.anchors,
      changes: applied.changes,
      blocked: [...blocked.values()],
    });
  }

  /**
   * #9 §7.3: a conversation draft that went stale may not add a claim the map now holds. Equivalence is the strict
   * #6 §4.1 comparison; paraphrases are left to human review. Returns one conflict per affected `add_node` op.
   */
  private duplicateOfAccepted(proposal: Proposal, ops: readonly PatchOperation[], context: ReviewContext, headSeq: number): ConflictInfo[] {
    const base = proposal.reviewBaseRevisionSeq ?? proposal.baseRevisionSeq ?? headSeq;
    if (!proposal.turnId) return [];
    const stale = headSeq > base;
    const found: ConflictInfo[] = [];
    for (const op of ops) {
      if (op.op.kind !== "add_node" || !isActive(op)) continue;
      // After a refresh the draft is no longer stale, but a flagged duplicate stays one until a human rejects or edits it.
      if (!stale && op.conflict?.reason !== "duplicate_of_accepted") continue;
      const draft = context.draftNodes.get(op.op.nodeId);
      if (!draft) continue;
      const twin = context.graph.nodes.find((n) => n.id !== draft.id && sameClaim(draft, n));
      if (twin) {
        found.push({
          opId: op.id,
          entityType: "node",
          entityId: draft.id,
          changedInSeq: null,
          reason: "duplicate_of_accepted",
          before: { nodeId: twin.id, title: twin.title },
          after: { nodeId: draft.id, title: draft.title },
        });
      }
    }
    return found;
  }

  /** The `commit` marker of #9 §7.4, written in the same batch as the revision it reports. */
  private commitMarkerStmt(proposal: Proposal, ts: string, payload: Record<string, unknown>, revisionId: string): SqlStatement[] {
    if (!proposal.turnId) return [];
    return [
      {
        sql: `INSERT INTO conversation_messages (id, workspace_id, thread_id, turn_id, ord, role, kind, source_id, proposal_id, revision_id, body, payload, created_at)
              SELECT ?, workspace_id, thread_id, id, (SELECT COALESCE(MAX(ord), -1) + 1 FROM conversation_messages WHERE turn_id = ?), 'system', 'commit', NULL, ?, ?, '', ?, ?
              FROM conversation_turns WHERE id = ? AND workspace_id = ?`,
        params: [this.newId(), proposal.turnId, proposal.id, revisionId, JSON.stringify(payload), ts, proposal.turnId, this.ws],
      },
    ];
  }

  private async loadReviewContext(proposal: Proposal, head: GraphRevision): Promise<ReviewContext> {
    const since = proposal.reviewBaseRevisionSeq ?? proposal.baseRevisionSeq ?? head.seq;
    const [graph, drafts, sources, anchors, changes] = await Promise.all([
      this.getGraph(),
      this.loadDraftMaps(proposal.id),
      this.db.all<{ id: string }>(`SELECT id FROM sources WHERE workspace_id = ?`, [this.ws]),
      this.loadAcceptedAnchors(),
      this.loadChangesInRange(since, head.seq),
    ]);
    return { graph, ...drafts, anchors, changes, validSourceIds: new Set(sources.map((s) => s.id)) };
  }

  /** Replays only the immutable original payloads on the recorded input base (I10), never draft rows. */
  private async projectOriginal(proposal: Proposal) {
    const inputBase = proposal.inputBaseRevisionSeq ?? proposal.baseRevisionSeq ?? 0;
    const [baseRev, base, rows] = await Promise.all([
      this.requireGraphRevision(inputBase),
      this.snapshotAt(inputBase),
      this.db.all<{ id: string; ord: number; original_payload: string }>(
        `SELECT id, ord, original_payload FROM proposal_operations WHERE workspace_id = ? AND proposal_id = ? AND original_kind <> 'hand' ORDER BY ord`,
        [this.ws, proposal.id],
      ),
    ]);
    const draftNodes = new Map<string, ExplorationNode>();
    const draftEdges = new Map<string, ExplorationEdge>();
    const ops = rows.map((row): PatchOperation => {
      const { node, edge, dependsOn, ...op } = JSON.parse(row.original_payload) as OriginalPayload;
      if (node) draftNodes.set(node.id, node);
      if (edge) draftEdges.set(edge.id, edge);
      return {
        id: row.id,
        proposalId: proposal.id,
        ord: row.ord,
        op: op as PatchOp,
        dependsOn,
        status: "pending",
        decision: null,
        committedRevisionId: null,
        committedRevisionSeq: null,
        createdAt: proposal.createdAt,
      };
    });
    let n = 0;
    const applied = applyPatch(base.graph, ops, draftNodes, draftEdges, {
      ts: proposal.createdAt,
      revisionId: `proposed:${proposal.id}`,
      revisionSeq: inputBase + 1,
      assumeConfirmed: true,
      newId: () => `proposed-${proposal.id}-${n++}`,
      anchors: base.anchors,
    });
    return { inputBase, baseRev, base, applied };
  }

  /** What the input proposed. */
  private async buildProposedDiff(proposal: Proposal): Promise<GraphDiff> {
    const { inputBase, baseRev, base, applied } = await this.projectOriginal(proposal);
    const proposed = computeGraphDiff({
      from: toRevisionRef(baseRev),
      to: { kind: "draft", proposalId: proposal.id, baseSeq: inputBase, headSeq: inputBase, part: "proposed", reviewLogSeq: 0 },
      fromRef: `r${inputBase}`,
      toRef: `d${proposal.id}.original`,
      omitLiveFields: true,
      label:
        proposal.inputBaseKind === "migrated_baseline"
          ? "Submitted before revision tracking; compared against migration baseline"
          : `Input ${proposal.sourceName}: proposed vs rev ${inputBase}`,
      stateAtFrom: base.graph,
      anchorsAtFrom: base.anchors,
      history: base.history,
      changes: applied.changes,
    });
    return proposal.inputPatchHash ? { ...proposed, inputPatchHash: proposal.inputPatchHash } : proposed;
  }

  private async loadOperations(proposalId: string): Promise<PatchOperation[]> {
    const rows = await this.db.all<ProposalOperationRow>(
      `SELECT po.*, gr.seq AS committed_revision_seq
       FROM proposal_operations po
       LEFT JOIN graph_revisions gr ON gr.id = po.committed_revision_id
       WHERE po.workspace_id = ? AND po.proposal_id = ?
       ORDER BY po.ord`,
      [this.ws, proposalId],
    );
    return rows.map(toPatchOperation);
  }

  /** Synthesizes add_node/add_edge operations for legacy pre-0004 open proposals on first access (§3.4). */
  private async ensureProposalOperations(proposal: Proposal): Promise<{ proposal: Proposal; operations: PatchOperation[] }> {
    const stored = await this.loadOperations(proposal.id);
    if (stored.length > 0 || proposal.baseRevisionSeq !== null || proposal.status !== "open") {
      return { proposal, operations: stored };
    }

    const head = await this.ensureBaseline();
    const { draftNodes, draftEdges } = await this.loadDraftMaps(proposal.id);
    const ts = this.timestamp();
    const nodeOpIdByNodeId = new Map<string, string>();
    const synthesized: PatchOperation[] = [];
    const add = (id: string, op: PatchOp, dependsOn: string[]) =>
      synthesized.push({
        id,
        proposalId: proposal.id,
        ord: synthesized.length,
        op,
        dependsOn,
        status: "pending",
        decision: { at: ts, legacy: true },
        committedRevisionId: null,
        committedRevisionSeq: null,
        createdAt: ts,
      });
    for (const node of draftNodes.values()) {
      const opId = this.newId();
      nodeOpIdByNodeId.set(node.id, opId);
      add(opId, { kind: "add_node", nodeId: node.id }, []);
    }
    for (const edge of draftEdges.values()) {
      const dependsOn = [edge.sourceId, edge.targetId].flatMap((id) => nodeOpIdByNodeId.get(id) ?? []);
      add(this.newId(), { kind: "add_edge", edgeId: edge.id }, dependsOn);
    }
    const originals = synthesized.map((op) => originalOpPayload(op, draftNodes, draftEdges));
    const inputPatchHash = await patchHash(synthesized, originals);

    try {
      await this.db.batch([
        this.reviewLogStmt({ id: this.newId(), proposalId: proposal.id, seq: 1, action: "legacy_backfill", key: null, requestHash: inputPatchHash, result: {}, revisionId: null, ts }),
        {
          sql: `UPDATE proposals SET base_revision_seq = ?, input_base_revision_seq = ?, review_base_revision_seq = ?, input_base_kind = 'migrated_baseline', input_patch_hash = ? WHERE id = ?`,
          params: [head.seq, head.seq, head.seq, inputPatchHash, proposal.id],
        },
        ...synthesized.map((op, i) => this.insertProposalOpStmt(op, originals[i]!, draftContent(op.op, draftNodes, draftEdges))),
      ]);
    } catch (err) {
      // A concurrent first access already backfilled this proposal.
      if (!isUniqueConstraintError(err)) throw err;
    }
    return { proposal: await this.requireProposal(proposal.id), operations: await this.loadOperations(proposal.id) };
  }

  /** The draft nodes and edges a proposal currently holds, for a refinement to carry forward (#9 §7.2). */
  async draftRows(proposalId: string): Promise<{ nodes: Map<string, ExplorationNode>; edges: Map<string, ExplorationEdge> }> {
    const { draftNodes, draftEdges } = await this.loadDraftMaps(proposalId);
    return { nodes: draftNodes, edges: draftEdges };
  }

  private async loadDraftMaps(proposalId: string): Promise<{ draftNodes: Map<string, ExplorationNode>; draftEdges: Map<string, ExplorationEdge> }> {
    const [nodeRows, edgeRows] = await Promise.all([
      this.db.all<NodeRow>(`${NODE_SELECT} WHERE n.workspace_id = ? AND n.proposal_id = ? ORDER BY n.created_at, n.rowid`, [this.ws, proposalId]),
      this.db.all<EdgeRow>(`SELECT * FROM edges WHERE workspace_id = ? AND proposal_id = ? ORDER BY created_at, rowid`, [this.ws, proposalId]),
    ]);
    return {
      draftNodes: new Map(nodeRows.map((r) => [r.id, toNode(r)])),
      draftEdges: new Map(edgeRows.map((r) => [r.id, toEdge(r)])),
    };
  }

  async getProposal(id: string): Promise<ProposalView> {
    let proposal = await this.requireProposal(id);
    const hasRev = await this.hasRevisionSchema();
    let operations: PatchOperation[] = [];
    let headSeq = 0;

    if (hasRev) {
      const head = await this.ensureBaseline();
      headSeq = head.seq;
      const ensured = await this.ensureProposalOperations(proposal);
      proposal = ensured.proposal;
      operations = ensured.operations;
    }

    const { draftNodes, draftEdges } = await this.loadDraftMaps(id);
    // Filter out draft rows belonging to rejected ops so they don't appear as active drafts
    const rejectedNodeIds = new Set<string>();
    const rejectedEdgeIds = new Set<string>();
    for (const o of operations) {
      if (o.status === "rejected") {
        if (o.op.kind === "add_node") rejectedNodeIds.add(o.op.nodeId);
        if (o.op.kind === "add_edge") rejectedEdgeIds.add(o.op.edgeId);
      }
    }
    const nodes = [...draftNodes.values()].filter((n) => !rejectedNodeIds.has(n.id));
    const edges = [...draftEdges.values()].filter((e) => !rejectedEdgeIds.has(e.id));

    const draftIds = new Set(nodes.map((n) => n.id));
    const linkedIds = [...new Set(edges.flatMap((e) => [e.sourceId, e.targetId]).filter((nid) => !draftIds.has(nid)))];
    const candidateIds = proposal.mergeCandidates.map((c) => c.existingNodeId).filter((nid) => !draftIds.has(nid));
    const existing = await this.nodesByIds([...new Set([...linkedIds, ...candidateIds])]);
    const existingIds = new Set(existing.map((n) => n.id));
    const results = hasRev
      ? await this.db.all<{ seq: number }>(`SELECT seq FROM graph_revisions WHERE workspace_id = ? AND proposal_id = ? ORDER BY seq`, [this.ws, id])
      : [];
    return {
      proposal: {
        ...proposal,
        resultRevisionSeqs: results.map((row) => row.seq),
        operationCount: operations.length,
        mergeCandidates: proposal.mergeCandidates.filter((c) => draftIds.has(c.proposedNodeId) && existingIds.has(c.existingNodeId)),
      },
      graph: { nodes: [...nodes, ...existing.filter((n) => linkedIds.includes(n.id))], edges },
      mergeTargets: existing.filter((n) => candidateIds.includes(n.id)),
      operations,
      head: headSeq,
      stale: proposal.baseRevisionSeq !== null && headSeq > proposal.baseRevisionSeq,
      conflictCount: operations.filter((o) => o.status === "conflict").length,
    };
  }

  /**
   * A proposal's pending operations as they are stored, for a read that must not write (an Ask with drafts). Unlike
   * `getProposal` it never creates the baseline revision and never backfills a legacy proposal; a legacy open proposal whose
   * operations have not been created yet is reported as `legacy` and left untouched.
   */
  async peekProposal(id: string): Promise<{ proposal: Proposal; operations: PatchOperation[]; targets: Map<string, ExplorationNode>; draftNodes: Map<string, ExplorationNode>; edges: Map<string, ExplorationEdge> } | "legacy" | null> {
    const proposal = await this.requireProposal(id);
    if (proposal.status !== "open" || !(await this.hasRevisionSchema())) return null;
    const operations = await this.loadOperations(id);
    if (operations.length === 0 && proposal.baseRevisionSeq === null) return "legacy";
    const { draftNodes, draftEdges } = await this.loadDraftMaps(id);
    const targetIds = [...new Set(operations.flatMap((o) => (o.op.kind === "update_node" || o.op.kind === "attach_source" ? [o.op.nodeId] : [])))].filter((nid) => !draftNodes.has(nid));
    const targets = new Map((await this.nodesByIds(targetIds)).map((n) => [n.id, n]));
    return { proposal, operations, targets, draftNodes, edges: draftEdges };
  }

  async listProposals(): Promise<Proposal[]> {
    const rows = await this.db.all<ProposalRow>(`${PROPOSAL_SELECT} WHERE p.workspace_id = ? AND p.status = 'open' ORDER BY p.created_at DESC`, [this.ws]);
    return this.withCaptureInfo(rows);
  }

  /**
   * A capture's draft is an ordinary proposal; its turn names the capture (#42) and the first receipt carries the declared,
   * unverified client. Only proposals that came from a turn are looked up, so databases that predate the capture tables never query them.
   */
  private async withCaptureInfo(rows: ProposalRow[]): Promise<Proposal[]> {
    const turnIds = [...new Set(rows.flatMap((r) => (r.turn_id ? [r.turn_id] : [])))];
    if (turnIds.length === 0) return rows.map(toProposal);
    const found = await this.db.all<{ turn_id: string; capture_id: string; client: string | null }>(
      `SELECT t.id AS turn_id, t.capture_id AS capture_id,
              (SELECT r.client FROM capture_receipts r WHERE r.capture_id = t.capture_id ORDER BY r.received_at ASC, r.id ASC LIMIT 1) AS client
         FROM conversation_turns t WHERE t.workspace_id = ? AND t.capture_id IS NOT NULL AND t.id IN (${turnIds.map(() => "?").join(",")})`,
      [this.ws, ...turnIds],
    );
    const byTurn = new Map(found.map((f) => [f.turn_id, f]));
    return rows.map((r) => {
      const hit = r.turn_id ? byTurn.get(r.turn_id) : undefined;
      return toProposal(hit ? { ...r, capture_id: hit.capture_id, capture_client: hit.client } : r);
    });
  }

  async lastReviewSeq(proposalId: string): Promise<number> {
    const row = await this.db.first<{ seq: number }>(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM proposal_review_log WHERE proposal_id = ?`,
      [proposalId],
    );
    return row?.seq ?? 0;
  }

  private reviewLogStmt(row: {
    id: string;
    proposalId: string;
    seq: number;
    action: ReviewAction | "legacy_backfill";
    key: string | null;
    requestHash: string;
    result: unknown;
    revisionId: string | null;
    ts: string;
  }): SqlStatement {
    return {
      sql: `INSERT INTO proposal_review_log (id, workspace_id, proposal_id, seq, action, idempotency_key, request_hash, result, revision_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [row.id, this.ws, row.proposalId, row.seq, row.action, row.key, row.requestHash, JSON.stringify(row.result), row.revisionId, row.ts],
    };
  }

  /**
   * Every review mutation goes through here (§4.4). The batch takes the next review-log slot, and the slot is
   * read before any state the plan depends on, so a plan built on a superseded proposal can never apply.
   * A failure at any point first checks whether the same key already committed.
   */
  private async reviewMutation<T>(
    mutation: { proposalId: string; action: ReviewAction; key?: string; expectedReviewSeq?: number; request: unknown },
    plan: (state: ReviewState) => Promise<ReviewPlan<T>>,
  ): Promise<{ result: T; replayed: boolean }> {
    const { proposalId, action, key } = mutation;
    const requestHash = await sha256Hex(canonicalJson({ proposalId, action, request: mutation.request }));
    const replay = async () => {
      if (!key) return null;
      const logged = await this.db.first<{ request_hash: string; result: string }>(
        `SELECT request_hash, result FROM proposal_review_log WHERE workspace_id = ? AND idempotency_key = ?`,
        [this.ws, key],
      );
      if (!logged) return null;
      if (logged.request_hash !== requestHash) throw keyReused();
      return { result: JSON.parse(logged.result) as T, replayed: true };
    };
    const stored = await replay();
    if (stored) return stored;

    let slot: number | null = null;
    let committingSeq: number | null = null;
    try {
      await this.ensureProposalOperations(await this.requireProposal(proposalId));
      slot = (await this.lastReviewSeq(proposalId)) + 1;
      // A precondition, not part of the request: a stored result is replayed above whatever has happened since.
      if (mutation.expectedReviewSeq !== undefined && mutation.expectedReviewSeq !== slot - 1) {
        throw new ConflictError("the review changed since it was loaded", "REVIEW_CHANGED", { reviewSeq: slot - 1 });
      }
      const head = await this.ensureBaseline();
      const state: ReviewState = {
        head,
        proposal: await this.requireProposal(proposalId),
        operations: await this.loadOperations(proposalId),
        reviewLogId: this.newId(),
        ts: this.timestamp(),
        session: await this.getActiveSession(),
      };
      const planned = await plan(state);
      if (planned.statements.length === 0) return { result: planned.result, replayed: false };
      if (planned.revisionId || planned.pinsHead) committingSeq = head.seq + 1;
      if (this.beforeDecisionCommit) await this.beforeDecisionCommit();
      await this.db.batch([
        ...planned.statements,
        this.reviewLogStmt({
          id: state.reviewLogId,
          proposalId,
          seq: slot,
          action,
          key: key ?? null,
          requestHash,
          result: planned.result,
          revisionId: planned.revisionId ?? null,
          ts: state.ts,
        }),
      ]);
      return { result: planned.result, replayed: false };
    } catch (err) {
      const winner = await replay();
      if (winner) return winner;
      if (err instanceof ConflictError && err.code === "REVIEW_CHANGED") throw err;
      if (slot !== null && (await this.lastReviewSeq(proposalId)) >= slot) await this.reviewConflict(proposalId, slot);
      if (committingSeq !== null && isUniqueConstraintError(err) && (await this.ensureBaseline()).seq >= committingSeq) {
        throw new ConflictError("graph head moved concurrently; refresh and re-review", "HEAD_MOVED", { expectedHead: committingSeq - 1 });
      }
      throw err;
    }
  }

  private assertOpen(proposal: Proposal): void {
    if (proposal.status !== "open") throw new ValidationError(`proposal is already ${proposal.status}`);
  }

  private requireActiveOp(operations: readonly PatchOperation[], opId: string, proposalId: string): PatchOperation {
    const op = operations.find((o) => o.id === opId);
    if (!op) throw new NotFoundError(`operation ${opId} not found in proposal ${proposalId}`);
    if (!isActive(op)) {
      throw new ConflictError(`operation ${opId} is already ${op.status}`, "ALREADY_DECIDED", {
        opId,
        status: op.status,
        reviewLogId: op.decision?.reviewLogId ?? null,
      });
    }
    return op;
  }

  private rejectOpStmts(op: PatchOperation, proposalId: string, decision: OpDecision): SqlStatement[] {
    const statements: SqlStatement[] = [
      {
        sql: `UPDATE proposal_operations SET status = 'rejected', conflict = NULL, decision = ? WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'conflict')`,
        params: [JSON.stringify(decision), op.id, this.ws],
      },
    ];
    if (op.op.kind === "attach_source") {
      statements.push({
        sql: `DELETE FROM node_source_anchors WHERE id = ? AND workspace_id = ? AND proposal_id = ?`,
        params: [op.op.anchorId, this.ws, proposalId],
      });
    }
    return statements;
  }

  async decideOperations(proposalId: string, input: DecideOperationsInput): Promise<DecideOperationsResult> {
    const request = {
      accept: input.accept ?? null,
      reject: input.reject ?? null,
      includeDependencies: Boolean(input.includeDependencies),
      reason: input.reason ?? null,
      confirmMergeConflicts: input.confirmMergeConflicts ?? null,
    };
    const { result, replayed } = await this.reviewMutation(
      { proposalId, action: "decide", key: input.idempotencyKey, expectedReviewSeq: input.expectedReviewSeq, request },
      (state) => this.planDecision(state, input),
    );
    return replayed ? { ...result, replayed: true } : result;
  }

  private async planDecision(state: ReviewState, choice: DecideOperationsInput): Promise<ReviewPlan<DecideOperationsResult>> {
    const { head, proposal, operations: allOps, reviewLogId, ts, session } = state;
    const proposalId = proposal.id;
    const reviewBase = proposal.reviewBaseRevisionSeq ?? proposal.baseRevisionSeq ?? 0;
    const rejectIds = [...new Set(choice.reject ?? [])];
    const rejectSet = new Set(rejectIds);
    let acceptIds = Array.isArray(choice.accept) ? [...new Set(choice.accept)] : [];
    for (const opId of [...acceptIds, ...rejectIds]) this.requireActiveOp(allOps, opId, proposalId);
    this.assertOpen(proposal);
    for (const opId of acceptIds) {
      if (rejectSet.has(opId)) throw new ValidationError(`operation ${opId} cannot be both accepted and rejected`);
    }
    if (choice.accept === "all") {
      // "all" never picks up a conflict: committing one takes an explicit re-selection (§4.5).
      const unavailable = new Set([...rejectIds, ...allOps.filter((o) => o.status === "rejected" || o.status === "conflict").map((o) => o.id)]);
      const blocked = new Set(findDependentOps(allOps, unavailable));
      acceptIds = allOps.filter((o) => o.status === "pending" && !rejectSet.has(o.id) && !blocked.has(o.id)).map((o) => o.id);
    }
    if (acceptIds.length === 0 && rejectIds.length === 0) {
      const held = allOps.filter((o) => o.status === "conflict");
      if (held.length > 0) {
        throw new ConflictError("the remaining operations are in conflict; select them explicitly after review", "STALE_CONFLICT", {
          head: head.seq,
          reviewBase,
          conflicts: held.map((o) => o.conflict),
        });
      }
      throw new ValidationError("select at least one operation to accept or reject");
    }

    const rejectedDependents = rejectIds.length > 0 ? findDependentOps(allOps, rejectSet) : [];
    const decided = (op: PatchOperation, reason?: string): OpDecision => ({
      ...(op.decision ?? {}),
      at: ts,
      reviewLogId,
      ...(reason ? { reason } : {}),
    });
    const rejectStatements = allOps
      .filter((o) => rejectSet.has(o.id))
      .flatMap((o) => this.rejectOpStmts(o, proposalId, decided(o, choice.reason)));

    // Reject-only: no revision (§4.4 step 7)
    if (acceptIds.length === 0) {
      const remaining = allOps.filter((o) => isActive(o) && !rejectSet.has(o.id));
      const status: Proposal["status"] =
        remaining.length > 0 ? "open" : allOps.some((o) => o.status === "accepted") ? "accepted" : "discarded";
      const next: Proposal = {
        ...proposal,
        status,
        resolvedAt: status === "open" ? null : ts,
        mergeCandidates: status === "open" ? proposal.mergeCandidates : [],
      };
      return {
        result: { proposal: next, revision: null, rebased: false, replayed: false, rejectedDependents },
        statements: [
          ...rejectStatements,
          {
            sql: `UPDATE proposals SET status = ?, resolved_at = ?, merge_candidates = ? WHERE id = ?`,
            params: [status, next.resolvedAt, JSON.stringify(next.mergeCandidates), proposalId],
          },
          this.event(session, "human", status === "discarded" ? "discarded" : "updated", "proposal", proposalId, proposal, next, ts),
        ],
      };
    }

    // Dependency closure check (§4.2); an op rejected in this same request cannot satisfy a dependency.
    const asDecided = allOps.map((o) => (rejectSet.has(o.id) ? { ...o, status: "rejected" as const } : o));
    const dependencies = checkSelectionDependencies(asDecided, acceptIds, Boolean(choice.includeDependencies));
    if (!dependencies.ok) {
      throw new UnprocessableError("selected operations require unmet dependencies", "DEPENDENCY_REQUIRED", { missing: dependencies.missing });
    }
    const acceptSet = new Set(dependencies.resolvedIds);
    const selected = allOps.filter((o) => acceptSet.has(o.id));

    const context = await this.loadReviewContext(proposal, head);
    const { conflicts, invalid } = detectConflicts({ ...context, selected, allOps: asDecided, reviewBaseSeq: reviewBase, headSeq: head.seq });
    if (invalid.length > 0) throw new UnprocessableError(invalid[0]!.message, invalid[0]!.code, { errors: invalid });
    conflicts.push(...this.duplicateOfAccepted(proposal, selected, context, head.seq));
    if (conflicts.length > 0) {
      throw new ConflictError("proposal conflicts with newer revisions", "STALE_CONFLICT", { head: head.seq, reviewBase, conflicts });
    }

    const allResolved = !allOps.some((o) => isActive(o) && !acceptSet.has(o.id) && !rejectSet.has(o.id));
    const confirmations = new Map<string, MergeConflictConfirmation>();
    for (const confirmation of choice.confirmMergeConflicts ?? []) {
      if (!confirmation.opId) throw new ValidationError("a merge confirmation on a decision must name its opId");
      confirmations.set(confirmation.opId, confirmation);
    }
    const acceptStatements = (revisionId: string | null): SqlStatement[] =>
      selected.map((op) => {
        const confirmation = confirmations.get(op.id);
        return {
          sql: `UPDATE proposal_operations SET status = 'accepted', conflict = NULL, decision = ?, committed_revision_id = ? WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'conflict')`,
          params: [JSON.stringify({ ...decided(op), ...(confirmation ? { attributionConfirmation: confirmation } : {}) }), revisionId, op.id, this.ws],
        };
      });
    const resolve = (promotedNodeIds: readonly string[], revisionId: string | null) => {
      const promoted = new Set(promotedNodeIds);
      const candidates = allResolved ? [] : proposal.mergeCandidates.filter((c) => !promoted.has(c.proposedNodeId));
      const next: Proposal = allResolved
        ? { ...proposal, status: "accepted", resolvedAt: ts, mergeCandidates: [] }
        : { ...proposal, mergeCandidates: candidates };
      return {
        next,
        update: {
          sql: `UPDATE proposals SET status = ?, resolved_at = ?, merge_candidates = ? WHERE id = ?`,
          params: [next.status, next.resolvedAt, JSON.stringify(candidates), proposalId],
        } satisfies SqlStatement,
        event: this.event(session, "human", allResolved ? "accepted" : "updated", "proposal", proposalId, proposal, next, ts, revisionId),
      };
    };
    const included = {
      ...(dependencies.includedDependencies.length > 0 ? { includedDependencies: dependencies.includedDependencies } : {}),
      ...(rejectedDependents.length > 0 ? { rejectedDependents } : {}),
    };

    // Apply in memory with the same pure function the preview uses (§4.4 step 5)
    const nextSeq = head.seq + 1;
    const revId = this.newId();
    const applied = applyPatch(context.graph, selected, context.draftNodes, context.draftEdges, {
      ts,
      revisionId: revId,
      revisionSeq: nextSeq,
      newId: () => this.newId(),
      anchors: context.anchors,
      confirmations,
    });
    if (applied.violations.length > 0) {
      throw new UnprocessableError(applied.violations[0]!.message, applied.violations[0]!.code, { errors: applied.violations });
    }
    if (applied.attributionConflicts.length > 0) {
      throw new ConflictError("merging across perspectives needs your confirmation", "ATTRIBUTION_CONFLICT", { pairs: applied.attributionConflicts });
    }
    if (applied.changes.length === 0) {
      const { next, update, event } = resolve([], null);
      return {
        pinsHead: true,
        statements: [this.assertHeadStmt(head.seq), ...acceptStatements(null), ...rejectStatements, update, event],
        result: { proposal: next, revision: null, rebased: false, replayed: false, ...included },
      };
    }
    const summary = computeGraphDiff({
      from: toRevisionRef(head),
      to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
      label: `Rev ${nextSeq}`,
      stateAtFrom: context.graph,
      anchorsAtFrom: context.anchors,
      changes: applied.changes,
    }).summary;

    const statements: SqlStatement[] = [
      this.insertGraphRevisionStmt({ id: revId, head, kind: "proposal", session, summary, ts, proposalId, reviewBaseSeq: reviewBase, reviewLogId }),
      ...applied.changes.map((ch) => this.insertRevisionChangeStmt(ch)),
    ];
    // One or more statements per chunk keeps every statement under D1's 100 bound parameters.
    const forChunks = (ids: Iterable<string>, build: (marks: string, chunk: string[]) => SqlStatement) => {
      for (const chunk of chunkArray([...ids], 40)) statements.push(build(chunk.map(() => "?").join(", "), chunk));
    };

    forChunks(applied.promotedNodeIds, (marks, chunk) => ({ sql: `UPDATE frontiers SET approved_by_human = 1 WHERE node_id IN (${marks})`, params: chunk }));
    forChunks(applied.promotedNodeIds, (marks, chunk) => ({
      sql: `UPDATE nodes SET proposal_id = NULL, approved_by_human = 1, approved_at = ? WHERE proposal_id = ? AND workspace_id = ? AND id IN (${marks})`,
      params: [ts, proposalId, this.ws, ...chunk],
    }));
    forChunks(applied.promotedEdgeIds, (marks, chunk) => ({
      sql: `UPDATE edges SET proposal_id = NULL, approved_by_human = 1, approved_at = ? WHERE proposal_id = ? AND workspace_id = ? AND id IN (${marks})`,
      params: [ts, proposalId, this.ws, ...chunk],
    }));

    for (const node of applied.updatedNodes.values()) {
      statements.push({
        sql: `UPDATE nodes SET type = ?, title = ?, body = ?, status = ?, stop_note = ?, confidence = ?, domain = ?,
              source_refs = ?, claim_origin = ?, claim_speaker = ?, claim_evidence = ?, claim_basis = ?, provenance = ?, authorship = ?, updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
        params: [
          node.type,
          node.title,
          node.body,
          node.status,
          node.stopNote,
          node.confidence,
          node.domain,
          JSON.stringify(node.sourceRefs),
          node.claimAttribution.origin,
          node.claimAttribution.speaker,
          node.claimAttribution.evidence,
          claimBasisOf(node.claimAttribution),
          JSON.stringify(node.provenance),
          node.authorship,
          ts,
          node.id,
          this.ws,
        ],
      });
    }
    for (const edge of applied.updatedEdges.values()) {
      statements.push({
        sql: `UPDATE edges SET source_node_id = ?, target_node_id = ?, type = ? WHERE id = ? AND workspace_id = ?`,
        params: [edge.sourceId, edge.targetId, edge.type, edge.id, this.ws],
      });
    }
    forChunks(applied.deletedEdgeIds, (marks, chunk) => ({ sql: `DELETE FROM edges WHERE workspace_id = ? AND id IN (${marks})`, params: [this.ws, ...chunk] }));
    // Draft edges still hanging off a node that goes away would break the foreign key; their ops turn into conflicts.
    forChunks(applied.deletedNodeIds, (marks, chunk) => ({
      sql: `DELETE FROM edges WHERE workspace_id = ? AND proposal_id IS NOT NULL AND (source_node_id IN (${marks}) OR target_node_id IN (${marks}))`,
      params: [this.ws, ...chunk, ...chunk],
    }));
    forChunks(applied.deletedFrontierNodeIds, (marks, chunk) => ({ sql: `DELETE FROM frontiers WHERE node_id IN (${marks})`, params: chunk }));

    for (const [nodeId, f] of applied.upsertedFrontiers) {
      statements.push({
        sql: `INSERT INTO frontiers (node_id, workspace_id, potential, uncertainty, next_action, blocked_by, reopen_condition,
                authorship, generation_type, approved_by_human, last_explored_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (node_id) DO UPDATE SET potential = excluded.potential, uncertainty = excluded.uncertainty,
                next_action = excluded.next_action, blocked_by = excluded.blocked_by,
                reopen_condition = excluded.reopen_condition, last_explored_at = excluded.last_explored_at, approved_by_human = 1`,
        params: [nodeId, this.ws, f.potential, f.uncertainty, f.nextAction, f.blockedBy, f.reopenCondition, f.authorship, f.generationType, f.approvedByHuman ? 1 : 0, f.lastExploredAt, ts],
      });
    }
    forChunks(applied.deletedNodeIds, (marks, chunk) => ({ sql: `DELETE FROM nodes WHERE workspace_id = ? AND id IN (${marks})`, params: [this.ws, ...chunk] }));

    for (const anchor of applied.anchorsAdded) {
      statements.push(
        { sql: `DELETE FROM node_source_anchors WHERE id = ? AND workspace_id = ? AND proposal_id = ?`, params: [anchor.id, this.ws, proposalId] },
        this.insertAnchorStmt(anchor),
      );
    }
    for (const anchor of applied.anchorsUpdated) {
      statements.push({ sql: `UPDATE node_source_anchors SET node_id = ? WHERE id = ? AND workspace_id = ?`, params: [anchor.nodeId, anchor.id, this.ws] });
    }
    for (const anchor of applied.anchorsDeleted) {
      statements.push({ sql: `DELETE FROM node_source_anchors WHERE id = ? AND workspace_id = ?`, params: [anchor.id, this.ws] });
    }
    forChunks(applied.deletedNodeIds, (marks, chunk) => ({
      sql: `DELETE FROM node_source_anchors WHERE workspace_id = ? AND proposal_id IS NOT NULL AND node_id IN (${marks})`,
      params: [this.ws, ...chunk],
    }));

    for (const nr of applied.nodeRevisions) {
      const prevId = await this.latestRevisionId(nr.node.id);
      statements.push(this.revision(nr.node, nr.actorType, { generationType: "human" }, session, prevId, ts));
    }

    statements.push(...acceptStatements(revId), ...rejectStatements);
    const acceptedSoFar = allOps.filter((o) => o.status === "accepted").length + selected.length;
    statements.push(...this.commitMarkerStmt(proposal, ts, { revisionSeq: nextSeq, summary, accepted: acceptedSoFar, total: allOps.length }, revId));
    const { next, update, event } = resolve(applied.promotedNodeIds, revId);
    statements.push(update);
    for (const ev of applied.events) {
      statements.push(this.event(session, ev.actorType, ev.eventType, ev.entityType, ev.entityId, ev.before, ev.after, ts, revId));
    }
    statements.push(event);

    return {
      revisionId: revId,
      statements,
      result: {
        proposal: next,
        revision: {
          id: revId,
          seq: nextSeq,
          parentSeq: head.seq,
          reviewBaseSeq: reviewBase,
          kind: "proposal",
          actorType: "human",
          proposalId,
          sessionId: session?.id ?? null,
          historyComplete: true,
          summary,
          createdAt: monotonicTimestamp(ts, head.createdAt),
        },
        rebased: head.seq > reviewBase,
        replayed: false,
        ...included,
      },
    };
  }

  async editOperation(proposalId: string, opId: string, input: EditOperationInput): Promise<PatchOperation> {
    const request = { opId, node: input.node ?? null, edge: input.edge ?? null, op: input.op ?? null };
    const { result } = await this.reviewMutation(
      { proposalId, action: "edit", key: input.idempotencyKey, expectedReviewSeq: input.expectedReviewSeq, request },
      (state) => this.planEdit(state, opId, input),
    );
    return result;
  }

  private async planEdit(state: ReviewState, opId: string, input: EditOperationInput): Promise<ReviewPlan<PatchOperation>> {
    const { head, proposal, operations: allOps, reviewLogId, ts, session } = state;
    const target = this.requireActiveOp(allOps, opId, proposal.id);
    this.assertOpen(proposal);
    const { graph, draftNodes, draftEdges, validSourceIds } = await this.loadReviewContext(proposal, head);
    const statements: SqlStatement[] = [];
    let updatedOp: PatchOp = structuredClone(target.op);
    let editedFrom: unknown = structuredClone(target.op);
    let dependsOn = target.dependsOn;

    if (target.op.kind === "add_node" && input.node) {
      const draft = draftNodes.get(target.op.nodeId);
      if (!draft) throw new NotFoundError(`draft node ${target.op.nodeId} not found`);
      editedFrom = {
        type: draft.type,
        title: draft.title,
        body: draft.body,
        status: draft.status,
        stopNote: draft.stopNote,
        confidence: draft.confidence,
        domain: draft.domain,
        claimAttribution: draft.claimAttribution,
      };
      const violation = attributionViolation(draft.provenance.generationType, input.node.claimAttribution);
      if (violation) {
        throw new UnprocessableError(`edited operation is invalid: ${violation}`, "ATTRIBUTION_NOT_ALLOWED", { nodeId: draft.id });
      }
      const sanitized = input.node.claimAttribution
        ? sanitizeClaimAttribution(input.node.claimAttribution, draft.provenance.generationType)
        : draft.claimAttribution;
      // A reviewer who changes the perspective has decided it, so it is no longer something an importer derived.
      const attributionChanged =
        sanitized.origin !== draft.claimAttribution.origin || sanitized.speaker !== draft.claimAttribution.speaker;
      const editedAttribution: ClaimAttribution = attributionChanged
        ? { ...sanitized, basis: "human" }
        : { ...sanitized, ...(draft.claimAttribution.basis ? { basis: draft.claimAttribution.basis } : {}) };
      const nextNode: ExplorationNode = {
        ...draft,
        ...(input.node.type !== undefined ? { type: input.node.type } : {}),
        ...(input.node.title !== undefined ? { title: input.node.title.trim() } : {}),
        ...(input.node.body !== undefined ? { body: input.node.body } : {}),
        ...(input.node.status !== undefined ? { status: input.node.status } : {}),
        ...(input.node.stopNote !== undefined ? { stopNote: input.node.stopNote } : {}),
        ...(input.node.confidence !== undefined ? { confidence: input.node.confidence } : {}),
        ...(input.node.domain !== undefined ? { domain: input.node.domain.trim() } : {}),
        ...(input.node.claimAttribution !== undefined ? { claimAttribution: editedAttribution } : {}),
        updatedAt: ts,
      };
      const textChanged = nextNode.title !== draft.title || nextNode.body !== draft.body;
      if (textChanged && draft.authorship === "ai") nextNode.authorship = "mixed";
      draftNodes.set(nextNode.id, nextNode);
      statements.push({
        sql: `UPDATE nodes SET type = ?, title = ?, body = ?, status = ?, stop_note = ?, confidence = ?, domain = ?,
              claim_origin = ?, claim_speaker = ?, claim_evidence = ?, claim_basis = ?, authorship = ?, updated_at = ?
              WHERE id = ? AND workspace_id = ? AND proposal_id = ?`,
        params: [
          nextNode.type,
          nextNode.title,
          nextNode.body,
          nextNode.status,
          nextNode.stopNote,
          nextNode.confidence,
          nextNode.domain,
          nextNode.claimAttribution.origin,
          nextNode.claimAttribution.speaker,
          nextNode.claimAttribution.evidence,
          claimBasisOf(nextNode.claimAttribution),
          nextNode.authorship,
          ts,
          nextNode.id,
          this.ws,
          proposal.id,
        ],
      });
    } else if (target.op.kind === "add_edge" && input.edge) {
      const draft = draftEdges.get(target.op.edgeId);
      if (!draft) throw new NotFoundError(`draft edge ${target.op.edgeId} not found`);
      editedFrom = { sourceId: draft.sourceId, targetId: draft.targetId, type: draft.type };
      const nextEdge: ExplorationEdge = {
        ...draft,
        type: input.edge.type ?? draft.type,
        sourceId: input.edge.sourceId ?? draft.sourceId,
        targetId: input.edge.targetId ?? draft.targetId,
      };
      draftEdges.set(nextEdge.id, nextEdge);
      const endpointOps = allOps.filter(
        (o) => o.op.kind === "add_node" && (o.op.nodeId === nextEdge.sourceId || o.op.nodeId === nextEdge.targetId),
      );
      const otherDeps = dependsOn.filter((id) => allOps.find((o) => o.id === id)?.op.kind !== "add_node");
      dependsOn = [...otherDeps, ...endpointOps.map((o) => o.id)];
      // Endpoints are a foreign key: only point the draft row at nodes that exist.
      if ([nextEdge.sourceId, nextEdge.targetId].every((id) => draftNodes.has(id) || graph.nodes.some((n) => n.id === id))) {
        statements.push({
          sql: `UPDATE edges SET type = ?, source_node_id = ?, target_node_id = ? WHERE id = ? AND workspace_id = ? AND proposal_id = ?`,
          params: [nextEdge.type, nextEdge.sourceId, nextEdge.targetId, nextEdge.id, this.ws, proposal.id],
        });
      }
    } else if (input.op && target.op.kind !== "add_node" && target.op.kind !== "add_edge") {
      updatedOp = { ...target.op, ...input.op, kind: target.op.kind } as PatchOp;
      if (updatedOp.kind === "attach_source" && target.op.kind === "attach_source") {
        updatedOp = {
          ...updatedOp,
          anchorId: target.op.anchorId,
          claimAttribution: sanitizeClaimAttribution(updatedOp.claimAttribution, "import"),
        };
        statements.push(
          { sql: `DELETE FROM node_source_anchors WHERE id = ? AND workspace_id = ? AND proposal_id = ?`, params: [updatedOp.anchorId, this.ws, proposal.id] },
          this.insertAnchorStmt(
            {
              id: updatedOp.anchorId,
              nodeId: updatedOp.nodeId,
              sourceId: updatedOp.sourceId,
              anchor: updatedOp.anchor,
              claimAttribution: updatedOp.claimAttribution,
              revisionId: null,
              createdAt: target.createdAt,
            },
            proposal.id,
          ),
        );
      }
      // Re-capture expect against current head so an edited conflict op can commit cleanly
      updatedOp = recaptureExpect(updatedOp, graph);
    } else {
      throw new ValidationError(`nothing to edit: this operation is ${target.op.kind}`);
    }

    const updated: PatchOperation = {
      ...target,
      op: updatedOp,
      dependsOn,
      status: "pending",
      decision: { ...(target.decision ?? {}), at: ts, reviewLogId, editedFrom, reviewedSeq: head.seq },
      conflict: undefined,
    };
    const nextOps = allOps.map((o) => (o.id === opId ? updated : o));
    const errors = validatePatch(nextOps, graph, draftNodes, draftEdges, { validSourceIds, isHumanEdit: true }).errors.filter(
      (e) => e.opId === opId,
    );
    if (errors.length > 0) {
      throw new UnprocessableError(`edited operation is invalid: ${errors.map((e) => e.message).join("; ")}`, "INVALID_PATCH", { errors });
    }

    const { payload, expect } = serializePatchOp(updatedOp);
    statements.push(
      {
        sql: `UPDATE proposal_operations SET payload = ?, expect = ?, depends_on = ?, status = 'pending', conflict = NULL, decision = ?
              WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'conflict')`,
        params: [
          JSON.stringify({ ...(JSON.parse(payload) as object), ...draftContent(updatedOp, draftNodes, draftEdges) }),
          expect,
          JSON.stringify(dependsOn),
          JSON.stringify(updated.decision),
          opId,
          this.ws,
        ],
      },
      this.event(session, "human", "updated", "proposal", proposal.id, { opId, editedFrom }, { opId, op: updatedOp }, ts),
    );
    return { result: updated, statements };
  }

  async refreshProposal(proposalId: string, options: ReviewOptions = {}): Promise<RefreshProposalResult & { replayed?: boolean }> {
    const { result, replayed } = await this.reviewMutation(
      { proposalId, action: "refresh", key: options.idempotencyKey, expectedReviewSeq: options.expectedReviewSeq, request: {} },
      (state) => this.planRefresh(state),
    );
    return replayed ? { ...result, replayed: true } : result;
  }

  private async planRefresh(state: ReviewState): Promise<ReviewPlan<RefreshProposalResult>> {
    const { head, proposal, operations: allOps, ts, session } = state;
    this.assertOpen(proposal);
    const context = await this.loadReviewContext(proposal, head);
    const previous = proposal.reviewBaseRevisionSeq ?? proposal.baseRevisionSeq ?? 0;
    const found = [
      ...detectConflicts({ ...context, selected: allOps.filter(isActive), allOps, reviewBaseSeq: previous, headSeq: head.seq }).conflicts,
      ...this.duplicateOfAccepted(proposal, allOps, context, head.seq),
    ];

    const statements: SqlStatement[] = [];
    const conflicts: ConflictInfo[] = [];
    const operations = allOps.map((op): PatchOperation => {
      if (!isActive(op)) return op;
      const fresh = found.filter((c) => c.opId === op.id);
      // A conflict stays until a human edits or re-selects the op, however often the proposal is refreshed.
      const conflict = fresh[0] ?? (op.status === "conflict" ? op.conflict : undefined);
      conflicts.push(...(fresh.length > 0 ? fresh : conflict ? [conflict] : []));
      const refreshed = recaptureExpect(op.op, context.graph);
      const status = conflict ? "conflict" : "pending";
      // A confirmation only ever authorizes the exact perspectives the user was shown: once either side moved, it is
      // cleared (kept in history) and the op needs a fresh one.
      const staleConfirmation = op.decision?.attributionConfirmation && this.confirmationOutdated(op, context);
      const decision: OpDecision | null | undefined = staleConfirmation
        ? (() => {
            const { attributionConfirmation, ...rest } = op.decision!;
            return {
              ...rest,
              attributionConfirmationHistory: [...(rest.attributionConfirmationHistory ?? []), { ...attributionConfirmation!, clearedAt: ts }],
            };
          })()
        : op.decision;
      if (staleConfirmation) {
        statements.push({
          sql: `UPDATE proposal_operations SET decision = ? WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'conflict')`,
          params: [JSON.stringify(decision), op.id, this.ws],
        });
      }
      statements.push({
        sql: `UPDATE proposal_operations SET expect = ?, status = ?, conflict = ? WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'conflict')`,
        params: [serializePatchOp(refreshed).expect, status, conflict ? JSON.stringify(conflict) : null, op.id, this.ws],
      });
      return { ...op, op: refreshed, status, conflict, decision };
    });

    statements.push(
      { sql: `UPDATE proposals SET base_revision_seq = ?, review_base_revision_seq = ? WHERE id = ?`, params: [head.seq, head.seq, proposal.id] },
      this.event(session, "human", "updated", "proposal", proposal.id, { reviewBaseRevisionSeq: previous }, { reviewBaseRevisionSeq: head.seq }, ts),
    );
    return {
      statements,
      result: {
        proposal: { ...proposal, baseRevisionSeq: head.seq, reviewBaseRevisionSeq: head.seq },
        operations,
        head: head.seq,
        previousReviewBaseSeq: previous,
        conflicts,
      },
    };
  }

  async listKeptSeparate(nodeId: string): Promise<KeptSeparatePair[]> {
    const own = await this.db.first<{ id: string }>(`SELECT id FROM nodes WHERE workspace_id = ? AND id = ? AND proposal_id IS NULL`, [this.ws, nodeId]);
    if (!own) return [];
    const candidates = new Map<string, Omit<KeptSeparatePair, "otherTitle">>();
    const view = (v: unknown) => (v && typeof v === "object" ? (v as { origin: ClaimOrigin; speaker: string | null }) : null);
    // Keep separate is recorded in the review log; both nodes must be accepted now for a link to make sense.
    const kept = await this.db.all<{ proposal_id: string; result: string; created_at: string }>(
      `SELECT proposal_id, result, created_at FROM proposal_review_log
       WHERE workspace_id = ? AND json_extract(result, '$.decision') = 'keep'
         AND (json_extract(result, '$.proposedNodeId') = ? OR json_extract(result, '$.existingNodeId') = ?)
       ORDER BY created_at, seq`,
      [this.ws, nodeId, nodeId],
    );
    for (const row of kept) {
      const r = JSON.parse(row.result) as { proposedNodeId: string; existingNodeId: string; proposedAttribution?: unknown; existingAttribution?: unknown };
      const mine = r.proposedNodeId === nodeId;
      const other = mine ? r.existingNodeId : r.proposedNodeId;
      candidates.set(other, {
        otherNodeId: other,
        thisAttribution: view(mine ? r.proposedAttribution : r.existingAttribution),
        otherAttribution: view(mine ? r.existingAttribution : r.proposedAttribution),
        proposalId: row.proposal_id,
        keptAt: row.created_at,
      });
    }
    // A typed merge that was rejected leaves the same trace.
    const rejected = await this.db.all<{ proposal_id: string; payload: string; created_at: string }>(
      `SELECT o.proposal_id, o.payload, p.created_at FROM proposal_operations o JOIN proposals p ON p.id = o.proposal_id
       WHERE o.workspace_id = ? AND o.kind = 'merge_nodes' AND o.status = 'rejected'
         AND (json_extract(o.payload, '$.fromId') = ? OR json_extract(o.payload, '$.intoId') = ?)`,
      [this.ws, nodeId, nodeId],
    );
    for (const row of rejected) {
      const r = JSON.parse(row.payload) as { fromId: string; intoId: string };
      const other = r.fromId === nodeId ? r.intoId : r.fromId;
      if (!candidates.has(other)) {
        candidates.set(other, { otherNodeId: other, thisAttribution: null, otherAttribution: null, proposalId: row.proposal_id, keptAt: row.created_at });
      }
    }
    if (candidates.size === 0) return [];
    const ids = [...candidates.keys()];
    const accepted = await this.db.all<{ id: string; title: string }>(
      `SELECT id, title FROM nodes WHERE workspace_id = ? AND proposal_id IS NULL AND id IN (${ids.map(() => "?").join(",")})`,
      [this.ws, ...ids],
    );
    return accepted.map((n) => ({ ...candidates.get(n.id)!, otherTitle: n.title }));
  }

  /** True when the perspectives a stored confirmation was given for are no longer the current ones. */
  private confirmationOutdated(op: PatchOperation, context: ReviewContext): boolean {
    const confirmation = op.decision?.attributionConfirmation;
    if (!confirmation) return false;
    // Any perspective change of either node inside the review window clears it, even when a later change restored the
    // original value: the user confirmed a state they have not seen since.
    const sides = new Set([confirmation.fromId, confirmation.intoId]);
    const perspective = (value: unknown) => {
      const attribution = (value as { claimAttribution?: ClaimAttribution } | null | undefined)?.claimAttribution;
      return attribution ? `${attribution.origin}|${attribution.speaker ?? ""}` : null;
    };
    const movedInWindow = context.changes.some(
      (change) =>
        change.entityType === "node" &&
        sides.has(change.entityId) &&
        (change.changeKind === "merged" || change.changeKind === "deleted" || perspective(change.before) !== perspective(change.after)),
    );
    if (movedInWindow) return true;
    const nodes = new Map(context.graph.nodes.map((n) => [n.id, n]));
    let from: ClaimAttribution | undefined;
    let into: ClaimAttribution | undefined;
    if (op.op.kind === "attach_source") {
      from = op.op.claimAttribution;
      into = nodes.get(op.op.nodeId)?.claimAttribution;
    } else if (op.op.kind === "merge_nodes") {
      from = (nodes.get(op.op.fromId) ?? context.draftNodes.get(op.op.fromId))?.claimAttribution;
      into = nodes.get(op.op.intoId)?.claimAttribution;
    } else {
      return false;
    }
    if (!from || !into) return true;
    return !confirmationMatches(confirmation, { fromId: confirmation.fromId, intoId: confirmation.intoId, opId: confirmation.opId, from: perspectiveOf(from), into: perspectiveOf(into) });
  }

  async acceptProposal(
    id: string,
    nodeIds?: string[],
    options: ReviewOptions & { confirmMergeConflicts?: MergeConflictConfirmation[] } = {},
  ): Promise<Proposal & { replayed?: boolean }> {
    if (!(await this.hasRevisionSchema())) {
      return this.acceptProposalLegacy(id, nodeIds);
    }
    const requested = nodeIds === undefined ? "*" : [...new Set(nodeIds)].sort();
    if (requested.length === 0) throw new ValidationError("select at least one node to accept");
    // Derived from the request alone, so a retry after a lost response finds the stored result (§4.4). Accepting
    // again after seeing a newer review is a new request.
    const seen = options.expectedReviewSeq === undefined ? "" : `@${options.expectedReviewSeq}`;
    const key = options.idempotencyKey ?? `legacy-accept:${id}:${await sha256Hex(canonicalJson(requested))}${seen}`;
    const { result, replayed } = await this.reviewMutation(
      {
        proposalId: id,
        action: "decide",
        key,
        expectedReviewSeq: options.expectedReviewSeq,
        request: { legacy: "accept", nodeIds: requested, ...(options.confirmMergeConflicts ? { confirmMergeConflicts: options.confirmMergeConflicts } : {}) },
      },
      async (state) =>
        this.planDecision(state, {
          ...(await this.legacyAcceptSelection(state, requested)),
          ...(options.confirmMergeConflicts ? { confirmMergeConflicts: options.confirmMergeConflicts } : {}),
        }),
    );
    return { ...result.proposal, replayed };
  }

  /** Maps today's node selection onto op ids. Conflicts are included: pressing accept again re-selects them. */
  private async legacyAcceptSelection(state: ReviewState, requested: "*" | string[]): Promise<{ accept: string[]; reject?: string[] }> {
    const { proposal, operations } = state;
    if (requested === "*") {
      this.assertOpen(proposal);
      // A draft edge disappears with a deleted endpoint, so it is no longer part of "accept what I see".
      const { draftEdges } = await this.loadDraftMaps(proposal.id);
      const vanished = operations.filter((o) => isActive(o) && o.op.kind === "add_edge" && !draftEdges.has(o.op.edgeId)).map((o) => o.id);
      const rejected = new Set([...vanished, ...operations.filter((o) => o.status === "rejected").map((o) => o.id)]);
      const blocked = new Set(findDependentOps(operations, rejected));
      const accept = operations.filter((o) => isActive(o) && !rejected.has(o.id) && !blocked.has(o.id)).map((o) => o.id);
      return { accept, ...(vanished.length ? { reject: vanished } : {}) };
    }
    const wanted = new Set(requested);
    const nodeOps = operations.filter((o) => o.op.kind === "add_node" && wanted.has(o.op.nodeId));
    if (nodeOps.length === 0) throw new ValidationError("no matching draft nodes in proposal");

    // Plus add_edge ops whose endpoints are then both accepted (§6)
    const [graph, { draftEdges }] = await Promise.all([this.getGraph(), this.loadDraftMaps(proposal.id)]);
    const accepted = new Set([...graph.nodes.map((n) => n.id), ...wanted]);
    const edgeOps = operations.filter((o) => {
      if (!isActive(o) || o.op.kind !== "add_edge") return false;
      const edge = draftEdges.get(o.op.edgeId);
      return !!edge && accepted.has(edge.sourceId) && accepted.has(edge.targetId);
    });
    return { accept: [...nodeOps, ...edgeOps].map((o) => o.id) };
  }

  private async acceptProposalLegacy(id: string, nodeIds?: string[]): Promise<Proposal> {
    const proposal = await this.requireOpenProposal(id);
    const ts = this.timestamp();
    const session = await this.getActiveSession();

    if (nodeIds !== undefined) {
      const requested = [...new Set(nodeIds)];
      if (requested.length === 0) throw new ValidationError("select at least one node to accept");
      const draftRows = await this.db.all<{ id: string }>(`SELECT id FROM nodes WHERE proposal_id = ? AND workspace_id = ?`, [id, this.ws]);
      const draftSet = new Set(draftRows.map((r) => r.id));
      const accepting = requested.filter((nid) => draftSet.has(nid));
      if (accepting.length === 0) throw new ValidationError("no matching draft nodes in proposal");
      const acceptingSet = new Set(accepting);
      const allAccepted = acceptingSet.size === draftSet.size;
      const remainingCandidates = proposal.mergeCandidates.filter((c) => !acceptingSet.has(c.proposedNodeId));
      const nextProposal: Proposal = allAccepted
        ? { ...proposal, status: "accepted", resolvedAt: ts, mergeCandidates: [] }
        : { ...proposal, mergeCandidates: remainingCandidates };
      const statements: SqlStatement[] = [];
      for (const chunk of chunkArray(accepting)) {
        const marks = chunk.map(() => "?").join(", ");
        statements.push(
          { sql: `UPDATE frontiers SET approved_by_human = 1 WHERE node_id IN (${marks})`, params: chunk },
          {
            sql: `UPDATE nodes SET proposal_id = NULL, approved_by_human = 1, approved_at = ? WHERE proposal_id = ? AND workspace_id = ? AND id IN (${marks})`,
            params: [ts, id, this.ws, ...chunk],
          },
        );
      }
      statements.push(
        {
          sql: `UPDATE edges SET proposal_id = NULL, approved_by_human = 1, approved_at = ?
                WHERE proposal_id = ? AND workspace_id = ?
                  AND source_node_id IN (SELECT id FROM nodes WHERE workspace_id = ? AND proposal_id IS NULL)
                  AND target_node_id IN (SELECT id FROM nodes WHERE workspace_id = ? AND proposal_id IS NULL)`,
          params: [ts, id, this.ws, this.ws, this.ws],
        },
        allAccepted
          ? { sql: `UPDATE proposals SET status = 'accepted', resolved_at = ?, merge_candidates = '[]' WHERE id = ?`, params: [ts, id] }
          : { sql: `UPDATE proposals SET merge_candidates = ? WHERE id = ?`, params: [JSON.stringify(remainingCandidates), id] },
        this.event(session, "human", allAccepted ? "accepted" : "updated", "proposal", id, proposal, nextProposal, ts),
      );
      await this.db.batch(statements);
      return nextProposal;
    }

    const accepted: Proposal = { ...proposal, status: "accepted", resolvedAt: ts, mergeCandidates: [] };
    await this.db.batch([
      {
        sql: `UPDATE frontiers SET approved_by_human = 1 WHERE node_id IN (SELECT id FROM nodes WHERE proposal_id = ? AND workspace_id = ?)`,
        params: [id, this.ws],
      },
      { sql: `UPDATE edges SET proposal_id = NULL, approved_by_human = 1, approved_at = ? WHERE proposal_id = ? AND workspace_id = ?`, params: [ts, id, this.ws] },
      { sql: `UPDATE nodes SET proposal_id = NULL, approved_by_human = 1, approved_at = ? WHERE proposal_id = ? AND workspace_id = ?`, params: [ts, id, this.ws] },
      { sql: `UPDATE proposals SET status = 'accepted', resolved_at = ?, merge_candidates = '[]' WHERE id = ?`, params: [ts, id] },
      this.event(session, "human", "accepted", "proposal", id, proposal, accepted, ts),
    ]);
    return accepted;
  }

  async discardProposal(id: string, options: ReviewOptions = {}): Promise<Proposal & { replayed?: boolean }> {
    if (!(await this.hasRevisionSchema())) {
      const existing = await this.requireProposal(id);
      if (existing.status === "discarded") return existing;
      this.assertOpen(existing);
      const ts = this.timestamp();
      const session = await this.getActiveSession();
      const { statements, discarded } = this.discardStmts(existing, session, ts);
      await this.db.batch(statements);
      return discarded;
    }
    const key = options.idempotencyKey ?? `legacy-discard:${id}`;
    const { result, replayed } = await this.reviewMutation<Proposal>(
      { proposalId: id, action: "decide", key, expectedReviewSeq: options.expectedReviewSeq, request: { legacy: "discard" } },
      async ({ proposal, operations, reviewLogId, session, ts }) => {
        if (proposal.status === "discarded") return { result: proposal, statements: [] };
        this.assertOpen(proposal);
        const { statements, discarded } = this.discardStmts(proposal, session, ts);
        statements.push(
          { sql: `DELETE FROM node_source_anchors WHERE workspace_id = ? AND proposal_id = ?`, params: [this.ws, id] },
          ...operations
            .filter(isActive)
            .flatMap((o) => this.rejectOpStmts(o, id, { ...(o.decision ?? {}), at: ts, reviewLogId, reason: "proposal discarded" })),
        );
        return { result: discarded, statements };
      },
    );
    return { ...result, replayed };
  }

  private discardStmts(proposal: Proposal, session: ExplorationSession | null, ts: string) {
    const id = proposal.id;
    const discarded: Proposal = { ...proposal, status: "discarded", resolvedAt: ts, mergeCandidates: [] };
    const draftNodes = `SELECT id FROM nodes WHERE proposal_id = ? AND workspace_id = ?`;
    const statements: SqlStatement[] = [
      {
        sql: `DELETE FROM edges WHERE workspace_id = ? AND (proposal_id = ? OR source_node_id IN (${draftNodes}) OR target_node_id IN (${draftNodes}))`,
        params: [this.ws, id, id, this.ws, id, this.ws],
      },
      { sql: `DELETE FROM frontiers WHERE node_id IN (${draftNodes})`, params: [id, this.ws] },
      { sql: `DELETE FROM nodes WHERE proposal_id = ? AND workspace_id = ?`, params: [id, this.ws] },
      { sql: `UPDATE proposals SET status = 'discarded', resolved_at = ?, merge_candidates = '[]' WHERE id = ?`, params: [ts, id] },
      this.event(session, "human", "discarded", "proposal", id, proposal, discarded, ts),
    ];
    return { statements, discarded };
  }

  /**
   * Resolves a merge candidate WITHOUT touching any accepted rows (I2).
   * "merge" rewrites the draft `add_node` op into a pending `attach_source` op on `existingNodeId`
   * and re-points draft edges to `existingNodeId` so the accepted graph only changes upon approval.
   */
  async resolveMergeCandidate(
    proposalId: string,
    proposedNodeId: string,
    existingNodeId: string,
    decision: "merge" | "keep",
    options: ReviewOptions & { confirm?: MergeConflictConfirmation } = {},
  ): Promise<ProposalView> {
    await this.reviewMutation(
      {
        proposalId,
        action: "edit",
        key: options.idempotencyKey,
        expectedReviewSeq: options.expectedReviewSeq,
        request: { mergeCandidate: { proposedNodeId, existingNodeId, decision, confirm: options.confirm ?? null } },
      },
      (state) => this.planMergeCandidate(state, proposedNodeId, existingNodeId, decision, options.confirm),
    );
    return this.getProposal(proposalId);
  }

  private async planMergeCandidate(
    state: ReviewState,
    proposedNodeId: string,
    existingNodeId: string,
    decision: "merge" | "keep",
    confirm: MergeConflictConfirmation | undefined,
  ): Promise<ReviewPlan<MergeCandidateResult>> {
    const { head, proposal, operations: allOps, reviewLogId, ts, session } = state;
    const proposalId = proposal.id;
    this.assertOpen(proposal);
    const candidate = proposal.mergeCandidates.find((c) => c.proposedNodeId === proposedNodeId && c.existingNodeId === existingNodeId);
    if (!candidate) throw new NotFoundError("merge candidate not found");
    const remaining = proposal.mergeCandidates.filter((c) =>
      decision === "merge" ? c.proposedNodeId !== proposedNodeId : c !== candidate,
    );
    const candidatesStmt = { sql: `UPDATE proposals SET merge_candidates = ? WHERE id = ?`, params: [JSON.stringify(remaining), proposalId] };
    const { graph, draftNodes, draftEdges } = await this.loadReviewContext(proposal, head);
    const existing = graph.nodes.find((n) => n.id === existingNodeId);
    const proposedPerspective = draftNodes.has(proposedNodeId) ? perspectiveOf(draftNodes.get(proposedNodeId)!.claimAttribution) : null;
    const existingPerspective = existing ? perspectiveOf(existing.claimAttribution) : null;
    if (decision === "keep") {
      // The durable record Keep separate / Link as is derived from (S4).
      return {
        result: { decision, proposedNodeId, existingNodeId, proposedAttribution: proposedPerspective, existingAttribution: existingPerspective },
        statements: [candidatesStmt],
      };
    }

    const addNodeOp = allOps.find((o) => o.op.kind === "add_node" && o.op.nodeId === proposedNodeId);
    if (!addNodeOp) throw new NotFoundError(`draft node ${proposedNodeId} not found`);
    this.requireActiveOp(allOps, addNodeOp.id, proposalId);
    const draftNode = draftNodes.get(proposedNodeId);
    if (!draftNode) throw new NotFoundError(`draft node ${proposedNodeId} not found`);
    if (!existing) throw new NotFoundError(`node ${existingNodeId} not found`);
    // Attaching a claim of a different perspective is an explicit, recorded choice, never a silent merge.
    const conflictPair = { fromId: proposedNodeId, intoId: existingNodeId, from: perspectiveOf(draftNode.claimAttribution), into: perspectiveOf(existing.claimAttribution) };
    const conflicting = attributionConflict(conflictPair.from, conflictPair.into);
    if (conflicting && !confirmationMatches(confirm ? { ...confirm, opId: undefined } : undefined, conflictPair)) {
      throw new ConflictError("attaching a claim of a different perspective needs your confirmation", "ATTRIBUTION_CONFLICT", {
        pairs: [{ ...conflictPair, reason: confirm ? "stale" : "unconfirmed" }],
      });
    }

    const statements: SqlStatement[] = [];
    // Rewrite draft edges touching proposedNodeId -> existingNodeId (draft rows only, I2!)
    const edgeKeys = new Set(graph.edges.map(edgeKey));
    for (const e of draftEdges.values()) {
      if (e.sourceId !== proposedNodeId && e.targetId !== proposedNodeId) continue;
      const moved = {
        ...e,
        sourceId: e.sourceId === proposedNodeId ? existingNodeId : e.sourceId,
        targetId: e.targetId === proposedNodeId ? existingNodeId : e.targetId,
      };
      const edgeOp = allOps.find((o) => o.op.kind === "add_edge" && o.op.edgeId === e.id);
      if (moved.sourceId === moved.targetId || edgeKeys.has(edgeKey(moved))) {
        statements.push({ sql: `DELETE FROM edges WHERE id = ? AND proposal_id = ?`, params: [e.id, proposalId] });
        if (edgeOp && isActive(edgeOp)) {
          statements.push(
            ...this.rejectOpStmts(edgeOp, proposalId, { ...(edgeOp.decision ?? {}), at: ts, reviewLogId, reason: "redundant after merging the duplicate claim" }),
          );
        }
        continue;
      }
      edgeKeys.add(edgeKey(moved));
      statements.push({
        sql: `UPDATE edges SET source_node_id = ?, target_node_id = ? WHERE id = ? AND proposal_id = ?`,
        params: [moved.sourceId, moved.targetId, e.id, proposalId],
      });
      if (edgeOp && isActive(edgeOp)) {
        statements.push({
          sql: `UPDATE proposal_operations SET payload = ?, depends_on = ? WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'conflict')`,
          params: [
            JSON.stringify({ edgeId: e.id, edge: moved }),
            JSON.stringify(edgeOp.dependsOn.filter((d) => d !== addNodeOp.id)),
            edgeOp.id,
            this.ws,
          ],
        });
      }
    }

    // Rewrite the add_node op into a pending attach_source op on existingNodeId (accepted target untouched!)
    const anchorRow: NodeSourceAnchor = {
      id: this.newId(),
      nodeId: existingNodeId,
      sourceId: draftNode.provenance.sourceId ?? proposal.sourceId,
      anchor: draftNode.provenance.anchor ?? null,
      claimAttribution: draftNode.claimAttribution,
      revisionId: null,
      createdAt: ts,
    };
    const attachOp: PatchOp = {
      kind: "attach_source",
      anchorId: anchorRow.id,
      nodeId: existingNodeId,
      sourceId: anchorRow.sourceId,
      anchor: anchorRow.anchor,
      claimAttribution: anchorRow.claimAttribution,
    };
    const { payload, expect } = serializePatchOp(attachOp);
    const rewritten: OpDecision = {
      ...(addNodeOp.decision ?? {}),
      at: ts,
      reviewLogId,
      editedFrom: { kind: "add_node", nodeId: proposedNodeId },
      reviewedSeq: head.seq,
      // Bound to the rewritten op, so the commit check (and only it) can use it.
      ...(conflicting ? { attributionConfirmation: { ...conflictPair, opId: addNodeOp.id } } : {}),
    };
    statements.push(
      {
        sql: `UPDATE proposal_operations SET kind = 'attach_source', payload = ?, expect = ?, depends_on = '[]', status = 'pending', conflict = NULL, decision = ?
              WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'conflict')`,
        params: [payload, expect, JSON.stringify(rewritten), addNodeOp.id, this.ws],
      },
      this.insertAnchorStmt(anchorRow, proposalId),
      // Delete the draft node & its draft frontier (draft rows only, I2!)
      { sql: `DELETE FROM frontiers WHERE node_id = ?`, params: [proposedNodeId] },
      { sql: `DELETE FROM nodes WHERE id = ? AND proposal_id = ? AND workspace_id = ?`, params: [proposedNodeId, proposalId, this.ws] },
      candidatesStmt,
      this.event(session, "human", "updated", "proposal", proposalId, { proposedNodeId }, { mergedInto: existingNodeId }, ts),
    );
    return { result: { decision }, statements };
  }

  // ==================== Historical Comparison & Cursors (#6) ====================

  /**
   * Read-only: the latest revision seq, or null when no revision row exists yet. Unlike `getHead` this never creates the
   * baseline revision or the last-seen cursor, so a read-only caller (Ask) leaves the workspace exactly as it found it.
   * `empty` says whether the accepted graph has no nodes or edges at all.
   */
  async peekHead(): Promise<{ seq: number | null; empty: boolean }> {
    const row = await this.db.first<{ seq: number }>(`SELECT seq FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`, [this.ws]);
    if (row) return { seq: row.seq, empty: false };
    const [node, edge] = await Promise.all([
      this.db.first<{ id: string }>(`SELECT id FROM nodes WHERE workspace_id = ? AND proposal_id IS NULL LIMIT 1`, [this.ws]),
      this.db.first<{ id: string }>(`SELECT id FROM edges WHERE workspace_id = ? AND proposal_id IS NULL LIMIT 1`, [this.ws]),
    ]);
    return { seq: null, empty: node === null && edge === null };
  }

  async getHead(): Promise<{ seq: number; revision: GraphRevision }> {
    const revision = await this.ensureBaseline();
    return { seq: revision.seq, revision };
  }

  async peekHistory(proposalId?: string): Promise<{ baselined: boolean; proposalExists: boolean; proposalBackfilled: boolean }> {
    const baselined =
      (await this.hasRevisionSchema()) &&
      (await this.db.first<{ id: string }>(`SELECT id FROM graph_revisions WHERE workspace_id = ? LIMIT 1`, [this.ws])) !== null;
    if (proposalId === undefined) return { baselined, proposalExists: true, proposalBackfilled: true };
    const proposal = await this.db.first<{ status: string; base_revision_seq: number | null }>(
      `SELECT status, base_revision_seq FROM proposals WHERE workspace_id = ? AND id = ?`,
      [this.ws, proposalId],
    );
    if (!proposal) return { baselined, proposalExists: false, proposalBackfilled: true };
    // Same condition ensureProposalOperations uses to decide whether a legacy draft still has to be backfilled.
    if (!baselined || proposal.base_revision_seq !== null || proposal.status !== "open") return { baselined, proposalExists: true, proposalBackfilled: true };
    const ops = await this.db.first<{ id: string }>(`SELECT id FROM proposal_operations WHERE workspace_id = ? AND proposal_id = ? LIMIT 1`, [this.ws, proposalId]);
    return { baselined, proposalExists: true, proposalBackfilled: ops !== null };
  }

  async getLiveSnapshot(): Promise<Graph & { anchors: NodeSourceAnchor[] }> {
    const [graph, anchors] = await Promise.all([this.getGraph(), this.loadAcceptedAnchors()]);
    return { ...graph, anchors };
  }

  async listGraphRevisions(opts: { beforeSeq?: number; limit?: number } = {}): Promise<GraphRevision[]> {
    await this.ensureBaseline();
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows =
      opts.beforeSeq != null
        ? await this.db.all<GraphRevisionRow>(
            `SELECT * FROM graph_revisions WHERE workspace_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
            [this.ws, opts.beforeSeq, limit],
          )
        : await this.db.all<GraphRevisionRow>(
            `SELECT * FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT ?`,
            [this.ws, limit],
          );
    return rows.map(toGraphRevision);
  }

  async getGraphRevision(seq: number): Promise<GraphRevisionDetail> {
    await this.ensureBaseline();
    const row = await this.db.first<GraphRevisionRow>(
      `SELECT * FROM graph_revisions WHERE workspace_id = ? AND seq = ?`,
      [this.ws, seq],
    );
    if (!row) throw new NotFoundError(`revision ${seq} not found`);
    const revision = toGraphRevision(row);
    const changeRows = await this.db.all<GraphRevisionChangeRow>(
      `SELECT c.*, r.seq AS revision_seq FROM graph_revision_changes c
       JOIN graph_revisions r ON r.id = c.revision_id
       WHERE c.workspace_id = ? AND c.revision_id = ? ORDER BY c.ord`,
      [this.ws, revision.id],
    );
    const changes = changeRows.map(toGraphRevisionChange);

    if (seq === 0) {
      const diff: GraphDiff = {
        from: toRevisionRef(revision),
        to: toRevisionRef(revision),
        historyComplete: revision.historyComplete,
        label: revision.label ?? baselineLabel(revision.createdAt, revision.historyComplete),
        summary: emptyDiffSummary(),
        totalSummary: emptyDiffSummary(),
        entries: [],
        page: { limit: 0, nextCursor: null, total: 0 },
      };
      return { revision, changes, diff };
    }

    const prevRev = await this.requireGraphRevision(seq - 1);
    const prev = await this.snapshotAt(seq - 1);
    const diff = computeGraphDiff({
      from: toRevisionRef(prevRev),
      to: toRevisionRef(revision),
      label: `Rev ${seq - 1} → ${seq}`,
      stateAtFrom: prev.graph,
      anchorsAtFrom: prev.anchors,
      history: prev.history,
      headNodeIds: await this.headNodeIds(),
      changes,
    });
    return { revision, changes, diff };
  }

  private async headNodeIds(): Promise<Set<string>> {
    return new Set((await this.getGraph()).nodes.map((node) => node.id));
  }

  async getGraphAt(seq: number): Promise<Graph & { anchors: NodeSourceAnchor[] }> {
    const { graph, anchors } = await this.snapshotAt(seq);
    return { ...graph, anchors };
  }

  /** Accepted graph and evidence anchors replayed from the change rows (§3.3). */
  private async snapshotAt(seq: number): Promise<{ graph: Graph; anchors: NodeSourceAnchor[]; history: SnapshotHistory }> {
    const head = await this.ensureBaseline();
    if (!Number.isInteger(seq) || seq < 0 || seq > head.seq) {
      throw new NotFoundError(`revision ${seq} not found`);
    }
    const rows = await this.db.all<GraphRevisionChangeRow>(
      `SELECT c.*, r.seq AS revision_seq
       FROM graph_revision_changes c
       JOIN graph_revisions r ON r.id = c.revision_id
       WHERE c.workspace_id = ? AND r.seq <= ?
       ORDER BY r.seq ASC, c.ord ASC`,
      [this.ws, seq],
    );
    const changes = rows.map(toGraphRevisionChange);
    return { graph: reconstructGraphFromChanges(changes), anchors: reconstructAnchorsFromChanges(changes), history: snapshotHistory(changes) };
  }

  async diffRevisions(from: number | "baseline" | "last_seen", to: number | "head", opts?: DiffProjection): Promise<GraphDiff> {
    const head = await this.ensureBaseline();
    // A page cursor carries the bounds of the first page, so `head` and `last_seen` cannot drift between pages.
    const pinned = opts?.cursor === undefined ? null : /^(\d+)\.\.(\d+)\|(.+)$/.exec(opts.cursor);
    if (opts?.cursor !== undefined && !pinned) throw new UnprocessableError("invalid page cursor", "INVALID_CURSOR");
    let fromSeq: number;
    if (from === "baseline") {
      fromSeq = 0;
    } else if (from === "last_seen") {
      const cursor = await this.getCursor("last_seen");
      fromSeq = cursor.revisionSeq;
    } else {
      fromSeq = from;
    }
    let toSeq = to === "head" ? head.seq : to;
    if (pinned) {
      fromSeq = Number(pinned[1]);
      toSeq = Number(pinned[2]);
    }

    if (!Number.isInteger(fromSeq) || fromSeq < 0 || fromSeq > head.seq) {
      throw new UnprocessableError(`unknown from revision ${fromSeq}`, "INVALID_REVISION");
    }
    if (!Number.isInteger(toSeq) || toSeq < 0 || toSeq > head.seq) {
      throw new UnprocessableError(`unknown to revision ${toSeq}`, "INVALID_REVISION");
    }
    if (fromSeq > toSeq) {
      throw new UnprocessableError(`from revision (${fromSeq}) cannot be greater than to revision (${toSeq})`, "INVALID_REVISION_RANGE");
    }

    const [fromRev, toRev, base, changes] = await Promise.all([
      this.requireGraphRevision(fromSeq),
      this.requireGraphRevision(toSeq),
      this.snapshotAt(fromSeq),
      fromSeq === toSeq ? Promise.resolve([]) : this.loadChangesInRange(fromSeq, toSeq),
    ]);

    let label: string;
    if (from === "last_seen") {
      label = fromRev.historyComplete
        ? `Since last seen (rev ${fromSeq} → ${toSeq})`
        : `Since baseline — snapshot taken ${fromRev.createdAt}; earlier history is not reconstructable (rev ${fromSeq} → ${toSeq})`;
    } else if (from === "baseline" || fromSeq === 0) {
      label = fromRev.historyComplete
        ? `Baseline → rev ${toSeq}`
        : `Baseline — snapshot taken ${fromRev.createdAt}; earlier history is not reconstructable (rev 0 → ${toSeq})`;
    } else {
      label = `Rev ${fromSeq} → ${toSeq}`;
    }

    const page = projectDiff(computeGraphDiff({
      from: toRevisionRef(fromRev),
      to: toRevisionRef(toRev),
      label,
      stateAtFrom: base.graph,
      anchorsAtFrom: base.anchors,
      history: base.history,
      headNodeIds: await this.headNodeIds(),
      changes,
    }), { ...opts, cursor: pinned?.[3] });
    const next = page.page.nextCursor;
    return next ? { ...page, page: { ...page.page, nextCursor: `${fromSeq}..${toSeq}|${next}` } } : page;
  }

  async resolveRevisionAt(time: string): Promise<TimeResolution> {
    const instant = parseInstant(time, "time");
    await this.ensureBaseline();
    const rows = await this.db.all<{ seq: number; created_at: string; history_complete: number }>(
      `SELECT seq, created_at, history_complete FROM graph_revisions WHERE workspace_id = ? ORDER BY seq ASC`,
      [this.ws],
    );
    return resolveRevisionAt(rows.map((r) => ({ seq: r.seq, createdAt: r.created_at, historyComplete: r.history_complete === 1 })), instant);
  }

  async resolveTimeRange(fromTime: string, toTime: string) {
    const from = parseInstant(fromTime, "fromTime");
    const to = parseInstant(toTime, "toTime");
    if (from > to) throw new UnprocessableError("fromTime cannot be later than toTime", "INVALID_TIME_RANGE");
    await this.ensureBaseline();
    const rows = await this.db.all<{ seq: number; created_at: string; history_complete: number }>(
      `SELECT seq, created_at, history_complete FROM graph_revisions WHERE workspace_id = ? ORDER BY seq ASC`,
      [this.ws],
    );
    return resolveTimeRange(rows.map((r) => ({ seq: r.seq, createdAt: r.created_at, historyComplete: r.history_complete === 1 })), from, to);
  }

  async getProposalDiff(id: string): Promise<ProposalDiff> {
    // Read before any content: a review landing meanwhile then fails `expectedReviewSeq` instead of passing it.
    const reviewLogSeq = (await this.hasRevisionSchema()) ? await this.lastReviewSeq(id) : 0;
    const rawProposal = await this.requireProposal(id);
    if ((rawProposal.inputBaseRevisionSeq ?? rawProposal.baseRevisionSeq) === null && rawProposal.status !== "open") {
      return { available: false, proposalId: id, reason: "pre_revision_input" };
    }

    const head = await this.ensureBaseline();
    const { proposal, operations: allOps } = await this.ensureProposalOperations(rawProposal);
    const baseSeq = proposal.inputBaseRevisionSeq ?? proposal.baseRevisionSeq ?? 0;
    const [baseRev, propRevRows] = await Promise.all([
      this.requireGraphRevision(baseSeq),
      this.db.all<GraphRevisionRow>(
        `SELECT * FROM graph_revisions WHERE workspace_id = ? AND proposal_id = ? ORDER BY seq ASC`,
        [this.ws, id],
      ),
    ]);

    const preview = this.buildDraftPreview({
      proposal,
      head,
      operations: allOps,
      context: await this.loadReviewContext(proposal, head),
      reviewLogSeq,
    });

    let committed: CommittedDiff;
    if (propRevRows.length === 0) {
      const empty = emptyDiffSummary();
      committed = {
        from: toRevisionRef(baseRev),
        to: toRevisionRef(baseRev),
        historyComplete: baseRev.historyComplete,
        label: `Input: ${proposal.sourceName} (base rev ${baseRev.seq})`,
        summary: empty,
        totalSummary: empty,
        entries: [],
        page: { limit: 0, nextCursor: null, total: 0 },
        segments: [],
        interleavedRevisionSeqs: [],
      };
    } else {
      const propRevs = propRevRows.map(toGraphRevision);
      const lastPropRev = propRevs[propRevs.length - 1]!;
      const revIds = propRevs.map((r) => r.id);
      const changeRows: GraphRevisionChangeRow[] = [];
      for (const chunk of chunkArray(revIds)) {
        const marks = chunk.map(() => "?").join(", ");
        const part = await this.db.all<GraphRevisionChangeRow>(
          `SELECT c.*, r.seq AS revision_seq FROM graph_revision_changes c
           JOIN graph_revisions r ON r.id = c.revision_id
           WHERE c.workspace_id = ? AND c.revision_id IN (${marks})
           ORDER BY r.seq ASC, c.ord ASC`,
          [this.ws, ...chunk],
        );
        changeRows.push(...part);
      }
      changeRows.sort((a, b) => (a.revision_seq ?? 0) - (b.revision_seq ?? 0) || a.ord - b.ord);
      const ownChanges = changeRows.map(toGraphRevisionChange);
      const ownIds = new Set(revIds);
      const foreign = (await this.loadChangesInRange(propRevs[0]!.seq - 1, head.seq)).filter((c) => !ownIds.has(c.revisionId));
      const segmentInputs = [];
      for (const rev of propRevs) {
        const before = await this.snapshotAt(rev.seq - 1);
        segmentInputs.push({
          revision: toRevisionRef(rev),
          changes: ownChanges.filter((c) => c.revisionId === rev.id),
          stateAtFrom: before.graph,
          anchorsAtFrom: before.anchors,
          history: before.history,
        });
      }
      committed = composeCommitted({
        from: toRevisionRef(baseRev),
        to: toRevisionRef(lastPropRev),
        label: `Input: ${proposal.sourceName} (rev ${baseSeq} → ${lastPropRev.seq})`,
        segments: segmentInputs,
        foreignChanges: foreign,
        headNodeIds: await this.headNodeIds(),
      });
    }

    const proposed = await this.buildProposedDiff(proposal);

    return {
      available: true,
      proposalId: id,
      status: proposal.status,
      inputBaseSeq: baseSeq,
      inputBaseKind: proposal.inputBaseKind ?? (baseRev.historyComplete ? "recorded" : "migrated_baseline"),
      reviewBaseSeq: proposal.reviewBaseRevisionSeq ?? proposal.baseRevisionSeq ?? baseRev.seq,
      headSeq: head.seq,
      resultRevisionSeqs: propRevRows.map((r) => r.seq),
      inputPatchHash: proposal.inputPatchHash ?? null,
      historyComplete: baseRev.historyComplete,
      proposed,
      pending: preview,
      base: toRevisionRef(baseRev),
      head: toRevisionRef(head),
      preview,
      committed,
    };
  }

  async getComparisonView(query: ComparisonQuery): Promise<ComparisonView | { available: false; reason: string }> {
    const spec = parseCompare(query.compare);
    // Assemble at one read point: if the head or the review log moves underneath us, start over.
    for (let attempt = 0; attempt < 3; attempt++) {
      const point = await this.readPoint(spec);
      const view = await this.assembleComparison(spec, query);
      if ((await this.readPoint(spec)) === point) return view;
    }
    throw new ConflictError("the graph kept changing while the comparison was read; retry", "HEAD_MOVED");
  }

  private async readPoint(spec: CompareSpec): Promise<string> {
    const head = await this.ensureBaseline();
    if (spec.kind !== "input") return `${head.seq}`;
    const row = await this.db.first<{ seq: number }>(
      `SELECT COALESCE(MAX(seq), -1) AS seq FROM proposal_review_log WHERE proposal_id = ?`,
      [spec.proposalId],
    );
    const ops = await this.db.all<{ status: string; payload: string }>(
      `SELECT status, payload FROM proposal_operations WHERE workspace_id = ? AND proposal_id = ? ORDER BY ord`,
      [this.ws, spec.proposalId],
    );
    return `${head.seq}:${row?.seq ?? -1}:${ops.map((op) => `${op.status}${op.payload}`).join("|")}`;
  }

  private async assembleComparison(spec: CompareSpec, query: ComparisonQuery): Promise<ComparisonView | { available: false; reason: string }> {
    const head = await this.ensureBaseline();
    if (spec.kind === "input") {
      const diff = await this.getProposalDiff(spec.proposalId);
      if (!diff.available) return diff;
      const seqs = new Set<number>([diff.inputBaseSeq, diff.headSeq, ...diff.resultRevisionSeqs]);
      if (query.segment !== undefined && diff.resultRevisionSeqs.includes(query.segment)) seqs.add(query.segment - 1);
      const graphs = new Map<number, Graph>();
      for (const seq of seqs) graphs.set(seq, await this.getGraphAt(seq));
      const proposal = await this.requireProposal(spec.proposalId);
      const [{ draftNodes, draftEdges }, { operations }] = await Promise.all([
        this.loadDraftMaps(spec.proposalId),
        this.ensureProposalOperations(proposal),
      ]);
      // Exactly the operations #6 previews: pending and not blocked.
      const blocked = new Set((diff.pending?.blocked ?? []).map((item) => item.opId));
      const effective = operations.filter((op) => op.status === "pending" && !blocked.has(op.id));
      const pendingAfter = applyPatch(graphs.get(diff.headSeq)!, effective, draftNodes, draftEdges, {
        ts: proposal.createdAt,
        revisionId: `preview:${spec.proposalId}`,
        revisionSeq: diff.headSeq + 1,
        assumeConfirmed: true,
        newId: () => this.newId(),
      }).nextGraph;
      const originalAfter = query.part === "original" ? (await this.projectOriginal(proposal)).applied.nextGraph : undefined;
      const view = assembleInputComparison({
        diff,
        graphs,
        pendingAfter,
        originalAfter,
        layer: query.layer,
        part: query.part,
        segment: query.segment,
      });
      return { ...view, inputReview: { seq: await this.lastReviewSeq(spec.proposalId), proposal: await this.getProposal(spec.proposalId) } };
    }
    const fromSeq = spec.kind === "revisions" ? spec.from : (query.from ?? (await this.getCursor("last_seen")).revisionSeq);
    const toSeq = spec.kind === "revisions" ? spec.to : (query.to ?? head.seq);
    // diffRevisions validates the bounds, so it has to run before the snapshots are read.
    const first = await this.diffRevisions(fromSeq, toSeq, { limit: 1000 });
    const entries = [...first.entries];
    for (let cursor = first.page.nextCursor; cursor; ) {
      const page = await this.diffRevisions(fromSeq, toSeq, { limit: 1000, cursor });
      entries.push(...page.entries);
      cursor = page.page.nextCursor;
    }
    const [before, after] = await Promise.all([this.getGraphAt(fromSeq), this.getGraphAt(toSeq)]);
    const label =
      spec.kind === "revisions"
        ? first.label
        : first.historyComplete
          ? `Since last seen (rev ${fromSeq} → ${toSeq})`
          : `Since last seen (rev ${fromSeq} → ${toSeq}) · earlier history is not reconstructable`;
    return assembleRevisionComparison({
      kind: spec.kind === "last_seen" ? "since-last-seen" : "revisions",
      fromSeq,
      toSeq,
      before,
      after,
      entries,
      totalSummary: first.totalSummary,
      historyComplete: first.historyComplete,
      label,
      headSeq: head.seq,
    });
  }

  async getCursor(name = "last_seen"): Promise<CursorStatus> {
    const head = await this.ensureBaseline();
    const row = await this.db.first<GraphCursorRow>(
      `SELECT * FROM graph_cursors WHERE workspace_id = ? AND name = ?`,
      [this.ws, name],
    );
    if (!row) {
      return { name, revisionSeq: 0, updatedAt: head.createdAt, head: head.seq };
    }
    return { name: row.name, revisionSeq: row.revision_seq, updatedAt: row.updated_at, head: head.seq };
  }

  async ackCursor(revisionSeq: number, name = "last_seen"): Promise<CursorStatus> {
    const head = await this.ensureBaseline();
    if (!Number.isInteger(revisionSeq) || revisionSeq < 0 || revisionSeq > head.seq) {
      throw new UnprocessableError(`revisionSeq ${revisionSeq} must be between 0 and head (${head.seq})`, "INVALID_CURSOR");
    }
    const current = await this.getCursor(name);
    if (revisionSeq < current.revisionSeq) {
      throw new UnprocessableError(
        `cannot move cursor ${name} backwards from ${current.revisionSeq} to ${revisionSeq}`,
        "CURSOR_BACKWARD",
      );
    }
    const ts = this.timestamp();
    await this.db.batch([
      {
        sql: `INSERT INTO graph_cursors (workspace_id, name, revision_seq, updated_at) VALUES (?, ?, ?, ?)
              ON CONFLICT (workspace_id, name) DO UPDATE SET revision_seq = excluded.revision_seq, updated_at = excluded.updated_at
                WHERE excluded.revision_seq >= graph_cursors.revision_seq`,
        params: [this.ws, name, revisionSeq, ts],
      },
    ]);
    const stored = await this.getCursor(name);
    if (stored.revisionSeq !== revisionSeq) {
      throw new UnprocessableError(`cannot move cursor ${name} backwards from ${stored.revisionSeq} to ${revisionSeq}`, "CURSOR_BACKWARD");
    }
    return stored;
  }

  // ==================== Map presentation store (#8) ====================

  private requireView(viewId: string): void {
    if (!KNOWN_VIEWS.includes(viewId)) throw new ValidationError(`viewId must be one of ${KNOWN_VIEWS.join(", ")}`);
  }

  /** The versions a snapshot token is bound to, read in one statement. A missing preview proposal is not found. */
  private async readStamp(proposalId: string | null): Promise<LayoutStamp> {
    const row = await this.db.first<{ version: number | null; head: number | null; review: number | null; status: string | null }>(
      `SELECT (SELECT version FROM map_layout_versions WHERE workspace_id = ? AND view_id = ?) AS version,
              (SELECT MAX(seq) FROM graph_revisions WHERE workspace_id = ?) AS head,
              (SELECT MAX(seq) FROM proposal_review_log WHERE proposal_id = ?) AS review,
              (SELECT status FROM proposals WHERE workspace_id = ? AND id = ?) AS status`,
      [this.ws, HYBRID_MAP, this.ws, proposalId, this.ws, proposalId],
    );
    if (proposalId !== null) {
      if (row?.status == null) throw new NotFoundError(`proposal ${proposalId} not found`);
      if (row.status !== "open") throw staleLayout(null, { reason: "proposal is no longer open" });
    }
    return { version: row?.version ?? 0, headSeq: row?.head ?? 0, proposalId, reviewSeq: proposalId === null ? 0 : (row?.review ?? 0) };
  }

  async getPlacements(query: PlacementQuery): Promise<PlacementPage> {
    this.requireView(query.viewId);
    await this.requireLayoutSchema();
    const proposalId = query.proposalId ?? null;
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 200), 1), 500);
    let stamp: LayoutStamp;
    let after = "";
    if (query.cursor) {
      const cursor = decodeCursor(query.cursor);
      const token = cursor && decodeToken(cursor.token);
      if (!cursor || !token) throw new ValidationError("cursor is not valid");
      if (token.workspaceId !== this.ws || token.viewId !== query.viewId || token.stamp.proposalId !== proposalId) {
        throw new UnprocessableError("cursor belongs to a different snapshot", "SNAPSHOT_MISMATCH");
      }
      stamp = token.stamp;
      after = cursor.after;
      if (!stampMatches(stamp, await this.readStamp(proposalId))) throw staleLayout(null, { reason: "snapshot changed" });
    } else {
      stamp = await this.readStamp(proposalId);
    }

    // Draft rows of other proposals are not part of this map; an unauthorized preview is simply not found above.
    const rows = await this.db.all<NodeRow>(
      `${NODE_SELECT} WHERE n.workspace_id = ? AND n.id > ? AND (n.proposal_id IS NULL OR n.proposal_id = ?) ORDER BY n.id LIMIT ?`,
      [this.ws, after, proposalId, limit + 1],
    );
    const pageRows = rows.slice(0, limit);
    const last = pageRows[pageRows.length - 1];
    // Only the placements of this page's cards: retained rows of removed nodes must not widen the read.
    const placements: Array<{ node_id: string; x: number | null; y: number | null; width: number | null; height: number | null; pinned: number }> = [];
    for (const chunk of chunkArray(pageRows.map((r) => r.id))) {
      placements.push(
        ...(await this.db.all<(typeof placements)[number]>(
          `SELECT node_id, x, y, width, height, pinned FROM map_placements
           WHERE workspace_id = ? AND view_id = ? AND node_id IN (${chunk.map(() => "?").join(", ")})`,
          [this.ws, query.viewId, ...chunk],
        )),
      );
    }
    const byId = new Map(placements.map((p) => [p.node_id, p]));
    // A version that moved while the page was read means the page may mix two states.
    if (!stampMatches(stamp, await this.readStamp(proposalId))) throw staleLayout(null, { reason: "snapshot changed" });

    const items = pageRows.map((row) => {
      const node = toNode(row);
      const placement = byId.get(node.id);
      const spatial = placement ? normalizedFromRow(placement) : spatialOf(node);
      return { id: node.id, ...spatial, width: placement?.width ?? null, height: placement?.height ?? null, node };
    });
    const token = encodeToken(this.ws, query.viewId, stamp);
    return {
      viewId: query.viewId,
      snapshotToken: token,
      layoutVersion: stamp.version,
      headSeq: stamp.headSeq,
      items,
      nextCursor: rows.length > limit && last ? encodeCursor(token, last.id) : null,
    };
  }

  async applyLayout(input: LayoutBatchInput): Promise<LayoutBatchResult> {
    this.requireView(input.viewId);
    await this.requireLayoutSchema();
    const token = decodeToken(input.snapshotToken);
    if (!token) throw new ValidationError("snapshotToken is not valid");
    if (token.workspaceId !== this.ws || token.viewId !== input.viewId) {
      throw new UnprocessableError("snapshot belongs to a different workspace or view", "SNAPSHOT_MISMATCH");
    }
    const ids = [...input.targets.map((t) => t.id), ...input.envelopes.map((e) => e.id)];
    if (new Set(ids).size !== ids.length) throw new ValidationError("a node can appear once per layout request");
    await this.requireKnownNodes(ids);

    const ts = this.timestamp();
    const batchId = this.newId();
    const { stamp } = token;
    const statements: SqlStatement[] = [
      ...ensurePlacementRows(this.ws, ids, ts),
      stampGuard(this.ws, batchId, stamp),
      ...targetGuards(this.ws, batchId, input.targets, input.mode, stamp.proposalId),
      ...envelopeGuards(this.ws, batchId, input.envelopes, input.targets.length + 1, stamp.proposalId),
      ...writeTargets(this.ws, input.targets, ts),
      ...writeEnvelopes(this.ws, input.envelopes, ts, stamp.proposalId),
      bumpVersion(this.ws),
      releaseGuard(batchId),
    ];
    try {
      await this.db.batch(statements);
    } catch (err) {
      if (isLayoutGuardError(err)) throw await this.staleBatch(input, stamp);
      throw err;
    }
    return { updatedIds: input.targets.map((t) => t.id), layoutVersion: stamp.version + 1 };
  }

  /** Every ID must be a node of this workspace or a retained placement of one; a foreign ID is not found. */
  private async requireKnownNodes(ids: readonly string[]): Promise<void> {
    for (const chunk of chunkArray([...ids], 40)) {
      const known = await this.db.all<{ id: string }>(
        `SELECT id FROM nodes WHERE workspace_id = ? AND id IN (${chunk.map(() => "?").join(", ")})
         UNION SELECT node_id FROM map_placements WHERE workspace_id = ? AND node_id IN (${chunk.map(() => "?").join(", ")})`,
        [this.ws, ...chunk, this.ws, ...chunk],
      );
      const found = new Set(known.map((k) => k.id));
      const missing = chunk.find((id) => !found.has(id));
      if (missing !== undefined) throw new NotFoundError(`node ${missing} not found`);
    }
  }

  /** The 409 for a rolled-back batch: the current version and what each target looks like now. */
  private async staleBatch(input: LayoutBatchInput, stamp: LayoutStamp): Promise<ConflictError> {
    const current = await this.readStamp(stamp.proposalId).catch(() => null);
    const conflicts: Array<{ id: string; current: SpatialState | null }> = [];
    for (const chunk of chunkArray(input.targets.map((t) => t.id))) {
      const rows = await this.db.all<{ id: string; x: number | null; y: number | null; pinned: number }>(
        `SELECT id, x, y, pinned FROM nodes WHERE workspace_id = ? AND id IN (${chunk.map(() => "?").join(", ")})`,
        [this.ws, ...chunk],
      );
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const id of chunk) {
        const row = byId.get(id);
        const target = input.targets.find((t) => t.id === id)!;
        const state = row ? normalizeSpatial({ x: row.x, y: row.y, pinned: row.pinned === 1 }) : null;
        if (!state || state.pinned || state.x !== target.expectX || state.y !== target.expectY) conflicts.push({ id, current: state });
      }
    }
    return staleLayout(null, { layoutVersion: current?.version ?? null, headSeq: current?.headSeq ?? null, conflicts });
  }

  async setNodeLayout(id: string, input: NodeLayoutInput): Promise<NodeLayoutResult> {
    await this.requireLayoutSchema();
    const node = await this.getNode(id);
    if (!node) {
      // A node that was removed after the caller saw it is a stale write; one this workspace never had is not found.
      const retained = await this.db.first<{ node_id: string }>(`SELECT node_id FROM map_placements WHERE workspace_id = ? AND view_id = ? AND node_id = ?`, [this.ws, HYBRID_MAP, id]);
      if (retained) throw staleLayout(null);
      throw new NotFoundError(`node ${id} not found`);
    }
    const current = spatialOf(node);
    const next = planNodeLayout(current, input.change, input.expect);
    if (next) await this.commitNodeLayout(id, current, next, this.timestamp());
    return { node: (await this.getNode(id)) ?? node, layoutVersion: await this.layoutVersion() };
  }

  async getSource(id: string): Promise<Source> {
    const row = await this.db.first<SourceRow>(`SELECT * FROM sources WHERE workspace_id = ? AND id = ?`, [this.ws, id]);
    if (!row) throw new NotFoundError(`source ${id} not found`);
    return toSource(row);
  }

  /** The id of this workspace's accepted revision at `seq`, or null when there is none (never creates a baseline). */
  async revisionIdAt(seq: number): Promise<string | null> {
    const row = await this.db.first<{ id: string }>(`SELECT id FROM graph_revisions WHERE workspace_id = ? AND seq = ?`, [this.ws, seq]);
    return row?.id ?? null;
  }

  /** Draft nodes and edges of every open proposal, with the interchange identity they carry (#16 §7.3 pending duplicates). */
  async listOpenDrafts(): Promise<Array<{ type: "node" | "edge"; id: string; proposalId: string; interchange: InterchangeRef | null }>> {
    const out: Array<{ type: "node" | "edge"; id: string; proposalId: string; interchange: InterchangeRef | null }> = [];
    for (const [type, table] of [["node", "nodes"], ["edge", "edges"]] as const) {
      const rows = await this.db.all<{ id: string; proposal_id: string; provenance: string | null }>(
        `SELECT t.id, t.proposal_id, t.provenance FROM ${table} t JOIN proposals p ON p.id = t.proposal_id WHERE t.workspace_id = ? AND p.status = 'open'`,
        [this.ws],
      );
      for (const row of rows) {
        let interchange: InterchangeRef | null = null;
        if (row.provenance?.includes('"interchange"')) {
          try {
            interchange = (JSON.parse(row.provenance) as { interchange?: InterchangeRef }).interchange ?? null;
          } catch {
            interchange = null;
          }
        }
        out.push({ type, id: row.id, proposalId: row.proposal_id, interchange });
      }
    }
    return out;
  }

  async listSources(): Promise<Source[]> {
    const rows = await this.db.all<SourceRow>(`SELECT * FROM sources WHERE workspace_id = ? ORDER BY created_at DESC`, [this.ws]);
    return rows.map(toSource);
  }

  async listSourceHistory(id: string): Promise<SourceMetadataChange[]> {
    await this.getSource(id);
    const rows = await this.db.all<SourceMetadataChangeRow>(
      `SELECT * FROM source_metadata_changes WHERE workspace_id = ? AND source_id = ? ORDER BY seq`,
      [this.ws, id],
    );
    return rows.map(toSourceMetadataChange);
  }

  /**
   * Source reclassification and citation details (spec §5.2). Source text is never touched. Every guard is a unique
   * slot or a NOT NULL barrier inside one batch, so a lost race aborts everything and the caller is shown a fresh
   * preview instead of a silently different change.
   */
  async updateSource(id: string, patch: SourcePatch): Promise<SourcePatchResult> {
    if (patch.origin !== undefined && normalizeSourceOrigin(patch.origin) !== patch.origin) {
      throw new ValidationError(`invalid origin ${String(patch.origin)}`);
    }
    if (patch.reason !== undefined && patch.reason.length > MAX_REASON) {
      throw new ValidationError(`reason must be at most ${MAX_REASON} characters`);
    }

    const plan = await this.planSourceUpdate(id, patch);
    const { preview, source, next, nodeChanges, head, reapply } = plan;
    const metadataChanged = JSON.stringify(sourceMetadataOf(source)) !== JSON.stringify(next);
    if (patch.dryRun) return preview;

    // A real write is checked against what the caller saw before anything else, even when it would change nothing.
    if (patch.expected) {
      const stale = this.staleSourceError(patch.expected, preview, reapply);
      if (stale) throw stale;
    }
    if (!metadataChanged && nodeChanges.length === 0) return preview;

    const ts = this.timestamp();
    const session = await this.getActiveSession();
    const metadataSeq = source.metadataSeq ?? 0;
    const changed = nodeChanges.map((c) => ({ before: c.before, after: { ...c.after, updatedAt: ts } }));
    const revId = changed.length > 0 ? this.newId() : null;
    const nextSeq = head.seq + 1;
    const statements: SqlStatement[] = [
      {
        sql: `INSERT INTO source_metadata_changes
                (workspace_id, source_id, seq, before, after, reason, graph_revision_seq, head_at_write, head_asserted, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) FROM graph_revisions WHERE workspace_id = ?), ${
                reapply ? "(SELECT CASE WHEN COALESCE(MAX(seq), 0) = ? THEN 1 END FROM graph_revisions WHERE workspace_id = ?)" : "1"
              }, ?)`,
        params: [
          this.ws,
          id,
          metadataSeq + 1,
          JSON.stringify(sourceMetadataOf(source)),
          JSON.stringify(next),
          patch.reason?.trim() || null,
          revId ? nextSeq : null,
          // head_at_write is read here, in the batch, not from the pre-read head: a metadata-only write does not
          // pin the head, so the head it really landed on may be newer than the one this request started from.
          this.ws,
          ...(reapply ? [head.seq, this.ws] : []),
          ts,
        ],
      },
      {
        sql: `UPDATE sources SET origin = ?, author = ?, publisher = ?, original_url = ?, published_at = ?, metadata_seq = ?
              WHERE id = ? AND workspace_id = ? AND metadata_seq = ?`,
        params: [next.origin, next.author, next.publisher, next.originalUrl, next.publishedAt, metadataSeq + 1, id, this.ws, metadataSeq],
      },
    ];

    if (revId) {
      const changes: GraphRevisionChange[] = changed.map((c, ord) => ({
        id: this.newId(),
        revisionId: revId,
        revisionSeq: nextSeq,
        ord,
        opId: null,
        entityType: "node",
        entityId: c.after.id,
        changeKind: "updated",
        before: c.before,
        after: c.after,
      }));
      const summary = computeGraphDiff({
        from: toRevisionRef(head),
        to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
        label: `Rev ${nextSeq}`,
        stateAtFrom: { nodes: changed.map((c) => c.before), edges: [] },
        changes,
      }).summary;
      statements.push(this.insertGraphRevisionStmt({ id: revId, head, kind: "manual", session, summary, ts }));
      for (const change of changes) statements.push(this.insertRevisionChangeStmt(change));
      for (const { before, after } of changed) {
        statements.push(
          {
            sql: `UPDATE nodes SET claim_origin = ?, claim_evidence = ?, updated_at = ?
                  WHERE id = ? AND workspace_id = ? AND claim_basis = 'source' AND claim_origin = ? AND claim_speaker IS ?`,
            params: [after.claimAttribution.origin, after.claimAttribution.evidence, ts, after.id, this.ws, before.claimAttribution.origin, before.claimAttribution.speaker],
          },
          this.revision(after, "human", { generationType: "human" }, session, await this.latestRevisionId(after.id), ts),
          this.event(session, "human", "updated", "node", after.id, before, after, ts, revId),
        );
      }
    }
    statements.push(this.event(session, "human", "updated", "source", id, sourceMetadataOf(source), next, ts, revId));

    if (this.beforeSourceCommit) await this.beforeSourceCommit();
    try {
      await this.db.batch(statements);
    } catch (err) {
      if (isUniqueConstraintError(err) || isHeadBarrierError(err)) {
        const fresh = await this.planSourceUpdate(id, { ...patch, dryRun: true });
        const slotTaken = (fresh.source.metadataSeq ?? 0) !== metadataSeq;
        throw new ConflictError(
          slotTaken ? "the source changed since you looked at it" : "the graph changed since you looked at it",
          slotTaken ? "STALE_SOURCE" : "STALE_HEAD",
          { ...fresh.preview },
        );
      }
      throw err;
    }

    const written = await this.getSource(id);
    const headAfter = revId ? nextSeq : head.seq;
    return { ...preview, source: written, expected: { metadataSeq: written.metadataSeq ?? 0, headSeq: headAfter } };
  }

  private staleSourceError(
    expected: NonNullable<SourcePatch["expected"]>,
    preview: SourcePatchResult,
    reapply: boolean,
  ): ConflictError | null {
    if (expected.metadataSeq !== preview.expected.metadataSeq) {
      return new ConflictError("the source changed since you looked at it", "STALE_SOURCE", { ...preview });
    }
    if (reapply && expected.headSeq !== undefined && expected.headSeq !== preview.expected.headSeq) {
      return new ConflictError("the graph changed since you looked at it", "STALE_HEAD", { ...preview });
    }
    return null;
  }

  /** Read phase of a source update: everything the batch will write, computed in memory from one head read. */
  private async planSourceUpdate(id: string, patch: SourcePatch) {
    // Head first: a writer that lands afterwards takes head + 1 and aborts the batch instead of being overwritten.
    const head = (await this.pinHead()) ?? (await this.getHead()).revision;
    const source = await this.getSource(id);
    const next: SourceMetadata = {
      origin: patch.origin ?? source.origin,
      author: patch.author === undefined ? (source.author ?? null) : patch.author,
      publisher: patch.publisher === undefined ? (source.publisher ?? null) : patch.publisher,
      originalUrl: patch.originalUrl === undefined ? (source.originalUrl ?? null) : patch.originalUrl,
      publishedAt: patch.publishedAt === undefined ? (source.publishedAt ?? null) : patch.publishedAt,
    };
    const reapply = patch.reapplyToNodes === true && next.origin !== source.origin;
    const skipped: SourcePatchResult["skipped"] = { content: 0, model: 0, generated: 0, human: 0, merge: 0, legacy: 0, unchanged: 0 };
    const nodeChanges: Array<{ before: ExplorationNode; after: ExplorationNode }> = [];
    if (reapply) {
      const rows = await this.db.all<NodeRow>(
        `${NODE_SELECT} WHERE n.workspace_id = ? AND n.proposal_id IS NULL AND json_extract(n.provenance, '$.sourceId') = ? ORDER BY n.created_at, n.id`,
        [this.ws, id],
      );
      for (const node of rows.map(toNode)) {
        const basis = claimBasisOf(node.claimAttribution);
        if (basis !== "source" || node.provenance.generationType !== "import") {
          skipped[basis === "source" ? "legacy" : basis] += 1;
          continue;
        }
        const quote = node.provenance.anchor?.quote ?? "";
        const derived = deriveFromSourceOrigin(next.origin, isQuotedLine(quote.split("\n")[0] ?? ""));
        if (derived.origin === node.claimAttribution.origin) {
          skipped.unchanged += 1;
          continue;
        }
        nodeChanges.push({
          before: node,
          after: {
            ...node,
            updatedAt: this.timestamp(),
            claimAttribution: {
              origin: derived.origin,
              speaker: node.claimAttribution.speaker,
              evidence: derived.evidence ? `${derived.evidence}${RECLASSIFIED_SUFFIX}` : "Source reclassified by you",
              basis: "source",
            },
          },
        });
      }
    }
    const preview: SourcePatchResult = {
      source: { ...source, ...next, metadataSeq: source.metadataSeq ?? 0 },
      updatedNodeIds: nodeChanges.map((c) => c.after.id),
      skipped,
      expected: { metadataSeq: source.metadataSeq ?? 0, headSeq: head.seq },
    };
    return { preview, source, next, nodeChanges, head, reapply };
  }

  /**
   * Source details as of a graph revision (spec §7), the rule a Snapshot export uses so it never drifts:
   * - `revision` alone is fixed: baseline plus every correction committed with it (`graph_revision_seq <= r`) or
   *   written while head was below it (`head_at_write < r`). Corrections made while `r` was head are excluded.
   * - no `revision` is live: current values, with `sourceMetadataCutoff` recorded so it can be replayed.
   * - `revision` with `sourceMetadataCutoff` replays a live export: each source at the given correction number.
   */
  async getSourceMetadataAt(input: { revision?: number; sourceMetadataCutoff?: Record<string, number> } = {}): Promise<SourceMetadataSnapshot> {
    const head = (await this.getHead()).seq;
    const { revision = head, sourceMetadataCutoff: cutoff } = input;
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > head) {
      throw new ValidationError(`revision must be an integer between 0 and ${head}`);
    }
    const sources = await this.listSources();
    const rows = (
      await this.db.all<SourceMetadataChangeRow>(`SELECT * FROM source_metadata_changes WHERE workspace_id = ? ORDER BY source_id, seq`, [this.ws])
    ).map(toSourceMetadataChange);
    const bySource = new Map<string, SourceMetadataChange[]>();
    for (const row of rows) bySource.set(row.sourceId, [...(bySource.get(row.sourceId) ?? []), row]);

    if (cutoff) {
      for (const [sourceId, seq] of Object.entries(cutoff)) {
        const source = sources.find((x) => x.id === sourceId);
        if (!source || !Number.isSafeInteger(seq) || seq < 0 || seq > (source.metadataSeq ?? 0)) {
          throw new ValidationError(`sourceMetadataCutoff for ${sourceId} does not exist`);
        }
        const row = bySource.get(sourceId)?.find((r) => r.seq === seq);
        if (row && (row.headAtWrite > revision || (row.graphRevisionSeq !== null && row.graphRevisionSeq > revision))) {
          throw new ValidationError(`sourceMetadataCutoff for ${sourceId} includes a correction written after revision ${revision}`);
        }
      }
    }

    const mode: SourceMetadataSnapshot["mode"] = input.revision === undefined || cutoff ? "live" : "fixed";
    const recorded: Record<string, number> = {};
    const snapshot = sources.map((source) => {
      const changes = bySource.get(source.id) ?? [];
      const current = sourceMetadataOf(source);
      let included: SourceMetadataChange[];
      if (cutoff) included = changes.filter((c) => c.seq <= (cutoff[source.id] ?? 0));
      else if (input.revision === undefined) included = changes;
      else included = changes.filter((c) => (c.graphRevisionSeq !== null ? c.graphRevisionSeq <= revision : c.headAtWrite < revision));
      const last = included[included.length - 1];
      recorded[source.id] = last?.seq ?? 0;
      return { id: source.id, ...(last ? last.after : changes[0] ? changes[0].before : current) };
    });
    return { mode, revision, sourceMetadataCutoff: recorded, sources: snapshot };
  }

  async getActiveSession(): Promise<ExplorationSession | null> {
    const row = await this.db.first<SessionRow>(
      `SELECT * FROM exploration_sessions WHERE workspace_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`,
      [this.ws],
    );
    return row ? toSession(row) : null;
  }

  async startSession(title: string): Promise<ExplorationSession> {
    const active = await this.getActiveSession();
    if (active) throw new ValidationError(`session "${active.title}" is still active`);
    const ts = this.timestamp();
    const session: ExplorationSession = { id: this.newId(), title: title.trim() || "Untitled session", startedAt: ts, endedAt: null, summary: null };
    await this.db.batch([
      {
        sql: `INSERT INTO exploration_sessions (id, workspace_id, title, started_at, ended_at, summary) VALUES (?, ?, ?, ?, NULL, NULL)`,
        params: [session.id, this.ws, session.title, ts],
      },
    ]);
    return session;
  }

  async endSession(id: string): Promise<ExplorationSession> {
    const row = await this.db.first<SessionRow>(`SELECT * FROM exploration_sessions WHERE workspace_id = ? AND id = ?`, [this.ws, id]);
    if (!row) throw new NotFoundError(`session ${id} not found`);
    if (row.ended_at) return toSession(row);
    const events = await this.listEvents({ sessionId: id });
    const ts = this.timestamp();
    const summary = summarizeEvents(events);
    await this.db.batch([{ sql: `UPDATE exploration_sessions SET ended_at = ?, summary = ? WHERE id = ?`, params: [ts, summary, id] }]);
    return { ...toSession(row), endedAt: ts, summary };
  }

  async listEvents(filter: { entityId?: string; sessionId?: string }): Promise<GraphEvent[]> {
    const where = ["workspace_id = ?"];
    const params: string[] = [this.ws];
    if (filter.entityId) {
      where.push("entity_id = ?");
      params.push(filter.entityId);
    }
    if (filter.sessionId) {
      where.push("session_id = ?");
      params.push(filter.sessionId);
    }
    const rows = await this.db.all<EventRow>(`SELECT * FROM session_events WHERE ${where.join(" AND ")} ORDER BY timestamp, rowid`, params);
    return rows.map(toEvent);
  }

  async exportAll(): Promise<GraphExport> {
    const hasRev = await this.hasRevisionSchema();
    if (hasRev) await this.ensureBaseline();

    const [graph, sources, revisions, sessions, events] = await Promise.all([
      this.getGraph(),
      this.db.all<SourceRow>(`SELECT * FROM sources WHERE workspace_id = ? ORDER BY created_at`, [this.ws]),
      this.db.all<RevisionRow>(`SELECT * FROM node_revisions WHERE workspace_id = ? ORDER BY created_at, rowid`, [this.ws]),
      this.db.all<SessionRow>(`SELECT * FROM exploration_sessions WHERE workspace_id = ? ORDER BY started_at`, [this.ws]),
      this.listEvents({}),
    ]);

    let graphRevisions: GraphRevision[] = [];
    let revisionChanges: GraphRevisionChange[] = [];
    let proposalOperations: PatchOperation[] = [];
    let sourceAnchors: NodeSourceAnchor[] = [];
    let cursors: ReturnType<typeof toGraphCursor>[] = [];
    let proposalReviewLog: ReviewLogEntry[] = [];
    const conversation = await this.exportConversation();

    if (hasRev) {
      const [grRows, chRows, opRows, anRows, cuRows, logRows] = await Promise.all([
        this.db.all<GraphRevisionRow>(`SELECT * FROM graph_revisions WHERE workspace_id = ? ORDER BY seq ASC`, [this.ws]),
        this.db.all<GraphRevisionChangeRow>(
          `SELECT c.*, r.seq AS revision_seq FROM graph_revision_changes c
           JOIN graph_revisions r ON r.id = c.revision_id
           WHERE c.workspace_id = ? ORDER BY r.seq ASC, c.ord ASC`,
          [this.ws],
        ),
        this.db.all<ProposalOperationRow>(
          `SELECT po.*, gr.seq AS committed_revision_seq
           FROM proposal_operations po
           LEFT JOIN graph_revisions gr ON gr.id = po.committed_revision_id
           WHERE po.workspace_id = ? ORDER BY po.created_at, po.ord`,
          [this.ws],
        ),
        this.db.all<NodeSourceAnchorRow>(`SELECT * FROM node_source_anchors WHERE workspace_id = ? ORDER BY created_at`, [this.ws]),
        this.db.all<GraphCursorRow>(`SELECT * FROM graph_cursors WHERE workspace_id = ? ORDER BY name`, [this.ws]),
        this.db.all<ReviewLogRow>(`SELECT * FROM proposal_review_log WHERE workspace_id = ? ORDER BY created_at, proposal_id, seq`, [this.ws]),
      ]);
      proposalReviewLog = logRows.map(toReviewLogEntry);
      graphRevisions = grRows.map(toGraphRevision);
      revisionChanges = chRows.map(toGraphRevisionChange);
      proposalOperations = opRows.map(toPatchOperation);
      sourceAnchors = anRows.map(toNodeSourceAnchor);
      cursors = cuRows.map(toGraphCursor);
    }

    const metadataRows = await this.db.all<SourceMetadataChangeRow>(
      `SELECT * FROM source_metadata_changes WHERE workspace_id = ? ORDER BY source_id, seq`,
      [this.ws],
    );

    return {
      version: 1,
      exportedAt: this.timestamp(),
      ...graph,
      // The basis is always explicit in an export; a node without one was written before it was recorded.
      nodes: graph.nodes.map((n) => ({ ...n, claimAttribution: { ...n.claimAttribution, basis: claimBasisOf(n.claimAttribution) } })),
      sources: sources.map(toSource),
      sourceMetadataChanges: metadataRows.map(toSourceMetadataChange),
      revisions: revisions.map(toRevision),
      sessions: sessions.map(toSession),
      events,
      graphRevisions,
      revisionChanges,
      proposalOperations,
      proposalReviewLog,
      sourceAnchors,
      cursors,
      ...conversation,
    };
  }

  /** Conversation rows, or empty lists on a database that has not applied 0006. */
  private async exportConversation(): Promise<Pick<GraphExport, "conversationThreads" | "conversationTurns" | "conversationMessages" | "proposalSources">> {
    const present = await this.db.first<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_turns'`);
    if (!present) return { conversationThreads: [], conversationTurns: [], conversationMessages: [], proposalSources: [] };
    return this.conversation.exportRows();
  }

  // ==================== Private Helpers ====================

  /** The graph changes of revisions `(fromSeq, toSeq]`, oldest first (read-only; used to say when something was removed). */
  async changesBetween(fromSeq: number, toSeq: number): Promise<GraphRevisionChange[]> {
    return this.loadChangesInRange(fromSeq, toSeq);
  }

  private async loadChangesInRange(fromSeq: number, toSeq: number): Promise<GraphRevisionChange[]> {
    const rows = await this.db.all<GraphRevisionChangeRow>(
      `SELECT c.*, r.seq AS revision_seq
       FROM graph_revision_changes c
       JOIN graph_revisions r ON r.id = c.revision_id
       WHERE c.workspace_id = ? AND r.seq > ? AND r.seq <= ?
       ORDER BY r.seq ASC, c.ord ASC`,
      [this.ws, fromSeq, toSeq],
    );
    return rows.map(toGraphRevisionChange);
  }

  private async requireGraphRevision(seq: number): Promise<GraphRevision> {
    const row = await this.db.first<GraphRevisionRow>(
      `SELECT * FROM graph_revisions WHERE workspace_id = ? AND seq = ?`,
      [this.ws, seq],
    );
    if (!row) throw new NotFoundError(`revision ${seq} not found`);
    return toGraphRevision(row);
  }

  private humanAttribution(proposalId: string | null, session: ExplorationSession | null, ts: string) {
    const approved = proposalId === null;
    return {
      authorship: "human" as Authorship,
      provenance: { generationType: "human" as GenerationType, ...(session ? { sessionId: session.id } : {}) },
      approvedByHuman: approved,
      approvedAt: approved ? ts : null,
    };
  }

  /** Both coordinates or neither; a pin needs a position. */
  private creationSpatial(x: number | null | undefined, y: number | null | undefined, pinned: boolean | undefined): SpatialState {
    if ((x == null) !== (y == null)) throw new ValidationError("x and y must be provided together");
    if (pinned && x == null) throw new UnprocessableError("a node without a position cannot be pinned", "CANNOT_PIN_UNPOSITIONED");
    return { x: x ?? null, y: y ?? null, pinned: pinned === true };
  }

  private async requireNode(id: string): Promise<ExplorationNode> {
    const node = await this.getNode(id);
    if (!node) throw new NotFoundError(`node ${id} not found`);
    return node;
  }

  private async requireEdge(id: string): Promise<ExplorationEdge> {
    const row = await this.db.first<EdgeRow>(`SELECT * FROM edges WHERE workspace_id = ? AND id = ?`, [this.ws, id]);
    if (!row) throw new NotFoundError(`edge ${id} not found`);
    return toEdge(row);
  }

  private async requireProposal(id: string): Promise<Proposal> {
    const row = await this.db.first<ProposalRow>(`${PROPOSAL_SELECT} WHERE p.workspace_id = ? AND p.id = ?`, [this.ws, id]);
    if (!row) throw new NotFoundError(`proposal ${id} not found`);
    return (await this.withCaptureInfo([row]))[0]!;
  }

  private async requireOpenProposal(id: string): Promise<Proposal> {
    const proposal = await this.requireProposal(id);
    if (proposal.status !== "open") throw new ValidationError(`proposal is already ${proposal.status}`);
    return proposal;
  }

  private async nodesByIds(ids: string[]): Promise<ExplorationNode[]> {
    if (ids.length === 0) return [];
    const results: ExplorationNode[] = [];
    for (const chunk of chunkArray(ids)) {
      const rows = await this.db.all<NodeRow>(
        `${NODE_SELECT} WHERE n.workspace_id = ? AND n.id IN (${chunk.map(() => "?").join(", ")})`,
        [this.ws, ...chunk],
      );
      results.push(...rows.map(toNode));
    }
    return results;
  }

  private async edgesTouching(ids: string[]): Promise<ExplorationEdge[]> {
    const marks = ids.map(() => "?").join(", ");
    const rows = await this.db.all<EdgeRow>(
      `SELECT * FROM edges WHERE workspace_id = ? AND (source_node_id IN (${marks}) OR target_node_id IN (${marks}))`,
      [this.ws, ...ids, ...ids],
    );
    return rows.map(toEdge);
  }

  private async latestRevisionId(nodeId: string): Promise<string | null> {
    const row = await this.db.first<{ id: string }>(
      `SELECT id FROM node_revisions WHERE node_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      [nodeId],
    );
    return row?.id ?? null;
  }

  private insertGraphRevisionStmt(revision: {
    id: string;
    head: GraphRevision;
    kind: "manual" | "proposal";
    session: ExplorationSession | null;
    summary: GraphRevision["summary"];
    ts: string;
    proposalId?: string;
    reviewBaseSeq?: number;
    reviewLogId?: string;
  }): SqlStatement {
    return {
      sql: `INSERT INTO graph_revisions (id, workspace_id, seq, parent_seq, review_base_seq, review_log_id, kind, actor_type, proposal_id, session_id, history_complete, summary, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'human', ?, ?, 1, ?, ?)`,
      params: [
        revision.id,
        this.ws,
        revision.head.seq + 1,
        revision.head.seq,
        revision.reviewBaseSeq ?? null,
        revision.reviewLogId ?? null,
        revision.kind,
        revision.proposalId ?? null,
        revision.session?.id ?? null,
        JSON.stringify(revision.summary),
        monotonicTimestamp(revision.ts, revision.head.createdAt),
      ],
    };
  }

  /** Fails the batch when the head has moved past `seq`, for a decision that writes no revision of its own. */
  private assertHeadStmt(seq: number): SqlStatement {
    return {
      sql: `INSERT INTO graph_revisions SELECT * FROM graph_revisions
            WHERE workspace_id = ? AND seq = ? AND EXISTS (SELECT 1 FROM graph_revisions WHERE workspace_id = ? AND seq > ?)`,
      params: [this.ws, seq, this.ws, seq],
    };
  }

  /**
   * Node snapshots take x / y / pinned from the live row inside the batch: layout writes skip the head CAS, so
   * the pre-read copy can be old. `moved` names the layout fields this write itself sets, kept from `after`.
   */
  private insertRevisionChangeStmt(ch: GraphRevisionChange, moved: readonly LayoutField[] = []): SqlStatement {
    const columns = `INSERT INTO graph_revision_changes (id, workspace_id, revision_id, seq, ord, op_id, entity_type, entity_id, change_kind, cause, before, after)`;
    const head: SqlValue[] = [
      ch.id,
      this.ws,
      ch.revisionId,
      ch.revisionSeq!,
      ch.ord,
      ch.opId,
      ch.entityType,
      ch.entityId,
      ch.changeKind,
      ch.cause == null ? null : JSON.stringify(ch.cause),
    ];
    const before = ch.before == null ? null : JSON.stringify(ch.before);
    const after = ch.after == null ? null : JSON.stringify(ch.after);
    if (ch.entityType !== "node") {
      return { sql: `${columns} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, params: [...head, before, after] };
    }
    const params: SqlValue[] = [...head];
    const snapshot = (value: string | null, fields: readonly LayoutField[]) => {
      if (fields.length === 0) {
        params.push(value);
        return "?";
      }
      params.push(value, value);
      return `CASE WHEN n.id IS NULL THEN ? ELSE json_set(?, ${fields.map((f) => `'$.${f}', ${LIVE_LAYOUT[f]}`).join(", ")}) END`;
    };
    const beforeSql = snapshot(before, LAYOUT_FIELDS);
    // A merged row's `after` is only the pointer to the surviving node.
    const afterSql = snapshot(after, ch.changeKind === "merged" ? [] : LAYOUT_FIELDS.filter((f) => !moved.includes(f)));
    return {
      sql: `${columns} SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${beforeSql}, ${afterSql}
            FROM (SELECT 1) LEFT JOIN nodes n ON n.id = ? AND n.workspace_id = ?`,
      params: [...params, ch.entityId, this.ws],
    };
  }

  /** Evidence anchors that belong to the accepted graph (draft attachments carry a proposal id). */
  private async loadAcceptedAnchors(): Promise<NodeSourceAnchor[]> {
    const rows = await this.db.all<NodeSourceAnchorRow>(
      `SELECT * FROM node_source_anchors WHERE workspace_id = ? AND proposal_id IS NULL ORDER BY created_at, rowid`,
      [this.ws],
    );
    return rows.map(toNodeSourceAnchor);
  }

  private insertAnchorStmt(anchor: NodeSourceAnchor, proposalId: string | null = null): SqlStatement {
    return {
      sql: `INSERT INTO node_source_anchors (id, workspace_id, proposal_id, node_id, source_id, line_start, line_end, quote, claim_origin, claim_speaker, claim_evidence, revision_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        anchor.id,
        this.ws,
        proposalId,
        anchor.nodeId,
        anchor.sourceId,
        anchor.anchor?.lineStart ?? null,
        anchor.anchor?.lineEnd ?? null,
        anchor.anchor?.quote ?? null,
        anchor.claimAttribution.origin,
        anchor.claimAttribution.speaker,
        anchor.claimAttribution.evidence,
        anchor.revisionId,
        anchor.createdAt,
      ],
    };
  }

  private creationReceipt(receipt: CreationReceipt, proposalId: string, body: unknown): SqlStatement {
    return {
      sql: `INSERT INTO proposal_creation_requests (workspace_id, idempotency_key, request_hash, proposal_id, response_status, response_body)
            VALUES (?, ?, ?, ?, 201, ?)`,
      params: [this.ws, receipt.key, receipt.hash, proposalId, JSON.stringify(body)],
    };
  }

  private insertProposalOpStmt(op: PatchOperation, originalPayload: string, content: DraftContent, originalKind: string = op.op.kind): SqlStatement {
    const { payload, expect } = serializePatchOp(op.op);
    return {
      sql: `INSERT INTO proposal_operations (id, workspace_id, proposal_id, ord, kind, payload, original_kind, original_payload, expect, depends_on, status, decision, committed_revision_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      params: [
        op.id,
        this.ws,
        op.proposalId,
        op.ord,
        op.op.kind,
        JSON.stringify({ ...(JSON.parse(payload) as object), ...content }),
        originalKind,
        originalPayload,
        expect,
        JSON.stringify(op.dependsOn),
        op.status,
        op.decision ? JSON.stringify(op.decision) : null,
        op.createdAt,
      ],
    };
  }

  private insertNode(
    node: ExplorationNode,
    actor: ActorType,
    session: ExplorationSession | null,
    previousRevisionId: string | null,
    ts: string,
    revisionId: string | null = null,
  ): SqlStatement[] {
    return [
      {
        sql: `INSERT INTO nodes (id, workspace_id, proposal_id, type, title, body, status, stop_note, confidence, domain, source_refs,
                claim_origin, claim_speaker, claim_evidence, claim_basis,
                x, y, pinned, authorship, generation_type, provenance, approved_by_human, approved_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          node.id,
          this.ws,
          node.proposalId,
          node.type,
          node.title,
          node.body,
          node.status,
          node.stopNote,
          node.confidence,
          node.domain,
          JSON.stringify(node.sourceRefs),
          node.claimAttribution.origin,
          node.claimAttribution.speaker,
          node.claimAttribution.evidence,
          claimBasisOf(node.claimAttribution),
          node.x,
          node.y,
          node.pinned ? 1 : 0,
          node.authorship,
          node.provenance.generationType,
          JSON.stringify(node.provenance),
          node.approvedByHuman ? 1 : 0,
          node.approvedAt,
          ts,
          ts,
        ],
      },
      ...(this.layoutSchemaCache === false ? [] : insertPlacement(this.ws, node.id, normalizeSpatial(node), ts)),
      this.revision(node, actor, node.provenance, session, previousRevisionId, ts),
      this.event(session, actor, "created", "node", node.id, null, node, ts, revisionId),
    ];
  }

  private insertFrontier(nodeId: string, f: FrontierState, ts: string): SqlStatement {
    return {
      sql: `INSERT INTO frontiers (node_id, workspace_id, potential, uncertainty, next_action, blocked_by, reopen_condition,
              authorship, generation_type, approved_by_human, last_explored_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        nodeId,
        this.ws,
        f.potential,
        f.uncertainty,
        f.nextAction,
        f.blockedBy,
        f.reopenCondition,
        f.authorship,
        f.generationType,
        f.approvedByHuman ? 1 : 0,
        f.lastExploredAt,
        ts,
      ],
    };
  }

  private insertEdge(
    edge: ExplorationEdge,
    actor: ActorType,
    session: ExplorationSession | null,
    ts: string,
    revisionId: string | null = null,
  ): SqlStatement[] {
    return [
      {
        sql: `INSERT INTO edges (id, workspace_id, proposal_id, source_node_id, target_node_id, type, metadata,
                authorship, generation_type, provenance, approved_by_human, approved_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?)`,
        params: [
          edge.id,
          this.ws,
          edge.proposalId,
          edge.sourceId,
          edge.targetId,
          edge.type,
          edge.authorship,
          edge.provenance.generationType,
          JSON.stringify(edge.provenance),
          edge.approvedByHuman ? 1 : 0,
          edge.approvedAt,
          ts,
        ],
      },
      this.event(session, actor, "created", "edge", edge.id, null, edge, ts, revisionId),
    ];
  }

  private revision(
    node: ExplorationNode,
    actor: ActorType,
    provenance: Provenance,
    session: ExplorationSession | null,
    previousRevisionId: string | null,
    ts: string,
  ): SqlStatement {
    return {
      sql: `INSERT INTO node_revisions (id, workspace_id, node_id, previous_revision_id, content, actor_type, generation_type, provenance, session_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        this.newId(),
        this.ws,
        node.id,
        previousRevisionId,
        JSON.stringify(contentOf(node)),
        actor,
        provenance.generationType,
        JSON.stringify(provenance),
        session?.id ?? null,
        ts,
      ],
    };
  }

  private touchFrontier(node: ExplorationNode, ts: string): SqlStatement[] {
    if (!node.frontier) return [];
    return [{ sql: `UPDATE frontiers SET last_explored_at = ? WHERE node_id = ?`, params: [ts, node.id] }];
  }

  private event(
    session: ExplorationSession | null,
    actor: ActorType,
    eventType: EventType,
    entityType: EntityType,
    entityId: string,
    before: unknown,
    after: unknown,
    ts: string,
    revisionId: string | null = null,
  ): SqlStatement {
    if (this.revisionSchemaCache === false) {
      return {
        sql: `INSERT INTO session_events (id, workspace_id, session_id, actor_type, event_type, entity_type, entity_id, before, after, timestamp)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          this.newId(),
          this.ws,
          session?.id ?? null,
          actor,
          eventType,
          entityType,
          entityId,
          before == null ? null : JSON.stringify(before),
          after == null ? null : JSON.stringify(after),
          ts,
        ],
      };
    }
    return {
      sql: `INSERT INTO session_events (id, workspace_id, session_id, revision_id, actor_type, event_type, entity_type, entity_id, before, after, timestamp)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        this.newId(),
        this.ws,
        session?.id ?? null,
        revisionId,
        actor,
        eventType,
        entityType,
        entityId,
        before == null ? null : JSON.stringify(before),
        after == null ? null : JSON.stringify(after),
        ts,
      ],
    };
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function recaptureExpect(op: PatchOp, acceptedGraph: Graph): PatchOp {
  switch (op.kind) {
    case "update_node": {
      const target = acceptedGraph.nodes.find((n) => n.id === op.nodeId);
      if (!target) return op;
      return { ...op, expect: pickExpectFromNode(target, Object.keys(op.set)) };
    }
    case "remove_node": {
      const target = acceptedGraph.nodes.find((n) => n.id === op.nodeId);
      if (!target) return op;
      return { ...op, expect: { title: target.title, type: target.type } };
    }
    case "update_edge": {
      const target = acceptedGraph.edges.find((e) => e.id === op.edgeId);
      if (!target) return op;
      return { ...op, expect: { type: target.type } };
    }
    case "remove_edge": {
      const target = acceptedGraph.edges.find((e) => e.id === op.edgeId);
      if (!target) return op;
      return { ...op, expect: { type: target.type } };
    }
    case "set_frontier": {
      const target = acceptedGraph.nodes.find((n) => n.id === op.nodeId);
      if (!target) return op;
      return { ...op, expect: frontierKnowledge(target.frontier) };
    }
    case "clear_frontier": {
      const target = acceptedGraph.nodes.find((n) => n.id === op.nodeId);
      if (!target || !target.frontier) return op;
      return { ...op, expect: frontierKnowledge(target.frontier)! };
    }
    case "set_status": {
      const target = acceptedGraph.nodes.find((n) => n.id === op.nodeId);
      if (!target) return op;
      return { ...op, expect: { status: target.status } };
    }
    default:
      return op;
  }
}

function removedDetails(removed: readonly RemovedReference[], base: number, headSeq: number): Record<string, unknown> {
  return { base, headSeq, references: removed.map((r) => ({ opId: r.opId, index: r.index, role: r.role, id: r.id, changedInSeq: r.changedInSeq, ...(r.mergedInto ? { mergedInto: r.mergedInto } : {}) })) };
}

function removedReferences(removed: readonly RemovedReference[], base: number, headSeq: number): UnprocessableError {
  const names = removed.map((r) => (r.mergedInto ? `${r.id} (merged into ${r.mergedInto})` : r.id)).join(", ");
  return new UnprocessableError(
    `the patch points at nodes removed since revision ${base}: ${names}; re-export, or point the reference at the node it was merged into`,
    "REFERENCE_REMOVED_SINCE_BASE",
    removedDetails(removed, base, headSeq),
  );
}

function creationRequest(input: NewPatchProposal): unknown {
  const { idempotencyKey: _key, ...rest } = input;
  return { endpoint: "POST /api/patches", ...rest };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function keyReused(): UnprocessableError {
  return new UnprocessableError("idempotency key reused with a different request", "IDEMPOTENCY_KEY_REUSED");
}

function isActive(op: PatchOperation): boolean {
  return op.status === "pending" || op.status === "conflict";
}

function draftContent(
  op: PatchOp,
  nodes: ReadonlyMap<string, ExplorationNode>,
  edges: ReadonlyMap<string, ExplorationEdge>,
): DraftContent {
  if (op.kind === "add_node") return { node: nodes.get(op.nodeId) };
  if (op.kind === "add_edge") return { edge: edges.get(op.edgeId) };
  return {};
}

/** Self-contained snapshot of an op as submitted; `proposed` is computed from this alone (I10). */
function originalOpPayload(
  op: PatchOperation,
  nodes: ReadonlyMap<string, ExplorationNode>,
  edges: ReadonlyMap<string, ExplorationEdge>,
): string {
  return JSON.stringify({ ...op.op, dependsOn: op.dependsOn, ...draftContent(op.op, nodes, edges) });
}

function patchHash(ops: readonly PatchOperation[], originals: readonly string[]): Promise<string> {
  return sha256Hex(
    canonicalJson(ops.map((op, i) => ({ opId: op.id, ord: op.ord, originalKind: op.op.kind, originalPayload: JSON.parse(originals[i]!) as unknown }))),
  );
}

/** The same digest from stored operation rows (archive validation recomputes `proposals.input_patch_hash` with it). */
export function inputPatchHashOf(ops: ReadonlyArray<{ id: string; ord: number; originalKind: string; originalPayload: unknown }>): Promise<string> {
  return sha256Hex(canonicalJson(ops.map((op) => ({ opId: op.id, ord: op.ord, originalKind: op.originalKind, originalPayload: op.originalPayload }))));
}

/** Evidence rows as they stood before a manual edit, taken from the edit's own change rows. */
function anchorsBefore(changes: readonly GraphRevisionChange[]): NodeSourceAnchor[] {
  return changes.flatMap((c) => (c.entityType === "anchor" && c.before ? [c.before as NodeSourceAnchor] : []));
}

/** An ISO-8601 instant with an explicit zone, normalised to UTC so string order is time order. */
function parseInstant(value: string, name: string): string {
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) throw new UnprocessableError(`${name} must be an ISO-8601 instant with a time zone`, "INVALID_TIME");
  return new Date(ms).toISOString();
}

function encodeCursor(token: string, after: string): string {
  return btoa(JSON.stringify({ token, after })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { token: string; after: string } | null {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const body = JSON.parse(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4))) as { token?: unknown; after?: unknown };
    return typeof body.token === "string" && typeof body.after === "string" ? { token: body.token, after: body.after } : null;
  } catch {
    return null;
  }
}
