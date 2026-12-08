import { assembleInputComparison, assembleRevisionComparison, parseCompare } from "../domain/comparisonView";
import type { CompareSpec, ComparisonQuery, ComparisonView } from "../domain/comparisonView";
import type { DiffProjection, TimeResolution } from "../domain/canonicalDiff";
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
  nodeKnowledge,
  nodeKnowledgeEqual,
  reconstructGraphFromChanges,
} from "../domain/diff";
import { positionNear } from "../domain/graph";
import {
  applyPatch,
  checkSelectionDependencies,
  edgeKey,
  entitiesTouchedByOp,
  findDependentOps,
  mergeClaimAttribution,
  validatePatch,
} from "../domain/patch";
import {
  ConflictError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
  type CursorStatus,
  type DecideOperationsInput,
  type DecideOperationsResult,
  type EditOperationInput,
  type GraphRepository,
  type GraphRevisionDetail,
  type NewPatchOpInput,
  type NewPatchProposal,
  type NewProposal,
  type PatchProposalResult,
  type RefreshProposalResult,
} from "../domain/repository";
import {
  authorshipOf,
  normalizeSourceOrigin,
  type ActorType,
  type CommittedDiff,
  type Authorship,
  type ConflictInfo,
  type EdgeType,
  type EntityType,
  type EventType,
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
  type NewEdge,
  type NewNode,
  type NodePatch,
  type NodeRevision,
  type NodeSourceAnchor,
  type PatchOp,
  type PatchOperation,
  type Proposal,
  type ProposalDiff,
  type ProposalView,
  type Provenance,
  type Source,
} from "../domain/types";
import { sanitizeClaimAttribution } from "../import/extraction";
import { extractionToPatch, hashSourceContent } from "../import/extractionToPatch";
import type { SqlDatabase, SqlStatement } from "./sql";
import {
  baselineLabel,
  chunkArray,
  contentOf,
  extractorProvenance,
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
  toRevisionRef,
  toSession,
  toSource,
  type EdgeRow,
  type EventRow,
  type GraphCursorRow,
  type GraphRevisionChangeRow,
  type GraphRevisionRow,
  type NodeRow,
  type NodeSourceAnchorRow,
  type ProposalOperationRow,
  type ProposalRow,
  type RevisionRow,
  type SessionRow,
  type SourceRow,
} from "./sqlHelpers";

export { summarizeEvents };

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
  /** Test hook after op status is validated and the review slot is already captured. */
  beforeDecisionCommit?: () => Promise<void>;
}

/** GraphRepository over any SQLite-dialect database (D1 in web mode, local SQLite in tests/desktop). */
export class SqlGraphRepository implements GraphRepository {
  private readonly ws: string;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly beforeDecisionCommit?: () => Promise<void>;
  private revisionSchemaCache: boolean | null = null;

  constructor(
    private readonly db: SqlDatabase,
    options: RepositoryOptions = {},
  ) {
    this.ws = options.workspaceId ?? "default";
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.beforeDecisionCommit = options.beforeDecisionCommit;
  }

  private async statusesDrifted(proposalId: string, observed: Map<string, string>): Promise<boolean> {
    if (observed.size === 0) return false;
    const ids = [...observed.keys()];
    const marks = ids.map(() => "?").join(", ");
    const rows = await this.db.all<{ id: string; status: string }>(
      `SELECT id, status FROM proposal_operations WHERE workspace_id = ? AND proposal_id = ? AND id IN (${marks})`,
      [this.ws, proposalId, ...ids],
    );
    const now = new Map(rows.map((row) => [row.id, row.status]));
    return ids.some((id) => now.get(id) !== observed.get(id));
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

  /**
   * Idempotently ensures revision seq = 0 (baseline) and the `last_seen` cursor exist for this workspace.
   * Safe under concurrent first requests via UNIQUE(workspace_id, seq).
   */
  private async ensureBaseline(): Promise<GraphRevision> {
    const existing = await this.db.first<GraphRevisionRow>(
      `SELECT * FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`,
      [this.ws],
    );
    if (existing) return toGraphRevision(existing);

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
        sql: `INSERT INTO graph_revisions (id, workspace_id, seq, parent_seq, base_seq, kind, actor_type, proposal_id, session_id, idempotency_key, history_complete, summary, created_at)
              VALUES (?, ?, 0, NULL, NULL, 'baseline', 'human', NULL, NULL, NULL, ?, ?, ?)`,
        params: [revId, this.ws, historyComplete ? 1 : 0, JSON.stringify(summary), ts],
      },
    ];

    let ord = 0;
    for (const node of graph.nodes) {
      statements.push({
        sql: `INSERT INTO graph_revision_changes (id, workspace_id, revision_id, ord, op_id, entity_type, entity_id, change_kind, before, after)
              VALUES (?, ?, ?, ?, NULL, 'node', ?, 'baseline', NULL, ?)`,
        params: [this.newId(), this.ws, revId, ord++, node.id, JSON.stringify(node)],
      });
      if (node.frontier) {
        statements.push({
          sql: `INSERT INTO graph_revision_changes (id, workspace_id, revision_id, ord, op_id, entity_type, entity_id, change_kind, before, after)
                VALUES (?, ?, ?, ?, NULL, 'frontier', ?, 'baseline', NULL, ?)`,
          params: [this.newId(), this.ws, revId, ord++, node.id, JSON.stringify(node.frontier)],
        });
      }
    }
    for (const edge of graph.edges) {
      statements.push({
        sql: `INSERT INTO graph_revision_changes (id, workspace_id, revision_id, ord, op_id, entity_type, entity_id, change_kind, before, after)
              VALUES (?, ?, ?, ?, NULL, 'edge', ?, 'baseline', NULL, ?)`,
        params: [this.newId(), this.ws, revId, ord++, edge.id, JSON.stringify(edge)],
      });
    }

    statements.push({
      sql: `INSERT OR IGNORE INTO graph_cursors (workspace_id, name, revision_seq, updated_at) VALUES (?, 'last_seen', 0, ?)`,
      params: [this.ws, ts],
    });

    try {
      await this.db.batch(statements);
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

    return {
      id: revId,
      seq: 0,
      parentSeq: null,
      baseSeq: null,
      kind: "baseline",
      actorType: "human",
      proposalId: null,
      sessionId: null,
      historyComplete,
      summary,
      createdAt: ts,
      label: baselineLabel(ts, historyComplete),
    };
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

    return this.withManualRetry(async () => {
      const parent = input.parent ? await this.requireNode(input.parent.nodeId) : null;
      const proposalId = parent?.proposalId ?? null;
      const useRevisions = proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? await this.ensureBaseline() : null;

      const ts = this.timestamp();
      const session = await this.getActiveSession();
      let x = input.x ?? null;
      let y = input.y ?? null;
      if (x == null && y == null && parent && parent.x != null && parent.y != null) {
        const siblings = await this.db.all<{ x: number | null; y: number | null }>(
          `SELECT x, y FROM nodes WHERE workspace_id = ? AND (proposal_id IS NULL OR proposal_id = ?)`,
          [this.ws, proposalId ?? ""],
        );
        const placed = positionNear({ x: parent.x, y: parent.y }, siblings);
        x = placed.x;
        y = placed.y;
      }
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
        claimAttribution: input.claimAttribution
          ? sanitizeClaimAttribution(input.claimAttribution, "human")
          : { origin: "personal", speaker: null, evidence: null },
        x,
        y,
        pinned: input.pinned ?? false,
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
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
      }

      statements.push(...this.insertNode(node, "human", session, null, ts, revId));
      if (parent && edge) {
        statements.push(...this.insertEdge(edge, "human", session, ts, revId), ...this.touchFrontier(parent, ts));
      }
      for (const ch of changes) statements.push(this.insertRevisionChangeStmt(ch));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return { node, edge };
    });
  }

  async updateNode(id: string, patch: NodePatch): Promise<ExplorationNode> {
    if (patch.title !== undefined && !patch.title.trim()) throw new ValidationError("title cannot be empty");
    if (patch.confidence != null && (patch.confidence < 0 || patch.confidence > 1)) {
      throw new ValidationError("confidence must be between 0 and 1");
    }

    return this.withManualRetry(async () => {
      const before = await this.requireNode(id);
      const ts = this.timestamp();
      const after: ExplorationNode = { ...before, ...patch, title: patch.title?.trim() ?? before.title, updatedAt: ts };
      const textChanged = after.title !== before.title || after.body !== before.body;
      if (textChanged && before.authorship === "ai") after.authorship = "mixed";
      if (after.frontier) after.frontier = { ...after.frontier, lastExploredAt: ts };

      const knowledgeChanged = !nodeKnowledgeEqual(before, after);
      const useRevisions = before.proposalId === null && knowledgeChanged && (await this.hasRevisionSchema());
      const head = useRevisions ? await this.ensureBaseline() : null;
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
          changes: [change],
        }).summary;
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
      }

      statements.push(
        {
          sql: `UPDATE nodes SET type = ?, title = ?, body = ?, status = ?, stop_note = ?, confidence = ?, domain = ?,
                source_refs = ?, x = ?, y = ?, pinned = ?, authorship = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`,
          params: [
            after.type,
            after.title,
            after.body,
            after.status,
            after.stopNote,
            after.confidence,
            after.domain,
            JSON.stringify(after.sourceRefs),
            after.x,
            after.y,
            after.pinned ? 1 : 0,
            after.authorship,
            ts,
            id,
            this.ws,
          ],
        },
        ...this.touchFrontier(before, ts),
        this.event(session, "human", "updated", "node", id, before, after, ts, revId),
      );
      if (JSON.stringify(contentOf(before)) !== JSON.stringify(contentOf(after))) {
        const previous = await this.latestRevisionId(id);
        statements.push(this.revision(after, "human", { generationType: "human" }, session, previous, ts));
      }
      if (change) statements.push(this.insertRevisionChangeStmt(change));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return after;
    });
  }

  async deleteNode(id: string): Promise<void> {
    await this.withManualRetry(async () => {
      const before = await this.requireNode(id);
      const edges = await this.edgesTouching([id]);
      const acceptedEdges = edges.filter((e) => e.proposalId === null);
      const anchorRows = await this.db.all<NodeSourceAnchorRow>(
        `SELECT * FROM node_source_anchors WHERE workspace_id = ? AND node_id = ?`,
        [this.ws, id],
      );
      const useRevisions = before.proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? await this.ensureBaseline() : null;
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
          changes,
        }).summary;
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
      }

      statements.push(
        ...edges.map((e) => this.event(session, "human", "deleted", "edge", e.id, e, null, ts, revId)),
        { sql: `DELETE FROM edges WHERE workspace_id = ? AND (source_node_id = ? OR target_node_id = ?)`, params: [this.ws, id, id] },
        { sql: `DELETE FROM frontiers WHERE node_id = ?`, params: [id] },
        { sql: `DELETE FROM node_source_anchors WHERE workspace_id = ? AND node_id = ?`, params: [this.ws, id] },
        { sql: `DELETE FROM nodes WHERE id = ? AND workspace_id = ?`, params: [id, this.ws] },
        this.event(session, "human", "deleted", "node", id, before, null, ts, revId),
        ...changes.map((ch) => this.insertRevisionChangeStmt(ch)),
      );

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
    });
  }

  async mergeNodes(fromId: string, intoId: string): Promise<ExplorationNode> {
    if (fromId === intoId) throw new ValidationError("cannot merge a node into itself");

    return this.withManualRetry(async () => {
      const [from, into] = await Promise.all([this.requireNode(fromId), this.requireNode(intoId)]);
      const useRevisions = into.proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? await this.ensureBaseline() : null;
      const revId = useRevisions ? this.newId() : null;
      const ts = this.timestamp();
      const session = await this.getActiveSession();

      const edges = await this.edgesTouching([fromId, intoId]);
      const kept = new Set(edges.filter((e) => e.sourceId !== fromId && e.targetId !== fromId).map(edgeKey));

      const entityStmts: SqlStatement[] = [];
      const changes: GraphRevisionChange[] = [];
      let ord = 0;
      const nextSeq = head ? head.seq + 1 : 0;

      for (const e of edges.filter((e) => e.sourceId === fromId || e.targetId === fromId)) {
        const moved = { ...e, sourceId: e.sourceId === fromId ? intoId : e.sourceId, targetId: e.targetId === fromId ? intoId : e.targetId };
        if (moved.sourceId === moved.targetId || kept.has(edgeKey(moved))) {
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
              cause: { mergedInto: intoId },
              before: e,
              after: null,
            });
          }
        } else {
          kept.add(edgeKey(moved));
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
              cause: { mergedInto: intoId },
              before: e,
              after: moved,
            });
          }
        }
      }

      const fromAnchors = await this.db.all<NodeSourceAnchorRow>(
        `SELECT * FROM node_source_anchors WHERE workspace_id = ? AND node_id = ?`,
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
            cause: { mergedInto: intoId },
            before: anchor,
            after: movedAnchor,
          });
        }
      }
      const primaryAnchor = from.provenance.anchor;
      if (primaryAnchor && from.proposalId === null && useRevisions && revId) {
        const anchorId = this.newId();
        const materialized: NodeSourceAnchor = {
          id: anchorId,
          nodeId: intoId,
          sourceId: from.provenance.sourceId ?? "",
          anchor: primaryAnchor,
          claimAttribution: from.claimAttribution,
          revisionId: revId,
          createdAt: ts,
        };
        entityStmts.push({
          sql: `INSERT INTO node_source_anchors (id, workspace_id, node_id, source_id, line_start, line_end, quote, claim_origin, claim_speaker, claim_evidence, revision_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            anchorId,
            this.ws,
            intoId,
            materialized.sourceId,
            primaryAnchor.lineStart,
            primaryAnchor.lineEnd,
            primaryAnchor.quote,
            materialized.claimAttribution.origin,
            materialized.claimAttribution.speaker,
            materialized.claimAttribution.evidence,
            revId,
            ts,
          ],
        });
        changes.push({
          id: this.newId(),
          revisionId: revId,
          revisionSeq: nextSeq,
          ord: ord++,
          opId: null,
          entityType: "anchor",
          entityId: anchorId,
          changeKind: "created",
          cause: { mergedInto: intoId },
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
          sql: `UPDATE nodes SET source_refs = ?, claim_origin = ?, claim_speaker = ?, claim_evidence = ?, provenance = ?, updated_at = ?
                WHERE id = ? AND workspace_id = ?`,
          params: [
            JSON.stringify(sourceRefs),
            claimAttribution.origin,
            claimAttribution.speaker,
            claimAttribution.evidence,
            JSON.stringify(provenance),
            ts,
            intoId,
            this.ws,
          ],
        },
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
          changes,
        }).summary;
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
      }
      statements.push(...entityStmts, ...changes.map((ch) => this.insertRevisionChangeStmt(ch)));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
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
      const [source, target] = await Promise.all([this.requireNode(input.sourceId), this.requireNode(input.targetId)]);
      const duplicate = await this.db.first<EdgeRow>(
        `SELECT * FROM edges WHERE workspace_id = ? AND source_node_id = ? AND target_node_id = ? AND type = ?`,
        [this.ws, input.sourceId, input.targetId, input.type],
      );
      if (duplicate) return toEdge(duplicate);

      const proposalId = source.proposalId ?? target.proposalId;
      const useRevisions = proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? await this.ensureBaseline() : null;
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
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
      }

      statements.push(...this.insertEdge(edge, "human", session, ts, revId), ...this.touchFrontier(source, ts));
      if (change) statements.push(this.insertRevisionChangeStmt(change));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return edge;
    });
  }

  async updateEdge(id: string, type: EdgeType): Promise<ExplorationEdge> {
    return this.withManualRetry(async () => {
      const before = await this.requireEdge(id);
      const after = { ...before, type };
      const changed = before.type !== type;
      const useRevisions = before.proposalId === null && changed && (await this.hasRevisionSchema());
      const head = useRevisions ? await this.ensureBaseline() : null;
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
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
      }

      statements.push(
        { sql: `UPDATE edges SET type = ? WHERE id = ? AND workspace_id = ?`, params: [type, id, this.ws] },
        this.event(session, "human", "updated", "edge", id, before, after, ts, revId),
      );
      if (change) statements.push(this.insertRevisionChangeStmt(change));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return after;
    });
  }

  async deleteEdge(id: string): Promise<void> {
    await this.withManualRetry(async () => {
      const before = await this.requireEdge(id);
      const useRevisions = before.proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? await this.ensureBaseline() : null;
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
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
      }

      statements.push(
        { sql: `DELETE FROM edges WHERE id = ? AND workspace_id = ?`, params: [id, this.ws] },
        this.event(session, "human", "deleted", "edge", id, before, null, ts, revId),
      );
      if (change) statements.push(this.insertRevisionChangeStmt(change));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
    });
  }

  async setFrontier(nodeId: string, input: FrontierInput): Promise<ExplorationNode> {
    return this.withManualRetry(async () => {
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
      const head = useRevisions ? await this.ensureBaseline() : null;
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
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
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

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return { ...node, frontier: after };
    });
  }

  async clearFrontier(nodeId: string): Promise<ExplorationNode> {
    return this.withManualRetry(async () => {
      const node = await this.requireNode(nodeId);
      if (!node.frontier) return node;
      const useRevisions = node.proposalId === null && (await this.hasRevisionSchema());
      const head = useRevisions ? await this.ensureBaseline() : null;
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
        statements.push(this.insertGraphRevisionStmt(revId, nextSeq, head.seq, null, "manual", "human", null, session, null, summary, ts, head.createdAt));
      }

      statements.push(
        { sql: `DELETE FROM frontiers WHERE node_id = ?`, params: [nodeId] },
        this.event(session, "human", "deleted", "frontier", nodeId, node.frontier, null, ts, revId),
      );
      if (change) statements.push(this.insertRevisionChangeStmt(change));

      try {
        await this.db.batch(statements);
      } catch (err) {
        if (useRevisions && isUniqueConstraintError(err)) throw new ConflictError("head moved concurrently", "HEAD_MOVED");
        throw err;
      }
      return { ...node, frontier: null };
    });
  }

  /** Lazily backfills content_hash for legacy sources and finds any existing source matching contentHash. */
  private async resolveOrReuseSource(
    sourceInput: { kind: Source["kind"]; origin?: Source["origin"]; name: string; content: string },
    ts: string,
  ): Promise<{ sourceId: string; contentHash: string; insertStmt: SqlStatement | null; sourceHashesById: Map<string, string> }> {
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
      if (!matchedId && h === contentHash) matchedId = s.id;
    }

    if (backfillStmts.length > 0) {
      await this.db.batch(backfillStmts);
    }

    if (matchedId) {
      return { sourceId: matchedId, contentHash, insertStmt: null, sourceHashesById };
    }

    const sourceId = this.newId();
    const sourceOrigin = normalizeSourceOrigin(sourceInput.origin);
    sourceHashesById.set(sourceId, contentHash);
    return {
      sourceId,
      contentHash,
      sourceHashesById,
      insertStmt: {
        sql: `INSERT INTO sources (id, workspace_id, kind, origin, name, content, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [sourceId, this.ws, sourceInput.kind, sourceOrigin, sourceInput.name, sourceInput.content, contentHash, ts],
      },
    };
  }

  private async loadExistingAnchorsByNodeId(): Promise<Map<string, NodeSourceAnchor[]>> {
    const rows = await this.db.all<NodeSourceAnchorRow>(
      `SELECT * FROM node_source_anchors WHERE workspace_id = ? ORDER BY created_at`,
      [this.ws],
    );
    const map = new Map<string, NodeSourceAnchor[]>();
    for (const r of rows) {
      const a = toNodeSourceAnchor(r);
      const arr = map.get(a.nodeId);
      if (arr) arr.push(a);
      else map.set(a.nodeId, [a]);
    }
    return map;
  }

  async createProposal(input: NewProposal): Promise<Proposal> {
    const { extraction } = input;
    if (extraction.nodes.length === 0) throw new ValidationError("nothing to extract from this source");

    if (!(await this.hasRevisionSchema())) {
      return this.createProposalLegacy(input);
    }
    const creationHash = input.idempotencyKey
      ? await sha256Hex(canonicalJson({ endpoint: input.inputKind ?? "import", source: input.source, domain: input.domain, attachTo: input.attachTo ?? null }))
      : null;
    if (input.idempotencyKey && creationHash) {
      const existing = await this.db.first<{ request_hash: string; response_body: string }>(
        `SELECT request_hash, response_body FROM proposal_creation_requests WHERE workspace_id = ? AND idempotency_key = ?`,
        [this.ws, input.idempotencyKey],
      );
      if (existing) {
        if (existing.request_hash !== creationHash) {
          throw new UnprocessableError("idempotency key reused with a different request", "IDEMPOTENCY_KEY_REUSED");
        }
        return JSON.parse(existing.response_body) as Proposal;
      }
    }

    const head = await this.ensureBaseline();
    const ts = this.timestamp();
    const session = await this.getActiveSession();
    const acceptedGraph = await this.getGraph();
    const existingAnchorsByNodeId = await this.loadExistingAnchorsByNodeId();
    const { sourceId, contentHash, insertStmt, sourceHashesById } = await this.resolveOrReuseSource(input.source, ts);

    const adapted = extractionToPatch(extraction, acceptedGraph, {
      sourceId,
      sourceContentHash: contentHash,
      domain: input.domain,
      sourceHashesById,
      existingAnchorsByNodeId,
      mergeCandidates: input.mergeCandidates,
      attachTo: input.attachTo,
      newId: () => this.newId(),
    });

    const proposalId = this.newId();
    const sourceOrigin = normalizeSourceOrigin(input.source.origin);
    const inputKind = input.inputKind ?? (input.attachTo ? "explore_next" : "import");

    // No-op import: store as `no_change`, 0 ops, no revision.
    if (adapted.operations.length === 0) {
      const proposal: Proposal = {
        id: proposalId,
        sourceId,
        sourceName: input.source.name,
        sourceOrigin,
        status: "no_change",
        domain: input.domain,
        extractor: extraction.extractor,
        mergeCandidates: [],
        baseRevisionSeq: head.seq,
        inputBaseRevisionSeq: head.seq,
        reviewBaseRevisionSeq: head.seq,
        inputBaseKind: "recorded",
        inputKind,
        operationCount: 0,
        createdAt: ts,
        resolvedAt: ts,
      };
      const stmts: SqlStatement[] = [];
      if (insertStmt) stmts.push(insertStmt);
      stmts.push(
        {
          sql: `INSERT INTO proposals (id, workspace_id, source_id, status, domain, extractor, merge_candidates, base_revision_seq, input_base_revision_seq, review_base_revision_seq, input_base_kind, input_kind, created_at, resolved_at)
                VALUES (?, ?, ?, 'no_change', ?, ?, '[]', ?, ?, ?, 'recorded', ?, ?, ?)`,
          params: [proposalId, this.ws, sourceId, input.domain, JSON.stringify(extraction.extractor), head.seq, head.seq, head.seq, inputKind, ts, ts],
        },
        this.event(session, extraction.extractor.model ? "ai" : "human", "created", "proposal", proposalId, null, proposal, ts),
      );
      if (input.idempotencyKey && creationHash) stmts.push(this.creationReceipt(input.idempotencyKey, creationHash, proposalId, proposal));
      await this.db.batch(stmts);
      return proposal;
    }

    const attachParent = input.attachTo ? await this.requireNode(input.attachTo.nodeId) : null;
    const occupied: Array<{ x: number | null; y: number | null }> =
      attachParent && attachParent.x != null && attachParent.y != null
        ? acceptedGraph.nodes.map((n) => ({ x: n.x, y: n.y }))
        : [];

    const proposal: Proposal = {
      id: proposalId,
      sourceId,
      sourceName: input.source.name,
      sourceOrigin,
      status: "open",
      domain: input.domain,
      extractor: extraction.extractor,
      mergeCandidates: adapted.mergeCandidates,
      baseRevisionSeq: head.seq,
      inputBaseRevisionSeq: head.seq,
      reviewBaseRevisionSeq: head.seq,
      inputBaseKind: "recorded",
      inputKind,
      operationCount: adapted.operations.length,
      createdAt: ts,
      resolvedAt: null,
    };

    const baseProvenance = (generationType: GenerationType, extra: Partial<Provenance> = {}): Provenance => ({
      generationType,
      sourceId,
      ...extractorProvenance(extraction.extractor),
      ...(session ? { sessionId: session.id } : {}),
      ...extra,
    });

    const statements: SqlStatement[] = [];
    if (insertStmt) statements.push(insertStmt);
    statements.push({
      sql: `INSERT INTO proposals (id, workspace_id, source_id, status, domain, extractor, merge_candidates, base_revision_seq, input_base_revision_seq, review_base_revision_seq, input_base_kind, input_kind, created_at)
            VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, 'recorded', ?, ?)`,
      params: [
        proposalId,
        this.ws,
        sourceId,
        input.domain,
        JSON.stringify(extraction.extractor),
        JSON.stringify(adapted.mergeCandidates),
        head.seq,
        head.seq,
        head.seq,
        inputKind,
        ts,
      ],
    });

    let ord = 0;
    for (const opInput of adapted.operations) {
      const opId = opInput.opId ?? this.newId();
      const dependsOn = opInput.dependsOn ?? [];

      if (opInput.kind === "add_node") {
        const spec = opInput.node;
        const generationType = spec.generationType ?? "import";
        const authorship = authorshipOf(generationType);
        const actor: ActorType = authorship === "ai" ? "ai" : "human";
        let x = spec.x ?? null;
        let y = spec.y ?? null;
        if (x == null && y == null && attachParent && attachParent.x != null && attachParent.y != null) {
          const placed = positionNear({ x: attachParent.x, y: attachParent.y }, occupied);
          x = placed.x;
          y = placed.y;
          occupied.push(placed);
        }
        const nodeId = spec.id ?? this.newId();
        const node: ExplorationNode = {
          id: nodeId,
          proposalId,
          type: spec.type,
          title: spec.title,
          body: spec.body ?? "",
          status: spec.status ?? "open",
          stopNote: spec.stopNote ?? null,
          confidence: spec.confidence ?? null,
          domain: spec.domain ?? input.domain,
          sourceRefs: [sourceId],
          claimAttribution: sanitizeClaimAttribution(spec.claimAttribution, generationType),
          x,
          y,
          pinned: false,
          createdAt: ts,
          updatedAt: ts,
          frontier: spec.frontier
            ? {
                potential: spec.frontier.potential ?? null,
                uncertainty: spec.frontier.uncertainty ?? null,
                nextAction: spec.frontier.nextAction ?? null,
                blockedBy: spec.frontier.blockedBy ?? null,
                reopenCondition: spec.frontier.reopenCondition ?? null,
                lastExploredAt: ts,
                authorship,
                generationType,
                approvedByHuman: false,
              }
            : null,
          authorship,
          provenance: baseProvenance(generationType, spec.anchor ? { anchor: spec.anchor } : {}),
          approvedByHuman: false,
          approvedAt: null,
        };
        statements.push(...this.insertNode(node, actor, session, null, ts));
        if (node.frontier) statements.push(this.insertFrontier(node.id, node.frontier, ts));
        const addNodeOp: PatchOp = {
          kind: "add_node",
          nodeId,
          ...(opInput.possibleDuplicateOf ? { possibleDuplicateOf: opInput.possibleDuplicateOf } : {}),
        };
        statements.push(this.insertProposalOpStmt(opId, proposalId, ord++, addNodeOp, dependsOn, "pending", null, ts, originalOpPayload(addNodeOp, new Map([[node.id, node]]), new Map())));
      } else if (opInput.kind === "add_edge") {
        const spec = opInput.edge;
        const generationType = spec.generationType ?? "import";
        const edgeId = spec.id ?? this.newId();
        const edge: ExplorationEdge = {
          id: edgeId,
          proposalId,
          sourceId: spec.sourceId,
          targetId: spec.targetId,
          type: spec.type,
          createdAt: ts,
          authorship: authorshipOf(generationType),
          provenance: baseProvenance(generationType),
          approvedByHuman: false,
          approvedAt: null,
        };
        statements.push(...this.insertEdge(edge, edge.authorship === "ai" ? "ai" : "human", session, ts));
        const addEdgeOp: PatchOp = { kind: "add_edge", edgeId };
        statements.push(this.insertProposalOpStmt(opId, proposalId, ord++, addEdgeOp, dependsOn, "pending", null, ts, originalOpPayload(addEdgeOp, new Map(), new Map([[edge.id, edge]]))));
      } else if (opInput.kind === "attach_source") {
        const op: PatchOp = {
          kind: "attach_source",
          nodeId: opInput.nodeId,
          sourceId: opInput.sourceId ?? sourceId,
          anchor: opInput.anchor ?? null,
          claimAttribution: sanitizeClaimAttribution(opInput.claimAttribution, "import"),
        };
        statements.push(this.insertProposalOpStmt(opId, proposalId, ord++, op, dependsOn, "pending", null, ts, JSON.stringify(op)));
      }
    }

    statements.push(this.event(session, extraction.extractor.model ? "ai" : "human", "created", "proposal", proposalId, null, proposal, ts));
    if (input.idempotencyKey && creationHash) statements.push(this.creationReceipt(input.idempotencyKey, creationHash, proposalId, proposal));
    await this.db.batch(statements);
    return proposal;
  }

  /** Pre-0004 fallback used only when a legacy 0001–0003 DB has not been migrated to 0004 yet. */
  private async createProposalLegacy(input: NewProposal): Promise<Proposal> {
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
        claimAttribution: sanitizeClaimAttribution(extracted.claimAttribution, extracted.generationType),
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

  async createPatchProposal(input: NewPatchProposal): Promise<PatchProposalResult> {
    if (input.idempotencyKey) {
      const existing = await this.db.first<{ request_hash: string; response_body: string }>(
        `SELECT request_hash, response_body FROM proposal_creation_requests WHERE workspace_id = ? AND idempotency_key = ?`,
        [this.ws, input.idempotencyKey],
      );
      const requestHash = await sha256Hex(canonicalJson(creationRequest(input)));
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new UnprocessableError("idempotency key reused with a different request", "IDEMPOTENCY_KEY_REUSED");
        }
        return JSON.parse(existing.response_body) as PatchProposalResult;
      }
    }
    const head = await this.ensureBaseline();
    const ts = this.timestamp();
    const session = await this.getActiveSession();
    const acceptedGraph = await this.getGraph();
    const acceptedNodes = new Map(acceptedGraph.nodes.map((n) => [n.id, n]));
    const acceptedEdges = new Map(acceptedGraph.edges.map((e) => [e.id, e]));

    // Resolve source
    let sourceId: string;
    let sourceName: string;
    let sourceOrigin: Source["origin"];
    let insertSourceStmt: SqlStatement | null = null;
    if (input.sourceId) {
      const existing = await this.getSource(input.sourceId);
      sourceId = existing.id;
      sourceName = existing.name;
      sourceOrigin = existing.origin;
    } else {
      const srcInput = input.source ?? {
        kind: "text" as const,
        origin: "unknown" as const,
        name: "Typed patch",
        content: JSON.stringify(input.operations),
      };
      const resolved = await this.resolveOrReuseSource(srcInput, ts);
      sourceId = resolved.sourceId;
      sourceName = srcInput.name;
      sourceOrigin = normalizeSourceOrigin(srcInput.origin);
      insertSourceStmt = resolved.insertStmt;
    }

    const existingSources = await this.db.all<{ id: string }>(`SELECT id FROM sources WHERE workspace_id = ?`, [this.ws]);
    const validSourceIds = new Set(existingSources.map((s) => s.id));
    validSourceIds.add(sourceId);

    const proposalId = this.newId();
    const extractor = input.extractor ?? { capabilityId: "typed-patch", capabilityVersion: "1" };
    const domain = input.domain ?? "";
    const inputKind = input.inputKind ?? "patch";

    const draftNodes = new Map<string, ExplorationNode>();
    const draftEdges = new Map<string, ExplorationEdge>();
    const builtOps: PatchOperation[] = [];
    const autoRemoveEdgeOps: PatchOperation[] = [];
    const existingRemoveEdgeByEdgeId = new Map<string, string>();

    // First pass: assign opIds and track explicit remove_edge ops
    const rawWithIds: Array<{ opId: string; item: NewPatchOpInput }> = input.operations.map((item) => {
      const opId = item.opId ?? this.newId();
      if (item.kind === "remove_edge") existingRemoveEdgeByEdgeId.set(item.edgeId, opId);
      return { opId, item };
    });

    // Track add_node nodeId -> opId for auto-dependency checking
    const addNodeOpByNodeId = new Map<string, string>();
    for (const { opId, item } of rawWithIds) {
      if (item.kind === "add_node") {
        const nodeId = item.node.id ?? this.newId();
        item.node = { ...item.node, id: nodeId };
        addNodeOpByNodeId.set(nodeId, opId);
      }
    }

    let ord = 0;
    for (const { opId, item } of rawWithIds) {
      const dependsOn = [...(item.dependsOn ?? [])];
      let patchOp: PatchOp;

      switch (item.kind) {
        case "add_node": {
          const spec = item.node;
          const nodeId = spec.id!;
          const generationType = spec.generationType ?? "import";
          const authorship = authorshipOf(generationType);
          const node: ExplorationNode = {
            id: nodeId,
            proposalId,
            type: spec.type,
            title: spec.title,
            body: spec.body ?? "",
            status: spec.status ?? "open",
            stopNote: spec.stopNote ?? null,
            confidence: spec.confidence ?? null,
            domain: spec.domain ?? domain,
            sourceRefs: [sourceId],
            claimAttribution: sanitizeClaimAttribution(spec.claimAttribution, generationType),
            x: spec.x ?? null,
            y: spec.y ?? null,
            pinned: false,
            createdAt: ts,
            updatedAt: ts,
            frontier: spec.frontier
              ? {
                  potential: spec.frontier.potential ?? null,
                  uncertainty: spec.frontier.uncertainty ?? null,
                  nextAction: spec.frontier.nextAction ?? null,
                  blockedBy: spec.frontier.blockedBy ?? null,
                  reopenCondition: spec.frontier.reopenCondition ?? null,
                  lastExploredAt: ts,
                  authorship,
                  generationType,
                  approvedByHuman: false,
                }
              : null,
            authorship,
            provenance: {
              generationType,
              sourceId,
              ...extractorProvenance(extractor),
              ...(session ? { sessionId: session.id } : {}),
              ...(spec.anchor ? { anchor: spec.anchor } : {}),
            },
            approvedByHuman: false,
            approvedAt: null,
          };
          draftNodes.set(nodeId, node);
          patchOp = {
            kind: "add_node",
            nodeId,
            ...(item.possibleDuplicateOf ? { possibleDuplicateOf: item.possibleDuplicateOf } : {}),
          };
          break;
        }

        case "add_edge": {
          const spec = item.edge;
          const edgeId = spec.id ?? this.newId();
          const generationType = spec.generationType ?? "import";
          const edge: ExplorationEdge = {
            id: edgeId,
            proposalId,
            sourceId: spec.sourceId,
            targetId: spec.targetId,
            type: spec.type,
            createdAt: ts,
            authorship: authorshipOf(generationType),
            provenance: {
              generationType,
              sourceId,
              ...extractorProvenance(extractor),
              ...(session ? { sessionId: session.id } : {}),
            },
            approvedByHuman: false,
            approvedAt: null,
          };
          draftEdges.set(edgeId, edge);
          patchOp = { kind: "add_edge", edgeId };
          break;
        }

        case "update_node": {
          const target = acceptedNodes.get(item.nodeId);
          const expect = item.expect ?? (target ? pickExpectFromNode(target, Object.keys(item.set)) : {});
          patchOp = { kind: "update_node", nodeId: item.nodeId, set: item.set, expect };
          break;
        }

        case "remove_node": {
          const target = acceptedNodes.get(item.nodeId);
          // Auto-generate remove_edge ops for any incident accepted edge not explicitly covered (§4.2)
          if (target) {
            for (const e of acceptedGraph.edges) {
              if (e.sourceId !== item.nodeId && e.targetId !== item.nodeId) continue;
              let remEdgeOpId = existingRemoveEdgeByEdgeId.get(e.id);
              if (!remEdgeOpId) {
                remEdgeOpId = this.newId();
                existingRemoveEdgeByEdgeId.set(e.id, remEdgeOpId);
                autoRemoveEdgeOps.push({
                  id: remEdgeOpId,
                  proposalId,
                  ord: ord++,
                  op: { kind: "remove_edge", edgeId: e.id, expect: { type: e.type } },
                  dependsOn: [],
                  status: "pending",
                  decision: null,
                  committedRevisionId: null,
                  committedRevisionSeq: null,
                  createdAt: ts,
                });
              }
              if (!dependsOn.includes(remEdgeOpId)) dependsOn.push(remEdgeOpId);
            }
          }
          const expect = item.expect ?? (target ? { title: target.title, type: target.type } : {});
          patchOp = { kind: "remove_node", nodeId: item.nodeId, expect };
          break;
        }

        case "update_edge": {
          const target = acceptedEdges.get(item.edgeId);
          const expect = item.expect ?? { type: target?.type ?? item.set.type };
          patchOp = { kind: "update_edge", edgeId: item.edgeId, set: item.set, expect };
          break;
        }

        case "remove_edge": {
          const target = acceptedEdges.get(item.edgeId);
          const expect = item.expect ?? { type: target?.type ?? "led_to" };
          patchOp = { kind: "remove_edge", edgeId: item.edgeId, expect };
          break;
        }

        case "merge_nodes": {
          patchOp = { kind: "merge_nodes", fromId: item.fromId, intoId: item.intoId };
          break;
        }

        case "attach_source": {
          const attachSourceId = item.sourceId ?? sourceId;
          patchOp = {
            kind: "attach_source",
            nodeId: item.nodeId,
            sourceId: attachSourceId,
            anchor: item.anchor ?? null,
            claimAttribution: sanitizeClaimAttribution(item.claimAttribution, "import"),
          };
          break;
        }

        case "set_frontier": {
          const target = acceptedNodes.get(item.nodeId);
          const expect = item.expect !== undefined ? item.expect : target ? frontierKnowledge(target.frontier) : null;
          patchOp = { kind: "set_frontier", nodeId: item.nodeId, set: item.set, expect };
          break;
        }

        case "clear_frontier": {
          const target = acceptedNodes.get(item.nodeId);
          const expect = item.expect ?? frontierKnowledge(target?.frontier) ?? {
            potential: null,
            uncertainty: null,
            nextAction: null,
            blockedBy: null,
            reopenCondition: null,
          };
          patchOp = { kind: "clear_frontier", nodeId: item.nodeId, expect };
          break;
        }

        case "set_status": {
          const target = acceptedNodes.get(item.nodeId);
          const expect = item.expect ?? { status: target?.status ?? "open" };
          patchOp = { kind: "set_status", nodeId: item.nodeId, status: item.status, stopNote: item.stopNote ?? null, expect };
          break;
        }
      }

      builtOps.push({
        id: opId,
        proposalId,
        ord: ord++,
        op: patchOp,
        dependsOn,
        status: "pending",
        decision: null,
        committedRevisionId: null,
        committedRevisionSeq: null,
        createdAt: ts,
      });
    }

    const allOps = [...autoRemoveEdgeOps, ...builtOps].map((o, idx) => ({ ...o, ord: idx }));

    // Validate entire patch before persisting anything (§4.2)
    const validation = validatePatch(allOps, acceptedGraph, draftNodes, draftEdges, {
      validSourceIds,
      producingClaimOrigin: input.producingClaimOrigin,
    });
    if (!validation.valid) {
      throw new UnprocessableError(
        `patch validation failed: ${validation.errors.map((e) => e.message).join("; ")}`,
        "INVALID_PATCH",
        { errors: validation.errors },
      );
    }

    const status = allOps.length === 0 ? "no_change" : "open";
    const inputPatchHash = await sha256Hex(canonicalJson(allOps.map((op) => ({
      opId: op.id,
      ord: op.ord,
      originalKind: op.op.kind,
      originalPayload: JSON.parse(originalOpPayload(op.op, draftNodes, draftEdges)),
    }))));
    const proposal: Proposal = {
      id: proposalId,
      sourceId,
      sourceName,
      sourceOrigin,
      status,
      domain,
      extractor,
      mergeCandidates: input.mergeCandidates ?? [],
      baseRevisionSeq: head.seq,
      inputBaseRevisionSeq: head.seq,
      reviewBaseRevisionSeq: head.seq,
      inputBaseKind: "recorded",
      inputPatchHash,
      inputKind,
      operationCount: allOps.length,
      createdAt: ts,
      resolvedAt: status === "no_change" ? ts : null,
    };

    const statements: SqlStatement[] = [];
    if (insertSourceStmt) statements.push(insertSourceStmt);
    statements.push({
      sql: `INSERT INTO proposals (id, workspace_id, source_id, status, domain, extractor, merge_candidates, base_revision_seq, input_base_revision_seq, review_base_revision_seq, input_base_kind, input_patch_hash, input_kind, created_at, resolved_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?, ?)`,
      params: [
        proposalId,
        this.ws,
        sourceId,
        status,
        domain,
        JSON.stringify(extractor),
        JSON.stringify(proposal.mergeCandidates),
        head.seq,
        head.seq,
        head.seq,
        inputPatchHash,
        inputKind,
        ts,
        proposal.resolvedAt,
      ],
    });

    for (const node of draftNodes.values()) {
      const actor: ActorType = node.authorship === "ai" ? "ai" : "human";
      statements.push(...this.insertNode(node, actor, session, null, ts));
      if (node.frontier) statements.push(this.insertFrontier(node.id, node.frontier, ts));
    }
    for (const edge of draftEdges.values()) {
      const actor: ActorType = edge.authorship === "ai" ? "ai" : "human";
      statements.push(...this.insertEdge(edge, actor, session, ts));
    }
    for (const op of allOps) {
      statements.push(this.insertProposalOpStmt(op.id, proposalId, op.ord, op.op, op.dependsOn, op.status, op.decision, ts, originalOpPayload(op.op, draftNodes, draftEdges)));
    }
    statements.push(this.event(session, "human", "created", "proposal", proposalId, null, proposal, ts));
    const preview = this.buildDraftPreview(proposal, head, head, acceptedGraph, allOps, draftNodes, draftEdges);
    const created = { proposal, operations: allOps, preview };
    if (input.idempotencyKey) {
      statements.push({
        sql: `INSERT INTO proposal_creation_requests (workspace_id, idempotency_key, request_hash, proposal_id, response_status, response_body)
              VALUES (?, ?, ?, ?, 201, ?)`,
        params: [this.ws, input.idempotencyKey, await sha256Hex(canonicalJson(creationRequest(input))), proposalId, JSON.stringify(created)],
      });
    }
    await this.db.batch(statements);
    return created;
  }

  private buildDraftPreview(
    proposal: Proposal,
    baseRev: GraphRevision,
    headRev: GraphRevision,
    acceptedAtHead: Graph,
    allOps: readonly PatchOperation[],
    draftNodes: ReadonlyMap<string, ExplorationNode>,
    draftEdges: ReadonlyMap<string, ExplorationEdge>,
  ): GraphDiff {
    const reviewBase = proposal.reviewBaseRevisionSeq ?? proposal.baseRevisionSeq ?? baseRev.seq;
    const pending = allOps.filter((o) => o.status === "pending" || o.status === "conflict");
    const blocked = headRev.seq > reviewBase
      ? pending.filter((op) => op.status === "conflict").map((op) => ({
          opId: op.id,
          entityId: op.conflict?.entityId,
          changedInSeq: op.conflict?.changedInSeq,
          reason: op.conflict?.reason ?? "operation is in conflict",
          before: op.conflict?.before,
          after: op.conflict?.after,
        }))
      : [];
    const blockedIds = new Set(blocked.map((b) => b.opId));
    const approvable = pending.filter((op) => !blockedIds.has(op.id) && op.status === "pending");
    const applied = applyPatch(acceptedAtHead, approvable, draftNodes, draftEdges, {
      ts: this.timestamp(),
      revisionId: `preview:${proposal.id}`,
      revisionSeq: headRev.seq + 1,
      newId: () => this.newId(),
    });
    const reviewLogSeq = 0;
    return computeGraphDiff({
      from: toRevisionRef(headRev),
      to: { kind: "draft", proposalId: proposal.id, baseSeq: reviewBase, headSeq: headRev.seq, reviewLogSeq, part: "pending", state: blocked.length ? "conflicted" : headRev.seq > reviewBase ? "rebasable" : "current" },
      fromRef: `r${headRev.seq}`,
      toRef: `d${proposal.id}.${reviewLogSeq}`,
      label: `Input: ${proposal.sourceName} (base rev ${reviewBase})`,
      stateAtFrom: acceptedAtHead,
      changes: applied.changes,
      blocked,
    });
  }

  /** Replays the immutable original ops on the recorded input base (never draft rows). */
  private async projectOriginal(proposal: Proposal) {
    const inputBase = proposal.inputBaseRevisionSeq ?? proposal.baseRevisionSeq ?? 0;
    const [baseRev, stateAtFrom, rows] = await Promise.all([
      this.requireGraphRevision(inputBase),
      this.getGraphAt(inputBase),
      this.db.all<ProposalOperationRow>(
        `SELECT * FROM proposal_operations WHERE workspace_id = ? AND proposal_id = ? ORDER BY ord`,
        [this.ws, proposal.id],
      ),
    ]);
    const draftNodes = new Map<string, ExplorationNode>();
    const draftEdges = new Map<string, ExplorationEdge>();
    const ops: PatchOperation[] = [];
    for (const row of rows) {
      const original = JSON.parse(row.original_payload || row.payload || "{}") as Record<string, unknown>;
      const kind = (row.original_kind || row.kind) as PatchOp["kind"];
      if (kind === "add_node" && original.node && typeof original.node === "object") {
        const node = original.node as ExplorationNode;
        draftNodes.set(node.id, node);
      }
      if (kind === "add_edge" && original.edge && typeof original.edge === "object") {
        const edge = original.edge as ExplorationEdge;
        draftEdges.set(edge.id, edge);
      }
      ops.push({
        ...toPatchOperation({ ...row, kind, payload: row.original_payload || row.payload }),
        status: "pending",
      });
    }
    let n = 0;
    const applied = applyPatch(stateAtFrom, ops, draftNodes, draftEdges, {
      ts: proposal.createdAt,
      revisionId: `proposed:${proposal.id}`,
      revisionSeq: inputBase + 1,
      newId: () => `proposed:${proposal.id}:${n++}`,
    });
    return { inputBase, baseRev, stateAtFrom, applied };
  }

  private async buildProposedDiff(proposal: Proposal): Promise<GraphDiff> {
    const { inputBase, baseRev, stateAtFrom, applied } = await this.projectOriginal(proposal);
    const proposed = computeGraphDiff({
      from: toRevisionRef(baseRev),
      to: { kind: "draft", proposalId: proposal.id, baseSeq: inputBase, headSeq: inputBase, part: "proposed", reviewLogSeq: 0 },
      fromRef: `r${inputBase}`,
      toRef: `d${proposal.id}.original`,
      omitLiveFields: true,
      label: `Input ${proposal.sourceName}: proposed vs rev ${inputBase}`,
      stateAtFrom,
      changes: applied.changes,
    });
    return proposal.inputPatchHash ? { ...proposed, inputPatchHash: proposal.inputPatchHash } : proposed;
  }

  /** Synthesizes add_node/add_edge operations for legacy pre-0004 open proposals on first access (§3.3). */
  private async ensureProposalOperations(proposal: Proposal): Promise<{ proposal: Proposal; operations: PatchOperation[] }> {
    const rows = await this.db.all<ProposalOperationRow>(
      `SELECT po.*, gr.seq AS committed_revision_seq
       FROM proposal_operations po
       LEFT JOIN graph_revisions gr ON gr.id = po.committed_revision_id
       WHERE po.workspace_id = ? AND po.proposal_id = ?
       ORDER BY po.ord`,
      [this.ws, proposal.id],
    );
    if (rows.length > 0 || proposal.baseRevisionSeq !== null || proposal.status !== "open") {
      return { proposal, operations: rows.map(toPatchOperation) };
    }

    // Legacy open proposal (base_revision_seq IS NULL, 0 stored ops): synthesize from draft rows in one batch.
    const head = await this.ensureBaseline();
    const [nodeRows, edgeRows] = await Promise.all([
      this.db.all<NodeRow>(`${NODE_SELECT} WHERE n.workspace_id = ? AND n.proposal_id = ? ORDER BY n.created_at, n.rowid`, [this.ws, proposal.id]),
      this.db.all<EdgeRow>(`SELECT * FROM edges WHERE workspace_id = ? AND proposal_id = ? ORDER BY created_at, rowid`, [this.ws, proposal.id]),
    ]);
    const ts = this.timestamp();
    const legacyDecision = { at: ts, legacy: true };
    const stmts: SqlStatement[] = [
      { sql: `UPDATE proposals SET base_revision_seq = ?, input_base_revision_seq = ?, review_base_revision_seq = ?, input_base_kind = 'migrated_baseline' WHERE id = ?`, params: [head.seq, head.seq, head.seq, proposal.id] },
    ];
    const synthesized: PatchOperation[] = [];
    const nodeOpIdByNodeId = new Map<string, string>();
    let ord = 0;

    for (const nr of nodeRows) {
      const opId = this.newId();
      nodeOpIdByNodeId.set(nr.id, opId);
      const op: PatchOp = { kind: "add_node", nodeId: nr.id };
      stmts.push(this.insertProposalOpStmt(opId, proposal.id, ord, op, [], "pending", legacyDecision, ts));
      synthesized.push({
        id: opId,
        proposalId: proposal.id,
        ord: ord++,
        op,
        dependsOn: [],
        status: "pending",
        decision: legacyDecision,
        committedRevisionId: null,
        committedRevisionSeq: null,
        createdAt: ts,
      });
    }
    for (const er of edgeRows) {
      const opId = this.newId();
      const dependsOn: string[] = [];
      const srcOp = nodeOpIdByNodeId.get(er.source_node_id);
      const tgtOp = nodeOpIdByNodeId.get(er.target_node_id);
      if (srcOp) dependsOn.push(srcOp);
      if (tgtOp) dependsOn.push(tgtOp);
      const op: PatchOp = { kind: "add_edge", edgeId: er.id };
      stmts.push(this.insertProposalOpStmt(opId, proposal.id, ord, op, dependsOn, "pending", legacyDecision, ts));
      synthesized.push({
        id: opId,
        proposalId: proposal.id,
        ord: ord++,
        op,
        dependsOn,
        status: "pending",
        decision: legacyDecision,
        committedRevisionId: null,
        committedRevisionSeq: null,
        createdAt: ts,
      });
    }

    await this.db.batch(stmts);
    return {
      proposal: {
        ...proposal,
        baseRevisionSeq: head.seq,
        inputBaseRevisionSeq: head.seq,
        reviewBaseRevisionSeq: head.seq,
        inputBaseKind: "migrated_baseline",
      },
      operations: synthesized,
    };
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
    return {
      proposal: {
        ...proposal,
        operationCount: operations.length,
        mergeCandidates: proposal.mergeCandidates.filter((c) => draftIds.has(c.proposedNodeId) && existingIds.has(c.existingNodeId)),
      },
      graph: { nodes: [...nodes, ...existing.filter((n) => linkedIds.includes(n.id))], edges },
      mergeTargets: existing.filter((n) => candidateIds.includes(n.id)),
      operations,
      head: headSeq,
      stale: proposal.baseRevisionSeq !== null && headSeq > proposal.baseRevisionSeq,
    };
  }

  async listProposals(): Promise<Proposal[]> {
    const rows = await this.db.all<ProposalRow>(`${PROPOSAL_SELECT} WHERE p.workspace_id = ? AND p.status = 'open' ORDER BY p.created_at DESC`, [this.ws]);
    return rows.map(toProposal);
  }

  async decideOperations(proposalId: string, input: DecideOperationsInput): Promise<DecideOperationsResult> {
    const head = await this.ensureBaseline();

    // Step 2: Idempotent retry check before any validation/mutation (§4.4)
    const decisionRequest = {
      accept: input.accept ?? null,
      reject: input.reject ?? null,
      includeDependencies: Boolean(input.includeDependencies),
      reason: input.reason ?? null,
    };
    const requestHash = await sha256Hex(canonicalJson(decisionRequest));
    if (input.idempotencyKey) {
      const logged = await this.db.first<{ request_hash: string; result: string }>(
        `SELECT request_hash, result FROM proposal_review_log WHERE workspace_id = ? AND idempotency_key = ?`,
        [this.ws, input.idempotencyKey],
      );
      if (logged) {
        if (logged.request_hash !== requestHash) {
          throw new UnprocessableError("idempotency key reused with a different request", "IDEMPOTENCY_KEY_REUSED");
        }
        return { ...(JSON.parse(logged.result) as DecideOperationsResult), replayed: true };
      }
      const existingRev = await this.db.first<GraphRevisionRow>(
        `SELECT * FROM graph_revisions WHERE workspace_id = ? AND idempotency_key = ?`,
        [this.ws, input.idempotencyKey],
      );
      if (existingRev) {
        const proposal = await this.requireProposal(proposalId);
        return { proposal, revision: toGraphRevision(existingRev), rebased: false, replayed: true };
      }
    }

    const rawProposal = await this.requireOpenProposal(proposalId);
    const { proposal, operations: allOps } = await this.ensureProposalOperations(rawProposal);
    const byId = new Map(allOps.map((o) => [o.id, o]));

    const rejectIds = [...new Set(input.reject ?? [])];
    for (const rid of rejectIds) {
      const op = byId.get(rid);
      if (!op) throw new NotFoundError(`operation ${rid} not found in proposal ${proposalId}`);
      if (op.status !== "pending" && op.status !== "conflict") {
        throw new ValidationError(`operation ${rid} is already ${op.status}`);
      }
    }

    let requestedAcceptIds: string[] = [];
    const explicitAccept = input.accept !== undefined && input.accept !== "all";
    if (input.accept === "all") {
      requestedAcceptIds = allOps.filter((o) => o.status === "pending" && !rejectIds.includes(o.id)).map((o) => o.id);
    } else if (Array.isArray(input.accept)) {
      requestedAcceptIds = [...new Set(input.accept)];
      for (const aid of requestedAcceptIds) {
        const op = byId.get(aid);
        if (!op) throw new NotFoundError(`operation ${aid} not found in proposal ${proposalId}`);
        if (op.status !== "pending" && op.status !== "conflict") {
          throw new ValidationError(`operation ${aid} is already ${op.status}`);
        }
      }
    }

    const rejectSet = new Set(rejectIds);
    for (const aid of requestedAcceptIds) {
      if (rejectSet.has(aid)) throw new ValidationError(`operation ${aid} cannot be both accepted and rejected`);
    }

    if (requestedAcceptIds.length === 0 && rejectIds.length === 0) {
      throw new ValidationError("select at least one operation to accept or reject");
    }

    const observedStatus = new Map<string, string>();
    for (const opId of [...requestedAcceptIds, ...rejectIds]) {
      observedStatus.set(opId, byId.get(opId)!.status);
    }
    // The slot is claimed only after this point. A reject that commits in the window
    // still matches the statuses read above; a zero-row update aborts the whole batch.
    if (this.beforeDecisionCommit) await this.beforeDecisionCommit();
    const reviewSeqRow = await this.db.first<{ seq: number }>(
      `SELECT COALESCE(MAX(seq), -1) AS seq FROM proposal_review_log WHERE proposal_id = ?`,
      [proposalId],
    );
    const reviewSeq = (reviewSeqRow?.seq ?? -1) + 1;
    const ts = this.timestamp();
    const session = await this.getActiveSession();
    const reviewId = this.newId();
    const reviewInsert = (result: unknown, revisionId: string | null): SqlStatement => ({
      sql: `INSERT INTO proposal_review_log (id, workspace_id, proposal_id, seq, action, idempotency_key, request_hash, result, revision_id, created_at)
            VALUES (?, ?, ?, ?, 'decide', ?, ?, ?, ?, ?)`,
      params: [reviewId, this.ws, proposalId, reviewSeq, input.idempotencyKey ?? null, requestHash, JSON.stringify(result), revisionId, ts],
    });
    // A status that no longer matches the read snapshot duplicates the op primary key and aborts the batch.
    const statusGuards = (opIds: string[]): SqlStatement[] => opIds.map((opId) => ({
      sql: `INSERT INTO proposal_operations (id, workspace_id, proposal_id, ord, kind, payload, created_at)
            SELECT id, workspace_id, proposal_id, ord, kind, payload, created_at
            FROM proposal_operations WHERE id = ? AND workspace_id = ? AND status != ?`,
      params: [opId, this.ws, observedStatus.get(opId)!],
    }));

    // Reject-only path: no revision created (§4.4 step 6)
    if (requestedAcceptIds.length === 0 && rejectIds.length > 0) {
      const rejectedDependents = findDependentOps(allOps, rejectSet);
      const remainingActive = allOps.filter((o) => (o.status === "pending" || o.status === "conflict") && !rejectSet.has(o.id));
      const anyAcceptedEarlier = allOps.some((o) => o.status === "accepted");
      const nextStatus: Proposal["status"] =
        remainingActive.length === 0 ? (anyAcceptedEarlier ? "accepted" : "discarded") : "open";
      const nextProposal: Proposal = {
        ...proposal,
        status: nextStatus,
        resolvedAt: nextStatus === "open" ? null : ts,
        mergeCandidates: nextStatus === "open" ? proposal.mergeCandidates : [],
      };
      const statements: SqlStatement[] = [...statusGuards(rejectIds)];
      for (const rid of rejectIds) {
        const dec = { at: ts, ...(input.reason ? { reason: input.reason } : {}) };
        statements.push({
          sql: `UPDATE proposal_operations SET status = 'rejected', decision = ? WHERE id = ? AND workspace_id = ? AND status = ?`,
          params: [JSON.stringify(dec), rid, this.ws, observedStatus.get(rid)!],
        });
      }
      statements.push(
        {
          sql: `UPDATE proposals SET status = ?, resolved_at = ?, merge_candidates = ? WHERE id = ?`,
          params: [nextStatus, nextProposal.resolvedAt, JSON.stringify(nextProposal.mergeCandidates), proposalId],
        },
        this.event(session, "human", nextStatus === "discarded" ? "discarded" : "updated", "proposal", proposalId, proposal, nextProposal, ts),
      );
      const rejectResult = { proposal: nextProposal, revision: null, rebased: false, replayed: false, rejectedDependents };
      statements.push(reviewInsert(rejectResult, null));
      try {
        await this.db.batch(statements);
      } catch (err) {
        if (await this.statusesDrifted(proposalId, observedStatus)) await this.reviewConflict(proposalId, reviewSeq);
        if (isUniqueConstraintError(err) && input.idempotencyKey) {
          const logged = await this.db.first<{ request_hash: string; result: string }>(
            `SELECT request_hash, result FROM proposal_review_log WHERE workspace_id = ? AND idempotency_key = ?`,
            [this.ws, input.idempotencyKey],
          );
          if (logged) {
            if (logged.request_hash !== requestHash) {
              throw new UnprocessableError("idempotency key reused with a different request", "IDEMPOTENCY_KEY_REUSED");
            }
            return { ...(JSON.parse(logged.result) as DecideOperationsResult), replayed: true };
          }
        }
        if (isUniqueConstraintError(err)) {
          await this.reviewConflict(proposalId, reviewSeq);
        }
        throw err;
      }
      return rejectResult;
    }

    // Dependency closure check (§4.2)
    const depCheck = checkSelectionDependencies(allOps, requestedAcceptIds, Boolean(input.includeDependencies));
    if (!depCheck.ok) {
      throw new UnprocessableError(
        "selected operations require unmet dependencies",
        "DEPENDENCY_REQUIRED",
        { missing: depCheck.missing },
      );
    }

    const finalAcceptIds = depCheck.resolvedIds;
    for (const opId of finalAcceptIds) {
      if (!observedStatus.has(opId)) observedStatus.set(opId, byId.get(opId)!.status);
    }
    const finalAcceptSet = new Set(finalAcceptIds);
    const selectedOps = allOps.filter((o) => finalAcceptSet.has(o.id));

    const [{ draftNodes, draftEdges }, acceptedGraph, sourceRows] = await Promise.all([
      this.loadDraftMaps(proposalId),
      this.getGraph(),
      this.db.all<{ id: string }>(`SELECT id FROM sources WHERE workspace_id = ?`, [this.ws]),
    ]);
    const validSourceIds = new Set(sourceRows.map((s) => s.id));

    // Staleness & conflict check (§4.4 step 3)
    const baseSeq = proposal.baseRevisionSeq ?? 0;
    const rebased = head.seq > baseSeq;
    const conflicts: ConflictInfo[] = [];

    // Conflict ops can only be committed after refresh (when base == head) and explicit re-selection (§4.5)
    for (const op of selectedOps) {
      if (op.status === "conflict" && (!explicitAccept || rebased)) {
        conflicts.push(
          op.conflict ?? {
            opId: op.id,
            entityId: [...entitiesTouchedByOp(op.op, draftEdges)][0] ?? op.id,
            changedInSeq: head.seq,
            reason: "operation is in conflict; refresh and re-review before committing",
            before: null,
            after: null,
          },
        );
      }
    }

    if (rebased) {
      const intervening = await this.loadChangesInRange(baseSeq, head.seq);
      const changedEntityMap = new Map<string, GraphRevisionChange>();
      for (const ch of intervening) {
        changedEntityMap.set(ch.entityId, ch);
      }
      for (const op of selectedOps) {
        const touched = entitiesTouchedByOp(op.op, draftEdges);
        for (const eid of touched) {
          const hit = changedEntityMap.get(eid);
          if (hit && !(hit.opId && op.dependsOn.includes(hit.opId))) {
            conflicts.push({
              opId: op.id,
              entityId: eid,
              changedInSeq: hit.revisionSeq ?? head.seq,
              reason: `entity ${eid} was modified in revision ${hit.revisionSeq ?? head.seq}`,
              before: hit.before,
              after: hit.after,
            });
          }
        }
      }
    }

    // Re-validate preconditions and references against current head (pass allOps so already-accepted deps resolve)
    const validation = validatePatch(allOps, acceptedGraph, draftNodes, draftEdges, {
      validSourceIds,
      isHumanEdit: true,
    });
    const selectedErrors = validation.errors.filter((e) => finalAcceptSet.has(e.opId));
    if (selectedErrors.length > 0) {
      for (const err of selectedErrors) {
        if (err.code === "PRECONDITION_FAILED" || err.code === "DANGLING_REFERENCE") {
          const op = byId.get(err.opId);
          const eid = op ? ([...entitiesTouchedByOp(op.op, draftEdges)][0] ?? err.opId) : err.opId;
          if (!conflicts.some((c) => c.opId === err.opId && c.entityId === eid)) {
            conflicts.push({
              opId: err.opId,
              entityId: eid,
              changedInSeq: head.seq,
              reason: err.message,
              before: null,
              after: null,
            });
          }
        } else {
          throw new UnprocessableError(err.message, err.code, { errors: selectedErrors });
        }
      }
    }

    if (conflicts.length > 0) {
      throw new ConflictError("proposal conflicts with newer revisions", "STALE_CONFLICT", {
        head: head.seq,
        base: baseSeq,
        conflicts,
      });
    }

    // Step 4: Apply in memory using the single pure applyPatch function (§4.4)
    const nextSeq = head.seq + 1;
    const revId = this.newId();
    const anchorRows = await this.db.all<NodeSourceAnchorRow>(
      `SELECT * FROM node_source_anchors WHERE workspace_id = ?`,
      [this.ws],
    ).catch(() => [] as NodeSourceAnchorRow[]);
    const applied = applyPatch(acceptedGraph, selectedOps, draftNodes, draftEdges, {
      ts,
      revisionId: revId,
      revisionSeq: nextSeq,
      newId: () => this.newId(),
      anchors: anchorRows.map(toNodeSourceAnchor),
    });
    const summary = computeGraphDiff({
      from: toRevisionRef(head),
      to: { kind: "revision", seq: nextSeq, revisionId: revId, createdAt: ts, historyComplete: true },
      label: `Rev ${nextSeq}`,
      stateAtFrom: acceptedGraph,
      changes: applied.changes,
    }).summary;

    // Step 5: Single atomic batch (§4.4)
    const statements: SqlStatement[] = [
      this.insertGraphRevisionStmt(revId, nextSeq, head.seq, baseSeq, "proposal", "human", proposalId, session, input.idempotencyKey ?? null, summary, ts, head.createdAt),
    ];

    // Promoted draft nodes (chunked for D1 100-param limit)
    for (const chunk of chunkArray(applied.promotedNodeIds)) {
      const marks = chunk.map(() => "?").join(", ");
      statements.push({
        sql: `UPDATE frontiers SET approved_by_human = 1 WHERE node_id IN (${marks})`,
        params: chunk,
      });
      statements.push({
        sql: `UPDATE nodes SET proposal_id = NULL, approved_by_human = 1, approved_at = ? WHERE proposal_id = ? AND workspace_id = ? AND id IN (${marks})`,
        params: [ts, proposalId, this.ws, ...chunk],
      });
    }

    // Promoted draft edges (chunked)
    for (const chunk of chunkArray(applied.promotedEdgeIds)) {
      const marks = chunk.map(() => "?").join(", ");
      statements.push({
        sql: `UPDATE edges SET proposal_id = NULL, approved_by_human = 1, approved_at = ? WHERE proposal_id = ? AND workspace_id = ? AND id IN (${marks})`,
        params: [ts, proposalId, this.ws, ...chunk],
      });
    }

    // Updated accepted nodes
    for (const node of applied.updatedNodes.values()) {
      statements.push({
        sql: `UPDATE nodes SET type = ?, title = ?, body = ?, status = ?, stop_note = ?, confidence = ?, domain = ?,
              source_refs = ?, claim_origin = ?, claim_speaker = ?, claim_evidence = ?, provenance = ?, authorship = ?, updated_at = ?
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
          JSON.stringify(node.provenance),
          node.authorship,
          ts,
          node.id,
          this.ws,
        ],
      });
    }

    // Updated edges
    for (const edge of applied.updatedEdges.values()) {
      statements.push({
        sql: `UPDATE edges SET source_node_id = ?, target_node_id = ?, type = ? WHERE id = ? AND workspace_id = ?`,
        params: [edge.sourceId, edge.targetId, edge.type, edge.id, this.ws],
      });
    }

    // Deleted edges
    for (const chunk of chunkArray([...applied.deletedEdgeIds])) {
      const marks = chunk.map(() => "?").join(", ");
      statements.push({
        sql: `DELETE FROM edges WHERE workspace_id = ? AND id IN (${marks})`,
        params: [this.ws, ...chunk],
      });
    }

    // Deleted frontiers
    for (const chunk of chunkArray([...applied.deletedFrontierNodeIds])) {
      const marks = chunk.map(() => "?").join(", ");
      statements.push({ sql: `DELETE FROM frontiers WHERE node_id IN (${marks})`, params: chunk });
    }

    // Upserted frontiers
    for (const [nodeId, f] of applied.upsertedFrontiers) {
      statements.push({
        sql: `INSERT INTO frontiers (node_id, workspace_id, potential, uncertainty, next_action, blocked_by, reopen_condition,
                authorship, generation_type, approved_by_human, last_explored_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (node_id) DO UPDATE SET potential = excluded.potential, uncertainty = excluded.uncertainty,
                next_action = excluded.next_action, blocked_by = excluded.blocked_by,
                reopen_condition = excluded.reopen_condition, last_explored_at = excluded.last_explored_at, approved_by_human = 1`,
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
      });
    }

    // Deleted nodes
    for (const chunk of chunkArray([...applied.deletedNodeIds])) {
      const marks = chunk.map(() => "?").join(", ");
      statements.push({
        sql: `DELETE FROM nodes WHERE workspace_id = ? AND id IN (${marks})`,
        params: [this.ws, ...chunk],
      });
    }

    // Added source anchors
    for (const anchor of applied.anchorsAdded) {
      statements.push({
        sql: `INSERT INTO node_source_anchors (id, workspace_id, node_id, source_id, line_start, line_end, quote, claim_origin, claim_speaker, claim_evidence, revision_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          anchor.id,
          this.ws,
          anchor.nodeId,
          anchor.sourceId,
          anchor.anchor?.lineStart ?? null,
          anchor.anchor?.lineEnd ?? null,
          anchor.anchor?.quote ?? null,
          anchor.claimAttribution.origin,
          anchor.claimAttribution.speaker,
          anchor.claimAttribution.evidence,
          revId,
          anchor.createdAt,
        ],
      });
    }
    for (const anchor of applied.anchorsUpdated) {
      statements.push({
        sql: `UPDATE node_source_anchors SET node_id = ? WHERE id = ? AND workspace_id = ?`,
        params: [anchor.nodeId, anchor.id, this.ws],
      });
    }
    for (const anchor of applied.anchorsDeleted) {
      statements.push({
        sql: `DELETE FROM node_source_anchors WHERE id = ? AND workspace_id = ?`,
        params: [anchor.id, this.ws],
      });
    }

    // Node revisions for updated nodes
    for (const nr of applied.nodeRevisions) {
      const prevId = await this.latestRevisionId(nr.node.id);
      statements.push(this.revision(nr.node, nr.actorType, { generationType: "human" }, session, prevId, ts));
    }

    // Revision change records
    for (const ch of applied.changes) {
      statements.push(this.insertRevisionChangeStmt(ch));
    }

    // Op statuses
    statements.unshift(...statusGuards([...finalAcceptIds, ...rejectIds]));
    for (const opId of finalAcceptIds) {
      const prev = byId.get(opId)?.decision;
      const dec = { ...(prev ?? {}), at: ts };
      statements.push({
        sql: `UPDATE proposal_operations SET status = 'accepted', decision = ?, committed_revision_id = ? WHERE id = ? AND workspace_id = ? AND status = ?`,
        params: [JSON.stringify(dec), revId, opId, this.ws, observedStatus.get(opId)!],
      });
    }
    for (const opId of rejectIds) {
      const dec = { at: ts, ...(input.reason ? { reason: input.reason } : {}) };
      statements.push({
        sql: `UPDATE proposal_operations SET status = 'rejected', decision = ? WHERE id = ? AND workspace_id = ? AND status = ?`,
        params: [JSON.stringify(dec), opId, this.ws, observedStatus.get(opId)!],
      });
    }

    // Proposal status update
    const remainingActive = allOps.filter((o) => (o.status === "pending" || o.status === "conflict") && !finalAcceptSet.has(o.id) && !rejectSet.has(o.id));
    const allResolved = remainingActive.length === 0;
    const acceptedNodeSet = new Set(applied.promotedNodeIds);
    const remainingCandidates = allResolved ? [] : proposal.mergeCandidates.filter((c) => !acceptedNodeSet.has(c.proposedNodeId));
    const nextProposal: Proposal = allResolved
      ? { ...proposal, status: "accepted", resolvedAt: ts, mergeCandidates: [] }
      : { ...proposal, mergeCandidates: remainingCandidates };

    statements.push(
      allResolved
        ? { sql: `UPDATE proposals SET status = 'accepted', resolved_at = ?, merge_candidates = '[]' WHERE id = ?`, params: [ts, proposalId] }
        : { sql: `UPDATE proposals SET merge_candidates = ? WHERE id = ?`, params: [JSON.stringify(remainingCandidates), proposalId] },
    );

    // Audit events linked to revision_id
    for (const ev of applied.events) {
      statements.push(this.event(session, ev.actorType, ev.eventType, ev.entityType, ev.entityId, ev.before, ev.after, ts, revId));
    }
    statements.push(this.event(session, "human", allResolved ? "accepted" : "updated", "proposal", proposalId, proposal, nextProposal, ts, revId));
    const committedRevision: GraphRevision = {
      id: revId,
      seq: nextSeq,
      parentSeq: head.seq,
      baseSeq,
      kind: "proposal",
      actorType: "human",
      proposalId,
      sessionId: session?.id ?? null,
      historyComplete: true,
      summary,
      createdAt: ts,
    };
    const rejectedDependents = rejectIds.length > 0 ? findDependentOps(allOps, rejectSet) : [];
    const acceptResult: DecideOperationsResult = {
      proposal: nextProposal,
      revision: committedRevision,
      rebased,
      replayed: false,
      ...(depCheck.includedDependencies.length > 0 ? { includedDependencies: depCheck.includedDependencies } : {}),
      ...(rejectedDependents.length > 0 ? { rejectedDependents } : {}),
    };
    statements.push(reviewInsert(acceptResult, revId));

    try {
      await this.db.batch(statements);
    } catch (err) {
      if (await this.statusesDrifted(proposalId, observedStatus)) await this.reviewConflict(proposalId, reviewSeq);
      if (isUniqueConstraintError(err)) {
        // Check if this was a concurrent duplicate idempotency key
        if (input.idempotencyKey) {
          const logged = await this.db.first<{ request_hash: string; result: string }>(
            `SELECT request_hash, result FROM proposal_review_log WHERE workspace_id = ? AND idempotency_key = ?`,
            [this.ws, input.idempotencyKey],
          );
          if (logged) {
            if (logged.request_hash !== requestHash) {
              throw new UnprocessableError("idempotency key reused with a different request", "IDEMPOTENCY_KEY_REUSED");
            }
            return { ...(JSON.parse(logged.result) as DecideOperationsResult), replayed: true };
          }
          const existingRev = await this.db.first<GraphRevisionRow>(
            `SELECT * FROM graph_revisions WHERE workspace_id = ? AND idempotency_key = ?`,
            [this.ws, input.idempotencyKey],
          );
          if (existingRev) {
            const freshProposal = await this.requireProposal(proposalId);
            return { proposal: freshProposal, revision: toGraphRevision(existingRev), rebased: false, replayed: true };
          }
        }
        const taken = await this.db.first<{ seq: number }>(
          `SELECT seq FROM proposal_review_log WHERE proposal_id = ? AND seq = ?`,
          [proposalId, reviewSeq],
        );
        if (taken) {
          await this.reviewConflict(proposalId, reviewSeq);
        }
        throw new ConflictError("graph head moved concurrently; refresh and re-review", "HEAD_MOVED", { expectedHead: head.seq });
      }
      throw err;
    }

    return acceptResult;
  }

  async editOperation(proposalId: string, opId: string, input: EditOperationInput): Promise<PatchOperation> {
    const editHash = await sha256Hex(canonicalJson({ opId, node: input.node ?? null, edge: input.edge ?? null, op: input.op ?? null }));
    if (input.idempotencyKey) {
      const logged = await this.db.first<{ request_hash: string; result: string }>(
        `SELECT request_hash, result FROM proposal_review_log WHERE workspace_id = ? AND idempotency_key = ?`,
        [this.ws, input.idempotencyKey],
      );
      if (logged) {
        if (logged.request_hash !== editHash) {
          throw new UnprocessableError("idempotency key reused with a different request", "IDEMPOTENCY_KEY_REUSED");
        }
        return JSON.parse(logged.result) as PatchOperation;
      }
    }
    const rawProposal = await this.requireOpenProposal(proposalId);
    const { operations: allOps } = await this.ensureProposalOperations(rawProposal);
    const target = allOps.find((o) => o.id === opId);
    if (!target) throw new NotFoundError(`operation ${opId} not found in proposal ${proposalId}`);
    if (target.status !== "pending" && target.status !== "conflict") {
      throw new ValidationError(`operation ${opId} is already ${target.status}`);
    }

    const [{ draftNodes, draftEdges }, acceptedGraph, sourceRows] = await Promise.all([
      this.loadDraftMaps(proposalId),
      this.getGraph(),
      this.db.all<{ id: string }>(`SELECT id FROM sources WHERE workspace_id = ?`, [this.ws]),
    ]);
    const validSourceIds = new Set(sourceRows.map((s) => s.id));
    const ts = this.timestamp();
    const statements: SqlStatement[] = [];
    let updatedOp: PatchOp = structuredClone(target.op);
    let editedFrom: unknown = structuredClone(target.op);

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
      const nextNode: ExplorationNode = {
        ...draft,
        ...(input.node.type !== undefined ? { type: input.node.type } : {}),
        ...(input.node.title !== undefined ? { title: input.node.title.trim() } : {}),
        ...(input.node.body !== undefined ? { body: input.node.body } : {}),
        ...(input.node.status !== undefined ? { status: input.node.status } : {}),
        ...(input.node.stopNote !== undefined ? { stopNote: input.node.stopNote } : {}),
        ...(input.node.confidence !== undefined ? { confidence: input.node.confidence } : {}),
        ...(input.node.domain !== undefined ? { domain: input.node.domain.trim() } : {}),
        ...(input.node.claimAttribution !== undefined ? { claimAttribution: input.node.claimAttribution } : {}),
        updatedAt: ts,
      };
      const textChanged = nextNode.title !== draft.title || nextNode.body !== draft.body;
      if (textChanged && draft.authorship === "ai") nextNode.authorship = "mixed";
      draftNodes.set(nextNode.id, nextNode);
      statements.push({
        sql: `UPDATE nodes SET type = ?, title = ?, body = ?, status = ?, stop_note = ?, confidence = ?, domain = ?,
              claim_origin = ?, claim_speaker = ?, claim_evidence = ?, authorship = ?, updated_at = ?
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
          nextNode.authorship,
          ts,
          nextNode.id,
          this.ws,
          proposalId,
        ],
      });
    } else if (target.op.kind === "add_edge" && input.edge) {
      const draft = draftEdges.get(target.op.edgeId);
      if (!draft) throw new NotFoundError(`draft edge ${target.op.edgeId} not found`);
      editedFrom = { type: draft.type };
      const nextEdge: ExplorationEdge = { ...draft, type: input.edge.type };
      draftEdges.set(nextEdge.id, nextEdge);
      statements.push({
        sql: `UPDATE edges SET type = ? WHERE id = ? AND workspace_id = ? AND proposal_id = ?`,
        params: [nextEdge.type, nextEdge.id, this.ws, proposalId],
      });
    } else if (input.op) {
      updatedOp = { ...target.op, ...input.op, kind: target.op.kind } as PatchOp;
      // Re-capture expect against current head so an edited conflict op can commit cleanly
      updatedOp = recaptureExpect(updatedOp, acceptedGraph);
    }

    const updatedOperation: PatchOperation = {
      ...target,
      op: updatedOp,
      status: "pending",
      decision: { at: ts, editedFrom },
      conflict: undefined,
    };

    const nextOps = allOps.map((o) => (o.id === opId ? updatedOperation : o));
    const validation = validatePatch(nextOps, acceptedGraph, draftNodes, draftEdges, { validSourceIds, isHumanEdit: true });
    if (!validation.valid) {
      throw new UnprocessableError(
        `edited operation is invalid: ${validation.errors.map((e) => e.message).join("; ")}`,
        "INVALID_PATCH",
        { errors: validation.errors },
      );
    }

    const { payload, expect } = serializePatchOp(updatedOp);
    const reviewSeqRow = await this.db.first<{ seq: number }>(
      `SELECT COALESCE(MAX(seq), -1) AS seq FROM proposal_review_log WHERE proposal_id = ?`,
      [proposalId],
    );
    statements.push(
      {
        sql: `UPDATE proposal_operations SET payload = ?, expect = ?, status = 'pending', decision = ? WHERE id = ? AND workspace_id = ?`,
        params: [payload, expect, JSON.stringify(updatedOperation.decision), opId, this.ws],
      },
      {
        sql: `INSERT INTO proposal_review_log (id, workspace_id, proposal_id, seq, action, idempotency_key, request_hash, result, revision_id, created_at)
              VALUES (?, ?, ?, ?, 'edit', ?, ?, ?, NULL, ?)`,
        params: [
          this.newId(),
          this.ws,
          proposalId,
          (reviewSeqRow?.seq ?? -1) + 1,
          input.idempotencyKey ?? null,
          editHash,
          JSON.stringify(updatedOperation),
          ts,
        ],
      },
    );
    await this.db.batch(statements);
    return updatedOperation;
  }

  async refreshProposal(proposalId: string): Promise<RefreshProposalResult> {
    const head = await this.ensureBaseline();
    const rawProposal = await this.requireOpenProposal(proposalId);
    const { proposal, operations: allOps } = await this.ensureProposalOperations(rawProposal);
    const [{ draftNodes, draftEdges }, acceptedGraph] = await Promise.all([
      this.loadDraftMaps(proposalId),
      this.getGraph(),
    ]);

    const prevBase = proposal.baseRevisionSeq ?? 0;
    const intervening = head.seq > prevBase ? await this.loadChangesInRange(prevBase, head.seq) : [];
    const changedByEntity = new Map<string, GraphRevisionChange>();
    for (const ch of intervening) changedByEntity.set(ch.entityId, ch);

    const ts = this.timestamp();
    const session = await this.getActiveSession();
    const statements: SqlStatement[] = [];
    const conflicts: ConflictInfo[] = [];
    const updatedOps: PatchOperation[] = [];

    for (const op of allOps) {
      if (op.status === "accepted" || op.status === "rejected") {
        updatedOps.push(op);
        continue;
      }

      const touched = entitiesTouchedByOp(op.op, draftEdges);
      let conflict: ConflictInfo | undefined;
      for (const eid of touched) {
        const hit = changedByEntity.get(eid);
        if (hit && !(hit.opId && op.dependsOn.includes(hit.opId))) {
          conflict = {
            opId: op.id,
            entityId: eid,
            changedInSeq: hit.revisionSeq ?? head.seq,
            reason: `entity ${eid} changed in revision ${hit.revisionSeq ?? head.seq}`,
            before: hit.before,
            after: hit.after,
          };
          break;
        }
      }

      // Check if target entity still exists in acceptedGraph
      const singleValidation = validatePatch([op], acceptedGraph, draftNodes, draftEdges, { isHumanEdit: true, skipExpect: true });
      const dangling = singleValidation.errors.find((e) => e.code === "DANGLING_REFERENCE");
      if (!conflict && dangling) {
        const eid = [...touched][0] ?? op.id;
        conflict = {
          opId: op.id,
          entityId: eid,
          changedInSeq: head.seq,
          reason: dangling.message,
          before: null,
          after: null,
        };
      }

      // Re-capture expect preconditions from current head (§4.5)
      const refreshedOp = recaptureExpect(op.op, acceptedGraph);
      const { payload, expect } = serializePatchOp(refreshedOp);

      if (conflict) {
        conflicts.push(conflict);
        const decisionWithConflict = { ...(op.decision ?? { at: ts }), at: ts, conflict };
        statements.push({
          sql: `UPDATE proposal_operations SET payload = ?, expect = ?, status = 'conflict', decision = ? WHERE id = ? AND workspace_id = ?`,
          params: [payload, expect, JSON.stringify(decisionWithConflict), op.id, this.ws],
        });
        updatedOps.push({ ...op, op: refreshedOp, status: "conflict", conflict });
      } else {
        statements.push({
          sql: `UPDATE proposal_operations SET payload = ?, expect = ?, status = 'pending' WHERE id = ? AND workspace_id = ?`,
          params: [payload, expect, op.id, this.ws],
        });
        updatedOps.push({ ...op, op: refreshedOp, status: "pending", conflict: undefined });
      }
    }

    const updatedProposal: Proposal = { ...proposal, baseRevisionSeq: head.seq, reviewBaseRevisionSeq: head.seq };
    const reviewSeqRow = await this.db.first<{ seq: number }>(
      `SELECT COALESCE(MAX(seq), -1) AS seq FROM proposal_review_log WHERE proposal_id = ?`,
      [proposalId],
    );
    statements.push(
      { sql: `UPDATE proposals SET base_revision_seq = ?, review_base_revision_seq = ? WHERE id = ?`, params: [head.seq, head.seq, proposalId] },
      this.event(session, "human", "updated", "proposal", proposalId, { baseRevisionSeq: prevBase }, { baseRevisionSeq: head.seq }, ts),
      {
        sql: `INSERT INTO proposal_review_log (id, workspace_id, proposal_id, seq, action, idempotency_key, request_hash, result, revision_id, created_at)
              VALUES (?, ?, ?, ?, 'refresh', NULL, ?, ?, NULL, ?)`,
        params: [
          this.newId(),
          this.ws,
          proposalId,
          (reviewSeqRow?.seq ?? -1) + 1,
          await sha256Hex(canonicalJson({ action: "refresh", head: head.seq })),
          JSON.stringify({ head: head.seq, reviewBase: prevBase }),
          ts,
        ],
      },
    );
    await this.db.batch(statements);

    return { proposal: updatedProposal, operations: updatedOps, head: head.seq, conflicts };
  }

  async acceptProposal(id: string, nodeIds?: string[]): Promise<Proposal & { replayed?: boolean }> {
    if (!(await this.hasRevisionSchema())) {
      return this.acceptProposalLegacy(id, nodeIds);
    }
    const rawProposal = await this.requireOpenProposal(id);
    const { operations: allOps } = await this.ensureProposalOperations(rawProposal);

    const legacyKey = await legacyAcceptKey(id, nodeIds);
    if (nodeIds === undefined) {
      const res = await this.decideOperations(id, { accept: "all", idempotencyKey: legacyKey });
      return { ...res.proposal, replayed: res.replayed };
    }

    const requested = [...new Set(nodeIds)];
    if (requested.length === 0) throw new ValidationError("select at least one node to accept");

    const pendingAddNodes = allOps.filter((o) => o.status === "pending" && o.op.kind === "add_node");
    const nodeOpByNodeId = new Map(pendingAddNodes.map((o) => [(o.op as { kind: "add_node"; nodeId: string }).nodeId, o.id]));
    const matchedNodeOps = requested.flatMap((nid) => {
      const opId = nodeOpByNodeId.get(nid);
      return opId ? [opId] : [];
    });
    if (matchedNodeOps.length === 0) throw new ValidationError("no matching draft nodes in proposal");

    // Also include pending add_edge ops whose endpoints will both be accepted (today's behaviour, §6)
    const [acceptedGraph, { draftEdges }] = await Promise.all([this.getGraph(), this.loadDraftMaps(id)]);
    const willBeAccepted = new Set<string>([...acceptedGraph.nodes.map((n) => n.id), ...requested]);
    const matchingEdgeOps: string[] = [];
    for (const o of allOps) {
      if (o.status !== "pending" || o.op.kind !== "add_edge") continue;
      const e = draftEdges.get(o.op.edgeId);
      if (e && willBeAccepted.has(e.sourceId) && willBeAccepted.has(e.targetId)) {
        matchingEdgeOps.push(o.id);
      }
    }

    const res = await this.decideOperations(id, {
      accept: [...matchedNodeOps, ...matchingEdgeOps],
      idempotencyKey: legacyKey,
    });
    return { ...res.proposal, replayed: res.replayed };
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

  async discardProposal(id: string): Promise<Proposal> {
    const existing = await this.requireProposal(id);
    if (existing.status === "discarded") return existing;
    const proposal = await this.requireOpenProposal(id);
    const ts = this.timestamp();
    const session = await this.getActiveSession();
    const discarded: Proposal = { ...proposal, status: "discarded", resolvedAt: ts, mergeCandidates: [] };
    const draftNodes = `SELECT id FROM nodes WHERE proposal_id = ? AND workspace_id = ?`;
    const statements: SqlStatement[] = [
      {
        sql: `DELETE FROM edges WHERE workspace_id = ? AND (proposal_id = ? OR source_node_id IN (${draftNodes}) OR target_node_id IN (${draftNodes}))`,
        params: [this.ws, id, id, this.ws, id, this.ws],
      },
      { sql: `DELETE FROM frontiers WHERE node_id IN (${draftNodes})`, params: [id, this.ws] },
      { sql: `DELETE FROM nodes WHERE proposal_id = ? AND workspace_id = ?`, params: [id, this.ws] },
    ];
    if (await this.hasRevisionSchema()) {
      statements.push({
        sql: `UPDATE proposal_operations SET status = 'rejected', decision = ? WHERE proposal_id = ? AND workspace_id = ? AND status IN ('pending', 'conflict')`,
        params: [JSON.stringify({ at: ts, reason: "proposal discarded" }), id, this.ws],
      });
    }
    statements.push(
      { sql: `UPDATE proposals SET status = 'discarded', resolved_at = ?, merge_candidates = '[]' WHERE id = ?`, params: [ts, id] },
      this.event(session, "human", "discarded", "proposal", id, proposal, discarded, ts),
    );
    await this.db.batch(statements);
    return discarded;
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
  ): Promise<ProposalView> {
    const rawProposal = await this.requireOpenProposal(proposalId);
    const candidate = rawProposal.mergeCandidates.find((c) => c.proposedNodeId === proposedNodeId && c.existingNodeId === existingNodeId);
    if (!candidate) throw new NotFoundError("merge candidate not found");

    const remaining = rawProposal.mergeCandidates.filter((c) =>
      decision === "merge" ? c.proposedNodeId !== proposedNodeId : c !== candidate,
    );

    if (decision === "keep") {
      await this.db.batch([{ sql: `UPDATE proposals SET merge_candidates = ? WHERE id = ?`, params: [JSON.stringify(remaining), proposalId] }]);
      return this.getProposal(proposalId);
    }

    const { proposal, operations: allOps } = await this.ensureProposalOperations(rawProposal);
    const { draftNodes, draftEdges } = await this.loadDraftMaps(proposalId);
    const draftNode = draftNodes.get(proposedNodeId);
    if (!draftNode) throw new NotFoundError(`draft node ${proposedNodeId} not found`);
    await this.requireNode(existingNodeId); // verify target exists

    const addNodeOp = allOps.find((o) => o.op.kind === "add_node" && o.op.nodeId === proposedNodeId);
    const statements: SqlStatement[] = [];

    // Rewrite draft edges touching proposedNodeId -> existingNodeId (draft rows only, I2!)
    const existingEdgeKeys = new Set((await this.getGraph()).edges.map(edgeKey));
    for (const e of draftEdges.values()) {
      if (e.sourceId !== proposedNodeId && e.targetId !== proposedNodeId) continue;
      const newSource = e.sourceId === proposedNodeId ? existingNodeId : e.sourceId;
      const newTarget = e.targetId === proposedNodeId ? existingNodeId : e.targetId;
      const edgeOp = allOps.find((o) => o.op.kind === "add_edge" && o.op.edgeId === e.id);
      if (newSource === newTarget || existingEdgeKeys.has(edgeKey({ sourceId: newSource, targetId: newTarget, type: e.type }))) {
        statements.push({ sql: `DELETE FROM edges WHERE id = ? AND proposal_id = ?`, params: [e.id, proposalId] });
        if (edgeOp) {
          statements.push({ sql: `DELETE FROM proposal_operations WHERE id = ? AND workspace_id = ?`, params: [edgeOp.id, this.ws] });
        }
      } else {
        existingEdgeKeys.add(edgeKey({ sourceId: newSource, targetId: newTarget, type: e.type }));
        statements.push({
          sql: `UPDATE edges SET source_node_id = ?, target_node_id = ? WHERE id = ? AND proposal_id = ?`,
          params: [newSource, newTarget, e.id, proposalId],
        });
        if (edgeOp && addNodeOp) {
          const nextDeps = edgeOp.dependsOn.filter((d) => d !== addNodeOp.id);
          statements.push({
            sql: `UPDATE proposal_operations SET depends_on = ? WHERE id = ? AND workspace_id = ?`,
            params: [JSON.stringify(nextDeps), edgeOp.id, this.ws],
          });
        }
      }
    }

    // Rewrite the add_node op into a pending attach_source op on existingNodeId (accepted target untouched!)
    const attachOp: PatchOp = {
      kind: "attach_source",
      nodeId: existingNodeId,
      sourceId: draftNode.provenance.sourceId ?? proposal.sourceId,
      anchor: draftNode.provenance.anchor ?? null,
      claimAttribution: draftNode.claimAttribution,
    };
    const { payload, expect } = serializePatchOp(attachOp);
    if (addNodeOp) {
      statements.push({
        sql: `UPDATE proposal_operations SET kind = 'attach_source', payload = ?, expect = ?, depends_on = '[]' WHERE id = ? AND workspace_id = ?`,
        params: [payload, expect, addNodeOp.id, this.ws],
      });
    } else {
      statements.push(this.insertProposalOpStmt(this.newId(), proposalId, allOps.length, attachOp, [], "pending", null, this.timestamp()));
    }

    // Delete the draft node & its draft frontier (draft rows only, I2!)
    statements.push(
      { sql: `DELETE FROM frontiers WHERE node_id = ?`, params: [proposedNodeId] },
      { sql: `DELETE FROM nodes WHERE id = ? AND proposal_id = ? AND workspace_id = ?`, params: [proposedNodeId, proposalId, this.ws] },
      { sql: `UPDATE proposals SET merge_candidates = ? WHERE id = ?`, params: [JSON.stringify(remaining), proposalId] },
    );

    await this.db.batch(statements);
    return this.getProposal(proposalId);
  }

  // ==================== Historical Comparison & Cursors (#6) ====================

  async getHead(): Promise<{ seq: number; revision: GraphRevision }> {
    const revision = await this.ensureBaseline();
    return { seq: revision.seq, revision };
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
    const stateAtPrev = await this.getGraphAt(seq - 1);
    const diff = computeGraphDiff({
      from: toRevisionRef(prevRev),
      to: toRevisionRef(revision),
      label: `Rev ${seq - 1} → ${seq}`,
      stateAtFrom: stateAtPrev,
      changes,
    });
    return { revision, changes, diff };
  }

  async getGraphAt(seq: number): Promise<Graph> {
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
    return reconstructGraphFromChanges(rows.map(toGraphRevisionChange));
  }

  async diffRevisions(from: number | "baseline" | "last_seen", to: number | "head", opts?: DiffProjection): Promise<GraphDiff> {
    const head = await this.ensureBaseline();
    let fromSeq: number;
    if (from === "baseline") {
      fromSeq = 0;
    } else if (from === "last_seen") {
      const cursor = await this.getCursor("last_seen");
      fromSeq = cursor.revisionSeq;
    } else {
      fromSeq = from;
    }
    const toSeq = to === "head" ? head.seq : to;

    if (!Number.isInteger(fromSeq) || fromSeq < 0 || fromSeq > head.seq) {
      throw new UnprocessableError(`unknown from revision ${fromSeq}`, "INVALID_REVISION");
    }
    if (!Number.isInteger(toSeq) || toSeq < 0 || toSeq > head.seq) {
      throw new UnprocessableError(`unknown to revision ${toSeq}`, "INVALID_REVISION");
    }
    if (fromSeq > toSeq) {
      throw new UnprocessableError(`from revision (${fromSeq}) cannot be greater than to revision (${toSeq})`, "INVALID_REVISION_RANGE");
    }

    const [fromRev, toRev, stateAtFrom, changes] = await Promise.all([
      this.requireGraphRevision(fromSeq),
      this.requireGraphRevision(toSeq),
      this.getGraphAt(fromSeq),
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

    return projectDiff(computeGraphDiff({
      from: toRevisionRef(fromRev),
      to: toRevisionRef(toRev),
      label,
      stateAtFrom,
      changes,
    }), opts);
  }

  async resolveRevisionAt(time: string): Promise<TimeResolution> {
    const head = await this.ensureBaseline();
    const rows = await this.db.all<{ seq: number; created_at: string; history_complete: number }>(
      `SELECT seq, created_at, history_complete FROM graph_revisions WHERE workspace_id = ? ORDER BY seq ASC`,
      [this.ws],
    );
    void head;
    return resolveRevisionAt(rows.map((r) => ({ seq: r.seq, createdAt: r.created_at, historyComplete: r.history_complete === 1 })), time);
  }

  async resolveTimeRange(fromTime: string, toTime: string) {
    await this.ensureBaseline();
    const rows = await this.db.all<{ seq: number; created_at: string; history_complete: number }>(
      `SELECT seq, created_at, history_complete FROM graph_revisions WHERE workspace_id = ? ORDER BY seq ASC`,
      [this.ws],
    );
    return resolveTimeRange(rows.map((r) => ({ seq: r.seq, createdAt: r.created_at, historyComplete: r.history_complete === 1 })), fromTime, toTime);
  }

  async getProposalDiff(id: string): Promise<ProposalDiff> {
    const rawProposal = await this.requireProposal(id);
    if ((rawProposal.inputBaseRevisionSeq ?? rawProposal.baseRevisionSeq) === null && rawProposal.status !== "open") {
      return { available: false, proposalId: id, reason: "pre_revision_input" };
    }

    const head = await this.ensureBaseline();
    const { proposal, operations: allOps } = await this.ensureProposalOperations(rawProposal);
    const baseSeq = proposal.baseRevisionSeq ?? 0;
    const [baseRev, acceptedAtHead, { draftNodes, draftEdges }, propRevRows] = await Promise.all([
      this.requireGraphRevision(baseSeq),
      this.getGraph(),
      this.loadDraftMaps(id),
      this.db.all<GraphRevisionRow>(
        `SELECT * FROM graph_revisions WHERE workspace_id = ? AND proposal_id = ? ORDER BY seq ASC`,
        [this.ws, id],
      ),
    ]);

    const preview = this.buildDraftPreview(proposal, baseRev, head, acceptedAtHead, allOps, draftNodes, draftEdges);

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
        segmentInputs.push({
          seq: rev.seq,
          revisionId: rev.id,
          changes: ownChanges.filter((c) => c.revisionId === rev.id),
          stateAtFrom: await this.getGraphAt(rev.seq - 1),
        });
      }
      committed = composeCommitted({
        from: toRevisionRef(baseRev),
        label: `Input: ${proposal.sourceName} (rev ${baseSeq} → ${lastPropRev.seq})`,
        segments: segmentInputs,
        foreignChanges: foreign,
        headSeq: head.seq,
      });
    }

    const proposed = await this.buildProposedDiff(proposal);

    const inputBaseSeq = proposal.inputBaseRevisionSeq ?? proposal.baseRevisionSeq ?? baseRev.seq;
    return {
      available: true,
      proposalId: id,
      status: proposal.status,
      inputBaseSeq,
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
        newId: () => this.newId(),
      }).nextGraph;
      const originalAfter = query.part === "original" ? (await this.projectOriginal(proposal)).applied.nextGraph : undefined;
      return assembleInputComparison({
        diff,
        graphs,
        pendingAfter,
        originalAfter,
        layer: query.layer,
        part: query.part,
        segment: query.segment,
      });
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
              ON CONFLICT (workspace_id, name) DO UPDATE SET revision_seq = excluded.revision_seq, updated_at = excluded.updated_at`,
        params: [this.ws, name, revisionSeq, ts],
      },
    ]);
    return { name, revisionSeq, updatedAt: ts, head: head.seq };
  }

  async getSource(id: string): Promise<Source> {
    const row = await this.db.first<SourceRow>(`SELECT * FROM sources WHERE workspace_id = ? AND id = ?`, [this.ws, id]);
    if (!row) throw new NotFoundError(`source ${id} not found`);
    return toSource(row);
  }

  async listSources(): Promise<Source[]> {
    const rows = await this.db.all<SourceRow>(`SELECT * FROM sources WHERE workspace_id = ? ORDER BY created_at DESC`, [this.ws]);
    return rows.map(toSource);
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

    if (hasRev) {
      const [grRows, chRows, opRows, anRows, cuRows] = await Promise.all([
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
      ]);
      graphRevisions = grRows.map(toGraphRevision);
      revisionChanges = chRows.map(toGraphRevisionChange);
      proposalOperations = opRows.map(toPatchOperation);
      sourceAnchors = anRows.map(toNodeSourceAnchor);
      cursors = cuRows.map(toGraphCursor);
    }

    return {
      version: 1,
      exportedAt: this.timestamp(),
      ...graph,
      sources: sources.map(toSource),
      revisions: revisions.map(toRevision),
      sessions: sessions.map(toSession),
      events,
      graphRevisions,
      revisionChanges,
      proposalOperations,
      proposalReviewLog: [],
      sourceAnchors,
      cursors,
    };
  }

  // ==================== Private Helpers ====================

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
    return toProposal(row);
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

  private insertGraphRevisionStmt(
    id: string,
    seq: number,
    parentSeq: number | null,
    baseSeq: number | null,
    kind: GraphRevision["kind"],
    actorType: ActorType,
    proposalId: string | null,
    session: ExplorationSession | null,
    idempotencyKey: string | null,
    summary: GraphRevision["summary"],
    ts: string,
    headCreatedAt: string | null = null,
  ): SqlStatement {
    return {
      sql: `INSERT INTO graph_revisions (id, workspace_id, seq, parent_seq, base_seq, kind, actor_type, proposal_id, session_id, idempotency_key, history_complete, summary, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      params: [
        id,
        this.ws,
        seq,
        parentSeq,
        baseSeq,
        kind,
        actorType,
        proposalId,
        session?.id ?? null,
        idempotencyKey,
        JSON.stringify(summary),
        monotonicTimestamp(ts, headCreatedAt),
      ],
    };
  }

  private insertRevisionChangeStmt(ch: GraphRevisionChange): SqlStatement {
    return {
      sql: `INSERT INTO graph_revision_changes (id, workspace_id, revision_id, ord, op_id, entity_type, entity_id, change_kind, cause, before, after)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        ch.id,
        this.ws,
        ch.revisionId,
        ch.ord,
        ch.opId,
        ch.entityType,
        ch.entityId,
        ch.changeKind,
        ch.cause == null ? null : JSON.stringify(ch.cause),
        ch.before == null ? null : JSON.stringify(ch.before),
        ch.after == null ? null : JSON.stringify(ch.after),
      ],
    };
  }

  private creationReceipt(key: string, hash: string, proposalId: string, body: unknown): SqlStatement {
    return {
      sql: `INSERT INTO proposal_creation_requests (workspace_id, idempotency_key, request_hash, proposal_id, response_status, response_body)
            VALUES (?, ?, ?, ?, 201, ?)`,
      params: [this.ws, key, hash, proposalId, JSON.stringify(body)],
    };
  }

  private insertProposalOpStmt(
    id: string,
    proposalId: string,
    ord: number,
    op: PatchOp,
    dependsOn: string[],
    status: PatchOperation["status"],
    decision: PatchOperation["decision"],
    ts: string,
    originalPayload?: string,
  ): SqlStatement {
    const { payload, expect } = serializePatchOp(op);
    return {
      sql: `INSERT INTO proposal_operations (id, workspace_id, proposal_id, ord, kind, payload, original_kind, original_payload, expect, depends_on, status, decision, committed_revision_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      params: [
        id,
        this.ws,
        proposalId,
        ord,
        op.kind,
        payload,
        op.kind,
        originalPayload ?? payload,
        expect,
        JSON.stringify(dependsOn),
        status,
        decision ? JSON.stringify(decision) : null,
        ts,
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
                claim_origin, claim_speaker, claim_evidence,
                x, y, pinned, authorship, generation_type, provenance, approved_by_human, approved_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

function pickExpectFromNode(node: ExplorationNode, keys: string[]): Partial<ReturnType<typeof nodeKnowledge>> {
  const k = nodeKnowledge(node);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in k) out[key] = (k as unknown as Record<string, unknown>)[key];
  }
  return out;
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

function originalOpPayload(
  op: PatchOp,
  nodes: ReadonlyMap<string, ExplorationNode>,
  edges: ReadonlyMap<string, ExplorationEdge>,
): string {
  if (op.kind === "add_node") {
    return JSON.stringify({ ...op, node: nodes.get(op.nodeId) ?? null });
  }
  if (op.kind === "add_edge") {
    return JSON.stringify({ ...op, edge: edges.get(op.edgeId) ?? null });
  }
  return JSON.stringify(op);
}

async function legacyAcceptKey(proposalId: string, nodeIds: string[] | undefined): Promise<string> {
  if (nodeIds === undefined) return `legacy-accept:${proposalId}:*`;
  const canonical = [...new Set(nodeIds)].sort();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical)));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `legacy-accept:${proposalId}:${hex}`;
}
