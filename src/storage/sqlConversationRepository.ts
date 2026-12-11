import { ConversationError } from "../conversation/errors";
import type {
  AcceptedBase,
  CompleteAnswerInput,
  CompleteTurnInput,
  ConvertibleTurn,
  ConversationRepository,
  RefinementTarget,
  TurnOutcome,
  TurnSource,
} from "../conversation/repository";
import { claimKey } from "../conversation/equivalence";
import {
  DEFAULT_THREAD_ID,
  type AdmissionInput,
  type AdmissionPlan,
  type AdmissionResult,
  type ContextManifest,
  type ConversationMessage,
  type ConversationThreadView,
  type ConversationTurn,
  type MessageKind,
  type MessageRole,
  type OpCounts,
  type PendingDraft,
  type RefinementSnapshot,
  type TurnError,
  type TurnFocus,
  type TurnIntent,
  type TurnMode,
  type TurnProposalRef,
  type TurnStatus,
} from "../conversation/types";
import {
  normalizeSourceOrigin,
  type ConversationMessageRecord,
  type ConversationThreadRecord,
  type ConversationTurnRecord,
  type ExplorationNode,
  type ExtractorInfo,
  type Proposal,
  type ProposalSourceLink,
  type SourceKind,
} from "../domain/types";
import { hashSourceContent } from "../import/extractionToPatch";
import { indexSourceLines } from "../retrieval/sourceLines";
import type { SqlDatabase, SqlStatement, SqlValue } from "./sql";
import type { SqlGraphRepository } from "./sqlGraphRepository";
import {
  chunkArray,
  isUniqueConstraintError,
  toPatchOperation,
  toProposal,
  type ProposalOperationRow,
  type ProposalRow,
} from "./sqlHelpers";

export interface ConversationRepositoryOptions {
  workspaceId: string;
  now: () => Date;
  newId: () => string;
  lockTimeoutMs: number;
  /** A dedicated thread (#42: one per capture). Default: the workspace's conversation thread. */
  threadId?: string;
}

interface TurnRow {
  id: string;
  workspace_id: string;
  thread_id: string;
  seq: number;
  client_turn_id: string;
  request_hash: string;
  intent: string;
  mode: string;
  status: string;
  attempt: number;
  focus: string;
  include_drafts: number;
  refines_proposal_id: string | null;
  copied_from_turn_id: string | null;
  refinement_snapshot: string | null;
  base_revision_seq: number | null;
  context_manifest: string;
  producer: string;
  error: string | null;
  created_at: string;
  completed_at: string | null;
  capture_id?: string | null;
}

interface MessageRow {
  id: string;
  thread_id: string;
  turn_id: string;
  ord: number;
  role: string;
  kind: string;
  source_id: string | null;
  proposal_id: string | null;
  revision_id: string | null;
  body: string;
  payload: string;
  created_at: string;
  s_name?: string | null;
  s_kind?: string | null;
  s_origin?: string | null;
  s_len?: number | null;
  s_preview?: string | null;
}

interface LockRow {
  thread_id: string;
  turn_id: string;
  attempt: number;
  acquired_at: string;
}

interface SourceFullRow {
  id: string;
  kind: string;
  origin: string | null;
  name: string;
  content: string;
}

const PREVIEW_CHARS = 600;
const IN_CHUNK = 40;

/** One statement that appends a message to a turn, in the same batch as whatever the message reports. */
export function turnMessageStmt(
  ws: string,
  id: string,
  m: {
    threadId: string;
    turnId: string;
    role: MessageRole;
    kind: MessageKind;
    body?: string;
    payload?: Record<string, unknown>;
    sourceId?: string | null;
    proposalId?: string | null;
    revisionId?: string | null;
    ts: string;
  },
): SqlStatement {
  return {
    sql: `INSERT INTO conversation_messages (id, workspace_id, thread_id, turn_id, ord, role, kind, source_id, proposal_id, revision_id, body, payload, created_at)
          VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(ord), -1) + 1 FROM conversation_messages WHERE turn_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      id,
      ws,
      m.threadId,
      m.turnId,
      m.turnId,
      m.role,
      m.kind,
      m.sourceId ?? null,
      m.proposalId ?? null,
      m.revisionId ?? null,
      m.body ?? "",
      JSON.stringify(m.payload ?? {}),
      m.ts,
    ],
  };
}

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

export class SqlConversationRepository implements ConversationRepository {
  private readonly ws: string;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly lockTimeoutMs: number;
  private readonly threadId: string;

  constructor(
    private readonly db: SqlDatabase,
    private readonly graph: SqlGraphRepository,
    options: ConversationRepositoryOptions,
  ) {
    this.ws = options.workspaceId;
    this.now = options.now;
    this.newId = options.newId;
    this.lockTimeoutMs = options.lockTimeoutMs;
    this.threadId = options.threadId ?? (options.workspaceId === "default" ? DEFAULT_THREAD_ID : `${DEFAULT_THREAD_ID}:${options.workspaceId}`);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  // ==================== Reads (side-effect free) ====================

  private async headSeq(): Promise<number> {
    const row = await this.db.first<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM graph_revisions WHERE workspace_id = ?`, [this.ws]);
    return row?.seq ?? 0;
  }

  async getThread(opts: { beforeSeq?: number; limit?: number } = {}): Promise<ConversationThreadView> {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 30), 1), 100);
    const [thread, head] = await Promise.all([
      this.db.first<{ id: string }>(`SELECT id FROM conversation_threads WHERE id = ? AND workspace_id = ?`, [this.threadId, this.ws]),
      this.headSeq(),
    ]);
    const params: SqlValue[] = [this.ws, this.threadId];
    let where = `workspace_id = ? AND thread_id = ?`;
    if (opts.beforeSeq !== undefined) {
      where += ` AND seq < ?`;
      params.push(opts.beforeSeq);
    }
    const rows = await this.db.all<TurnRow>(`SELECT * FROM conversation_turns WHERE ${where} ORDER BY seq DESC LIMIT ?`, [...params, limit + 1]);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    const [turns, pendingDrafts] = await Promise.all([this.viewTurns(page, head), this.listPendingDrafts(head)]);
    return { id: this.threadId, persisted: thread !== null, head, turns, hasMore, pendingDrafts };
  }

  async getTurn(id: string): Promise<ConversationTurn> {
    const row = await this.db.first<TurnRow>(`SELECT * FROM conversation_turns WHERE workspace_id = ? AND id = ?`, [this.ws, id]);
    if (!row) throw new ConversationError(`turn ${id} not found`, 404, "NOT_FOUND");
    return (await this.viewTurns([row], await this.headSeq()))[0]!;
  }

  async findTurnByClientId(clientTurnId: string): Promise<ConversationTurn | null> {
    const row = await this.db.first<TurnRow>(`SELECT * FROM conversation_turns WHERE workspace_id = ? AND client_turn_id = ?`, [this.ws, clientTurnId]);
    return row ? (await this.viewTurns([row], await this.headSeq()))[0]! : null;
  }

  private isOverdue(lock: LockRow | undefined): boolean {
    return !!lock && this.now().getTime() - Date.parse(lock.acquired_at) > this.lockTimeoutMs;
  }

  private async viewTurns(rows: TurnRow[], head: number): Promise<ConversationTurn[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const [messages, proposals, locks] = await Promise.all([
      this.loadMessages(ids),
      this.loadProposalRefs(ids, head),
      this.db.all<LockRow>(`SELECT * FROM conversation_thread_locks WHERE thread_id = ?`, [this.threadId]),
    ]);
    return rows.map((row) => {
      const turnMessages = messages.get(row.id) ?? [];
      const snapshot = parse<RefinementSnapshot | null>(row.refinement_snapshot, null);
      const lock = locks.find((l) => l.turn_id === row.id && l.attempt === row.attempt);
      const proposal = proposals.get(row.id) ?? null;
      const status = row.status as TurnStatus;
      const mode = row.mode as TurnMode;
      const intent = row.intent as TurnIntent;
      return {
        id: row.id,
        threadId: row.thread_id,
        captureId: row.capture_id ?? null,
        seq: row.seq,
        clientTurnId: row.client_turn_id,
        intent,
        mode,
        status,
        attempt: row.attempt,
        focus: parse<TurnFocus>(row.focus, {}),
        includeDrafts: row.include_drafts === 1,
        refinesProposalId: row.refines_proposal_id,
        copiedFromTurnId: row.copied_from_turn_id,
        sourceMap: snapshot?.sourceMap ?? null,
        baseRevisionSeq: row.base_revision_seq,
        contextManifest: parse<ContextManifest>(row.context_manifest, { retrieval: "not_used" }),
        producer: parse<Partial<ExtractorInfo>>(row.producer, {}),
        error: parse<TurnError | null>(row.error, null),
        expired: status === "processing" && this.isOverdue(lock),
        createdAt: row.created_at,
        completedAt: row.completed_at,
        proposal,
        convertible:
          mode === "ai" &&
          intent === "organize" &&
          (status === "failed" || status === "cancelled") &&
          !row.refines_proposal_id &&
          proposal === null &&
          turnMessages.some((m) => m.kind === "text" || m.kind === "attachment"),
        messages: turnMessages,
      };
    });
  }

  private async loadMessages(turnIds: string[]): Promise<Map<string, ConversationMessage[]>> {
    const out = new Map<string, ConversationMessage[]>();
    for (const chunk of chunkArray(turnIds, IN_CHUNK)) {
      const rows = await this.db.all<MessageRow>(
        `SELECT m.*, s.name AS s_name, s.kind AS s_kind, s.origin AS s_origin, LENGTH(s.content) AS s_len, SUBSTR(s.content, 1, ${PREVIEW_CHARS}) AS s_preview
         FROM conversation_messages m LEFT JOIN sources s ON s.id = m.source_id
         WHERE m.workspace_id = ? AND m.turn_id IN (${chunk.map(() => "?").join(", ")})
         ORDER BY m.turn_id, m.ord`,
        [this.ws, ...chunk],
      );
      for (const r of rows) {
        const message: ConversationMessage = {
          id: r.id,
          turnId: r.turn_id,
          ord: r.ord,
          role: r.role as MessageRole,
          kind: r.kind as MessageKind,
          sourceId: r.source_id,
          proposalId: r.proposal_id,
          revisionId: r.revision_id,
          body: r.body,
          payload: parse<Record<string, unknown>>(r.payload, {}),
          createdAt: r.created_at,
          ...(r.source_id && r.s_name != null
            ? {
                source: {
                  id: r.source_id,
                  name: r.s_name,
                  kind: (r.s_kind ?? "text") as SourceKind,
                  origin: normalizeSourceOrigin(r.s_origin),
                  length: r.s_len ?? 0,
                  preview: r.s_preview ?? "",
                },
              }
            : {}),
        };
        const list = out.get(r.turn_id);
        if (list) list.push(message);
        else out.set(r.turn_id, [message]);
      }
    }
    return out;
  }

  /** Per-proposal live facts, read in bulk: op counts, review position, committed revisions, the draft chain. */
  private async loadProposalRefs(turnIds: string[], head: number): Promise<Map<string, TurnProposalRef>> {
    const proposals: Proposal[] = [];
    for (const chunk of chunkArray(turnIds, IN_CHUNK)) {
      const rows = await this.db.all<ProposalRow>(
        `SELECT p.*, s.name AS source_name, s.origin AS source_origin FROM proposals p JOIN sources s ON s.id = p.source_id
         WHERE p.workspace_id = ? AND p.turn_id IN (${chunk.map(() => "?").join(", ")})`,
        [this.ws, ...chunk],
      );
      proposals.push(...rows.map(toProposal));
    }
    const out = new Map<string, TurnProposalRef>();
    if (proposals.length === 0) return out;
    const ids = proposals.map((p) => p.id);
    const counts = new Map<string, OpCounts>();
    const reviewSeqs = new Map<string, number>();
    const results = new Map<string, number[]>();
    const supersededBy = new Map<string, string>();
    for (const chunk of chunkArray(ids, IN_CHUNK)) {
      const marks = chunk.map(() => "?").join(", ");
      const [opRows, seqRows, revRows, nextRows] = await Promise.all([
        this.db.all<{ proposal_id: string; status: string; c: number }>(
          `SELECT proposal_id, status, COUNT(*) AS c FROM proposal_operations WHERE workspace_id = ? AND proposal_id IN (${marks}) GROUP BY proposal_id, status`,
          [this.ws, ...chunk],
        ),
        this.db.all<{ proposal_id: string; s: number }>(
          `SELECT proposal_id, MAX(seq) AS s FROM proposal_review_log WHERE workspace_id = ? AND proposal_id IN (${marks}) GROUP BY proposal_id`,
          [this.ws, ...chunk],
        ),
        this.db.all<{ proposal_id: string; seq: number }>(
          `SELECT proposal_id, seq FROM graph_revisions WHERE workspace_id = ? AND proposal_id IN (${marks}) ORDER BY seq`,
          [this.ws, ...chunk],
        ),
        this.db.all<{ id: string; supersedes_proposal_id: string }>(
          `SELECT id, supersedes_proposal_id FROM proposals WHERE workspace_id = ? AND supersedes_proposal_id IN (${marks})`,
          [this.ws, ...chunk],
        ),
      ]);
      for (const r of opRows) {
        const c = counts.get(r.proposal_id) ?? { pending: 0, conflict: 0, accepted: 0, rejected: 0 };
        if (r.status in c) c[r.status as keyof OpCounts] = r.c;
        counts.set(r.proposal_id, c);
      }
      for (const r of seqRows) reviewSeqs.set(r.proposal_id, r.s);
      for (const r of revRows) results.set(r.proposal_id, [...(results.get(r.proposal_id) ?? []), r.seq]);
      for (const r of nextRows) supersededBy.set(r.supersedes_proposal_id, r.id);
    }
    const twins = await this.pendingTwins();
    for (const p of proposals) {
      const base = p.reviewBaseRevisionSeq ?? p.baseRevisionSeq ?? null;
      out.set(p.turnId!, {
        id: p.id,
        status: p.status,
        inputBaseRevisionSeq: p.inputBaseRevisionSeq ?? null,
        reviewBaseRevisionSeq: base,
        head,
        stale: p.status === "open" && base !== null && head > base,
        reviewSeq: reviewSeqs.get(p.id) ?? 0,
        opCounts: counts.get(p.id) ?? { pending: 0, conflict: 0, accepted: 0, rejected: 0 },
        resultRevisionSeqs: results.get(p.id) ?? [],
        supersedes: p.supersedesProposalId ?? null,
        supersededBy: supersededBy.get(p.id) ?? null,
        alsoPendingIn: p.status === "open" ? (twins.get(p.id) ?? []) : [],
      });
    }
    return out;
  }

  /**
   * Open drafts that propose an equivalent claim to another open draft (§7.1). Advisory: it never blocks either one.
   * The comparison is the strict equivalence of §4.5, so a paraphrase is not linked.
   */
  private async pendingTwins(): Promise<Map<string, Array<{ proposalId: string; turnId: string; turnSeq: number }>>> {
    const rows = await this.db.all<{ proposal_id: string; payload: string; turn_id: string; seq: number }>(
      `SELECT po.proposal_id, po.payload, p.turn_id, t.seq
       FROM proposal_operations po
       JOIN proposals p ON p.id = po.proposal_id
       JOIN conversation_turns t ON t.id = p.turn_id
       WHERE po.workspace_id = ? AND p.status = 'open' AND p.turn_id IS NOT NULL AND po.kind = 'add_node' AND po.status IN ('pending', 'conflict')`,
      [this.ws],
    );
    const byKey = new Map<string, Map<string, { proposalId: string; turnId: string; turnSeq: number }>>();
    for (const row of rows) {
      const node = parse<{ node?: ExplorationNode }>(row.payload, {}).node;
      if (!node) continue;
      const key = claimKey(node);
      const holders = byKey.get(key) ?? new Map();
      holders.set(row.proposal_id, { proposalId: row.proposal_id, turnId: row.turn_id, turnSeq: row.seq });
      byKey.set(key, holders);
    }
    const twins = new Map<string, Map<string, { proposalId: string; turnId: string; turnSeq: number }>>();
    for (const holders of byKey.values()) {
      if (holders.size < 2) continue;
      for (const id of holders.keys()) {
        const others = twins.get(id) ?? new Map();
        for (const [otherId, ref] of holders) if (otherId !== id) others.set(otherId, ref);
        twins.set(id, others);
      }
    }
    return new Map([...twins].map(([id, others]) => [id, [...others.values()].sort((a, b) => a.turnSeq - b.turnSeq)]));
  }

  private async listPendingDrafts(head: number): Promise<PendingDraft[]> {
    const rows = await this.db.all<ProposalRow & { turn_seq: number }>(
      `SELECT p.*, s.name AS source_name, s.origin AS source_origin, t.seq AS turn_seq
       FROM proposals p JOIN sources s ON s.id = p.source_id JOIN conversation_turns t ON t.id = p.turn_id
       WHERE p.workspace_id = ? AND p.status = 'open' AND p.turn_id IS NOT NULL ORDER BY t.seq`,
      [this.ws],
    );
    if (rows.length === 0) return [];
    const refs = await this.loadProposalRefs(rows.map((r) => r.turn_id!), head);
    return rows.map((r) => {
      const ref = refs.get(r.turn_id!)!;
      return {
        proposalId: r.id,
        turnId: r.turn_id!,
        turnSeq: r.turn_seq,
        createdAt: r.created_at,
        inputBaseRevisionSeq: ref.inputBaseRevisionSeq,
        reviewBaseRevisionSeq: ref.reviewBaseRevisionSeq,
        head,
        stale: ref.stale,
        reviewSeq: ref.reviewSeq,
        opCounts: ref.opCounts,
        supersedes: ref.supersedes,
        sourceName: r.source_name,
      };
    });
  }

  async readAcceptedBase(seq?: number): Promise<AcceptedBase> {
    return this.graph.acceptedStateAt(seq);
  }

  async listTurnSources(turnId: string): Promise<TurnSource[]> {
    const rows = await this.db.all<SourceFullRow & { message_kind: string }>(
      `SELECT s.id, s.kind, s.origin, s.name, s.content, m.kind AS message_kind
       FROM conversation_messages m JOIN sources s ON s.id = m.source_id
       WHERE m.workspace_id = ? AND m.turn_id = ? AND m.kind IN ('text', 'attachment') ORDER BY m.ord`,
      [this.ws, turnId],
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind as SourceKind,
      origin: normalizeSourceOrigin(r.origin),
      content: r.content,
      messageKind: r.message_kind as "text" | "attachment",
    }));
  }

  // ==================== Review snapshot (§7.2) ====================

  private async readReviewState(proposalId: string): Promise<{ reviewSeq: number; status: string; ops: Array<{ id: string; status: "pending" | "conflict" }> }> {
    // The review position is read on both sides of the operations so the three values describe one state.
    for (let attempt = 0; attempt < 5; attempt++) {
      const seq = async () =>
        (await this.db.first<{ s: number }>(`SELECT COALESCE(MAX(seq), 0) AS s FROM proposal_review_log WHERE proposal_id = ?`, [proposalId]))?.s ?? 0;
      const before = await seq();
      const proposal = await this.db.first<{ status: string }>(`SELECT status FROM proposals WHERE workspace_id = ? AND id = ?`, [this.ws, proposalId]);
      if (!proposal) throw new ConversationError(`proposal ${proposalId} not found`, 404, "NOT_FOUND");
      const ops = await this.db.all<{ id: string; status: "pending" | "conflict" }>(
        `SELECT id, status FROM proposal_operations WHERE workspace_id = ? AND proposal_id = ? AND status IN ('pending', 'conflict') ORDER BY ord`,
        [this.ws, proposalId],
      );
      if ((await seq()) === before) return { reviewSeq: before, status: proposal.status, ops };
    }
    throw new ConversationError("the draft is changing; try again", 409, "REVIEW_CONFLICT", { proposalId });
  }

  /** A failing precondition for a batch: true only while P1 is exactly as pinned (§7.2). */
  private reviewGuard(snapshot: Omit<RefinementSnapshot, "sourceMap">): { sql: string; params: SqlValue[] } {
    const id = snapshot.proposalId;
    return {
      sql: `(SELECT COALESCE(MAX(seq), 0) FROM proposal_review_log WHERE proposal_id = ?) = ?
            AND (SELECT status FROM proposals WHERE id = ? AND workspace_id = ?) = ?
            AND (SELECT COUNT(*) FROM proposal_operations WHERE proposal_id = ? AND status IN ('pending', 'conflict')) = ?
            AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
              SELECT 1 FROM proposal_operations o WHERE o.proposal_id = ? AND o.id = json_extract(j.value, '$.id') AND o.status = json_extract(j.value, '$.status')))`,
      params: [id, snapshot.reviewSeq, id, this.ws, snapshot.status, id, snapshot.ops.length, JSON.stringify(snapshot.ops), id],
    };
  }

  private async reviewMatches(snapshot: Omit<RefinementSnapshot, "sourceMap">): Promise<boolean> {
    const now = await this.readReviewState(snapshot.proposalId).catch(() => null);
    return (
      !!now &&
      now.reviewSeq === snapshot.reviewSeq &&
      now.status === snapshot.status &&
      now.ops.length === snapshot.ops.length &&
      now.ops.every((op, i) => op.id === snapshot.ops[i]!.id && op.status === snapshot.ops[i]!.status)
    );
  }

  async readRefinementTarget(proposalId: string): Promise<RefinementTarget> {
    const row = await this.db.first<ProposalRow>(
      `SELECT p.*, s.name AS source_name, s.origin AS source_origin FROM proposals p JOIN sources s ON s.id = p.source_id WHERE p.workspace_id = ? AND p.id = ?`,
      [this.ws, proposalId],
    );
    if (!row) throw new ConversationError(`proposal ${proposalId} not found`, 404, "NOT_FOUND");
    const state = await this.readReviewState(proposalId);
    if (!row.turn_id || row.status !== "open" || state.ops.length === 0) {
      throw new ConversationError("this draft has no reviewable changes left to refine", 409, "NOT_REFINABLE", { proposalId, status: row.status });
    }
    const opRows = await this.db.all<ProposalOperationRow>(
      `SELECT po.*, NULL AS committed_revision_seq FROM proposal_operations po WHERE po.workspace_id = ? AND po.proposal_id = ? ORDER BY po.ord`,
      [this.ws, proposalId],
    );
    const operations = opRows.map(toPatchOperation).filter((o) => o.status === "pending" || o.status === "conflict");
    const drafts = await this.graph.draftRows(proposalId);

    const wanted: string[] = (
      await this.db.all<{ source_id: string }>(`SELECT source_id FROM proposal_sources WHERE proposal_id = ? ORDER BY ord, source_id`, [proposalId])
    ).map((r) => r.source_id);
    for (const op of operations) {
      const refs = new Set<string>();
      if (op.op.kind === "add_node") {
        const node = drafts.nodes.get(op.op.nodeId);
        if (node?.provenance.sourceId) refs.add(node.provenance.sourceId);
        for (const id of node?.sourceRefs ?? []) refs.add(id);
      } else if (op.op.kind === "attach_source") {
        refs.add(op.op.sourceId);
      }
      for (const id of refs) if (!wanted.includes(id)) wanted.push(id);
    }
    const carried: TurnSource[] = [];
    for (const chunk of chunkArray(wanted, IN_CHUNK)) {
      const rows = await this.db.all<SourceFullRow>(
        `SELECT id, kind, origin, name, content FROM sources WHERE workspace_id = ? AND id IN (${chunk.map(() => "?").join(", ")})`,
        [this.ws, ...chunk],
      );
      for (const r of rows) {
        carried.push({ id: r.id, name: r.name, kind: r.kind as SourceKind, origin: normalizeSourceOrigin(r.origin), content: r.content, messageKind: "attachment" });
      }
    }
    carried.sort((a, b) => wanted.indexOf(a.id) - wanted.indexOf(b.id));
    return {
      snapshot: { proposalId, reviewSeq: state.reviewSeq, status: row.status as RefinementSnapshot["status"], ops: state.ops },
      domain: row.domain,
      turnId: row.turn_id,
      carried,
      operations,
      drafts,
    };
  }

  async readTurnSnapshot(turnId: string): Promise<RefinementSnapshot | null> {
    const row = await this.requireRow(turnId);
    return parse<RefinementSnapshot | null>(row.refinement_snapshot, null);
  }

  async readConvertibleTurn(turnId: string): Promise<ConvertibleTurn> {
    const turn = await this.getTurn(turnId);
    if (!turn.convertible || turn.intent !== "organize") {
      throw new ConversationError("this turn cannot be sent again as a structural turn", 409, "NOT_CONVERTIBLE", { turnId, status: turn.status });
    }
    const rows = await this.db.all<MessageRow & { content: string | null }>(
      `SELECT m.*, s.name AS s_name, s.kind AS s_kind, s.origin AS s_origin, s.content AS content
       FROM conversation_messages m LEFT JOIN sources s ON s.id = m.source_id
       WHERE m.workspace_id = ? AND m.turn_id = ? AND m.kind IN ('text', 'attachment', 'unsupported') ORDER BY m.ord`,
      [this.ws, turnId],
    );
    const inputs: AdmissionInput[] = rows.map((r) =>
      r.kind === "unsupported"
        ? { type: "notice", messageKind: "unsupported", body: r.body, payload: parse<Record<string, unknown>>(r.payload, {}) }
        : {
            type: "source",
            messageKind: r.kind as "text" | "attachment",
            name: r.s_name ?? "",
            kind: (r.s_kind ?? "text") as SourceKind,
            origin: normalizeSourceOrigin(r.s_origin),
            content: r.content ?? "",
            copyOf: r.source_id ?? undefined,
          },
    );
    return { turn, inputs };
  }

  // ==================== Statement builders ====================

  private outcomeStmt(turnId: string, attempt: number, outcome: string, ts: string): SqlStatement {
    // A NULL outcome violates NOT NULL, so a turn that is no longer processing at this attempt aborts the whole batch.
    return {
      sql: `INSERT INTO conversation_turn_outcomes (turn_id, attempt, outcome, created_at)
            VALUES (?, ?, CASE WHEN EXISTS (SELECT 1 FROM conversation_turns WHERE id = ? AND attempt = ? AND status = 'processing') THEN ? ELSE NULL END, ?)`,
      params: [turnId, attempt, turnId, attempt, outcome, ts],
    };
  }

  private releaseLockStmt(turnId: string, attempt: number): SqlStatement {
    return { sql: `DELETE FROM conversation_thread_locks WHERE thread_id = ? AND turn_id = ? AND attempt = ?`, params: [this.threadId, turnId, attempt] };
  }

  private message(turnId: string, role: MessageRole, kind: MessageKind, ts: string, extra: { body?: string; payload?: Record<string, unknown>; proposalId?: string | null } = {}): SqlStatement {
    return turnMessageStmt(this.ws, this.newId(), { threadId: this.threadId, turnId, role, kind, ts, ...extra });
  }

  private async hasOutcome(turnId: string, attempt: number): Promise<boolean> {
    return (await this.db.first(`SELECT 1 AS x FROM conversation_turn_outcomes WHERE turn_id = ? AND attempt = ?`, [turnId, attempt])) !== null;
  }

  private async requireRow(turnId: string): Promise<TurnRow> {
    const row = await this.db.first<TurnRow>(`SELECT * FROM conversation_turns WHERE workspace_id = ? AND id = ?`, [this.ws, turnId]);
    if (!row) throw new ConversationError(`turn ${turnId} not found`, 404, "NOT_FOUND");
    return row;
  }

  // ==================== Admission (§4.0) ====================

  private sourceLinesSchema: boolean | null = null;

  /** Code may run before migration 0009 (the search index): then the line offsets are backfilled by the index build. */
  private async hasSourceLines(): Promise<boolean> {
    if (this.sourceLinesSchema !== true) {
      this.sourceLinesSchema = (await this.db.first(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'graph_source_lines'`)) !== null;
    }
    return this.sourceLinesSchema;
  }

  async admitTurn(plan: AdmissionPlan): Promise<AdmissionResult> {
    const sources: AdmissionResult["sources"] = [];
    for (let tries = 0; tries < 4; tries++) {
      const existing = await this.db.first<TurnRow>(`SELECT * FROM conversation_turns WHERE workspace_id = ? AND client_turn_id = ?`, [this.ws, plan.clientTurnId]);
      if (existing) return this.replayOrReject(existing, plan);

      const holder = await this.db.first<LockRow>(`SELECT * FROM conversation_thread_locks WHERE thread_id = ?`, [this.threadId]);
      if (holder) {
        if (this.isOverdue(holder)) {
          await this.claimTimeout(holder);
          continue;
        }
        throw new ConversationError("another turn is still being processed", 409, "TURN_IN_PROGRESS", { turnId: holder.turn_id });
      }

      const built = await this.buildAdmission(plan);
      try {
        await this.db.batch(built.statements);
        sources.push(...built.sources);
        return { turn: await this.getTurn(built.turnId), replayed: false, sources };
      } catch (err) {
        const winner = await this.db.first<TurnRow>(`SELECT * FROM conversation_turns WHERE workspace_id = ? AND client_turn_id = ?`, [this.ws, plan.clientTurnId]);
        if (winner) return this.replayOrReject(winner, plan);
        const lock = await this.db.first<LockRow>(`SELECT * FROM conversation_thread_locks WHERE thread_id = ?`, [this.threadId]);
        if (lock) {
          if (this.isOverdue(lock)) {
            await this.claimTimeout(lock);
            continue;
          }
          throw new ConversationError("another turn is still being processed", 409, "TURN_IN_PROGRESS", { turnId: lock.turn_id });
        }
        if (plan.refinement && !(await this.reviewMatches(plan.refinement.snapshot))) {
          throw new ConversationError("the draft changed before this refinement was admitted", 409, "REVIEW_CONFLICT", {
            proposalId: plan.refinement.snapshot.proposalId,
            current: await this.readReviewState(plan.refinement.snapshot.proposalId),
          });
        }
        if (plan.conversion && !(await this.isConvertible(plan.conversion.fromTurnId))) {
          throw new ConversationError("this turn cannot be sent again as a structural turn", 409, "NOT_CONVERTIBLE", { turnId: plan.conversion.fromTurnId });
        }
        // A `seq` collision with a concurrent admission: nothing was written, so read again and retry once more.
        if (!isUniqueConstraintError(err) || tries >= 2) throw err;
      }
    }
    throw new ConversationError("another turn is still being processed", 409, "TURN_IN_PROGRESS");
  }

  private async replayOrReject(existing: TurnRow, plan: AdmissionPlan): Promise<AdmissionResult> {
    if (existing.request_hash !== plan.requestHash) {
      throw new ConversationError("this clientTurnId was already used for a different request", 409, "IDEMPOTENCY_KEY_REUSED", { turnId: existing.id });
    }
    const sources = await this.listTurnSources(existing.id);
    return {
      turn: await this.getTurn(existing.id),
      replayed: true,
      sources: sources.map((s) => ({ id: s.id, name: s.name, kind: s.kind, origin: s.origin, content: s.content })),
    };
  }

  private async isConvertible(turnId: string): Promise<boolean> {
    return (
      (await this.db.first(
        `SELECT 1 AS x FROM conversation_turns t WHERE t.id = ? AND t.workspace_id = ? AND t.mode = 'ai' AND t.intent = 'organize' AND t.status IN ('failed', 'cancelled')
         AND t.refines_proposal_id IS NULL AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.turn_id = t.id)`,
        [turnId, this.ws],
      )) !== null
    );
  }

  private async buildAdmission(plan: AdmissionPlan): Promise<{ turnId: string; statements: SqlStatement[]; sources: AdmissionResult["sources"] }> {
    const ts = this.timestamp();
    const turnId = this.newId();
    const sources: AdmissionResult["sources"] = [];
    const sourceMap: Record<string, string> = {};
    const statements: SqlStatement[] = [];

    for (const input of plan.inputs) {
      if (input.type !== "source") continue;
      const id = this.newId();
      sources.push({ id, name: input.name, kind: input.kind, origin: input.origin, content: input.content, ...(input.copyOf ? { copyOf: input.copyOf } : {}) });
      if (input.copyOf && plan.refinement) sourceMap[input.copyOf] = id;
    }

    let guard: { sql: string; params: SqlValue[] } | null = null;
    if (plan.refinement) guard = this.reviewGuard(plan.refinement.snapshot);
    else if (plan.conversion) {
      guard = {
        sql: `EXISTS (SELECT 1 FROM conversation_turns t WHERE t.id = ? AND t.workspace_id = ? AND t.mode = 'ai' AND t.intent = 'organize' AND t.status IN ('failed', 'cancelled')
              AND t.refines_proposal_id IS NULL AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.turn_id = t.id))`,
        params: [plan.conversion.fromTurnId, this.ws],
      };
    }
    // A NULL request_hash violates NOT NULL, which is what makes the precondition fail the admission batch.
    const hashExpr = guard ? `CASE WHEN ${guard.sql} THEN ? ELSE NULL END` : "?";
    const hashParams: SqlValue[] = guard ? [...guard.params, plan.requestHash] : [plan.requestHash];
    const snapshot = plan.refinement ? JSON.stringify({ ...plan.refinement.snapshot, sourceMap }) : null;

    statements.push(
      {
        sql: `INSERT INTO conversation_threads (id, workspace_id, title, created_at, updated_at) VALUES (?, ?, '', ?, ?) ON CONFLICT (id) DO NOTHING`,
        params: [this.threadId, this.ws, ts, ts],
      },
      {
        sql: `INSERT INTO conversation_turns (id, workspace_id, thread_id, seq, client_turn_id, request_hash, intent, mode, status, attempt, focus, include_drafts,
                refines_proposal_id, copied_from_turn_id, refinement_snapshot, created_at)
              SELECT ?, ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ${hashExpr}, ?, ?, 'processing', 1, ?, ?, ?, ?, ?, ? FROM conversation_turns WHERE thread_id = ?`,
        params: [
          turnId,
          this.ws,
          this.threadId,
          plan.clientTurnId,
          ...hashParams,
          plan.intent,
          plan.mode,
          JSON.stringify(plan.focus),
          plan.includeDrafts ? 1 : 0,
          plan.refinement?.snapshot.proposalId ?? null,
          plan.conversion?.fromTurnId ?? null,
          snapshot,
          ts,
          this.threadId,
        ],
      },
      { sql: `INSERT INTO conversation_turn_attempts (turn_id, attempt, started_at) VALUES (?, 1, ?)`, params: [turnId, ts] },
      { sql: `INSERT INTO conversation_thread_locks (thread_id, turn_id, attempt, acquired_at) VALUES (?, ?, 1, ?)`, params: [this.threadId, turnId, ts] },
    );
    if (plan.capture) statements.push({ sql: `UPDATE conversation_turns SET capture_id = ? WHERE id = ?`, params: [plan.capture.captureId, turnId] });

    let next = 0;
    for (const input of plan.inputs) {
      if (input.type === "notice") {
        statements.push(this.message(turnId, "system", input.messageKind, ts, { body: input.body, payload: input.payload }));
        continue;
      }
      if (input.type === "question") {
        statements.push(this.message(turnId, "user", "text", ts, { body: input.body }));
        continue;
      }
      const source = sources[next++]!;
      statements.push(
        {
          sql: `INSERT INTO sources (id, workspace_id, kind, origin, name, content, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [source.id, this.ws, source.kind, source.origin, source.name, source.content, await hashSourceContent(source.content), ts],
        },
        ...((await this.hasSourceLines()) ? indexSourceLines(this.ws, source.id, source.content) : []),
        turnMessageStmt(this.ws, this.newId(), { threadId: this.threadId, turnId, role: "user", kind: input.messageKind, sourceId: source.id, ts }),
      );
    }
    // Rows that must commit or fail together with the turn (a capture's own rows, #42 §6.1).
    if (plan.capture) statements.push(...plan.capture.statements({ turnId, sourceId: sources[0]?.id ?? null, ts }));
    return { turnId, statements, sources };
  }

  // ==================== Progress, outcome, failure ====================

  async recordTurnProgress(
    turnId: string,
    attempt: number,
    progress: { baseRevisionSeq: number; manifest: ContextManifest; producer: Partial<ExtractorInfo> },
  ): Promise<void> {
    await this.db.batch([
      {
        sql: `UPDATE conversation_turns SET base_revision_seq = ?, context_manifest = ?, producer = ? WHERE id = ? AND workspace_id = ? AND attempt = ? AND status = 'processing'`,
        params: [progress.baseRevisionSeq, JSON.stringify(progress.manifest), JSON.stringify(progress.producer), turnId, this.ws, attempt],
      },
    ]);
  }

  async completeTurnWithProposal(input: CompleteTurnInput): Promise<TurnOutcome> {
    const row = await this.requireRow(input.turnId);
    const { build } = input;
    const ts = this.timestamp();
    const state = await this.graph.acceptedStateAt(build.baseSeq);
    const primary = build.sources[0]!;
    const supersede = build.supersede;
    const prepared = await this.graph.prepareProposal({
      head: state.head,
      graph: state.graph,
      anchors: state.anchors,
      ts,
      source: { id: primary.id, name: primary.name, origin: primary.origin, insert: null },
      domain: build.domain,
      extractor: build.extractor,
      inputKind: "conversation",
      operations: build.operations,
      mergeCandidates: build.mergeCandidates,
      turn: {
        turnId: input.turnId,
        sourceIds: build.sources.map((s) => s.id),
        ...(supersede
          ? { supersedes: { proposalId: supersede.snapshot.proposalId, retainedNodeIds: supersede.retainedNodeIds, retainedEdgeIds: supersede.retainedEdgeIds } }
          : {}),
      },
    });
    const effective = prepared.operations.length > 0;
    const finish = (status: TurnStatus, guardSql?: { sql: string; params: SqlValue[] }): SqlStatement => {
      const statusExpr = guardSql ? `CASE WHEN ${guardSql.sql} THEN ? ELSE NULL END` : "?";
      return {
        sql: `UPDATE conversation_turns SET status = ${statusExpr}, error = NULL, completed_at = ?, producer = ?, context_manifest = ?, base_revision_seq = ?
              WHERE id = ? AND workspace_id = ? AND attempt = ?`,
        params: [
          ...(guardSql ? [...guardSql.params, status] : [status]),
          ts,
          JSON.stringify(input.producer),
          JSON.stringify(input.manifest),
          build.baseSeq,
          input.turnId,
          this.ws,
          input.attempt,
        ],
      };
    };

    const statements: SqlStatement[] = [];
    if (supersede && !effective) {
      // A refinement that proposes nothing creates no draft and supersedes nothing; it still must not hide a review conflict.
      const message = input.message(null);
      statements.push(
        this.outcomeStmt(input.turnId, input.attempt, "no_change", ts),
        finish("no_change", this.reviewGuard(supersede.snapshot)),
        this.message(input.turnId, "assistant", message.kind, ts, { body: message.body, payload: message.payload }),
        this.releaseLockStmt(input.turnId, input.attempt),
      );
    } else {
      const message = input.message(prepared);
      const status: TurnStatus = effective ? "completed" : "no_change";
      statements.push(this.outcomeStmt(input.turnId, input.attempt, status, ts), prepared.header);
      if (supersede) statements.push(this.supersedeReviewStmt(input.turnId, prepared.proposal.id, supersede.snapshot, ts));
      statements.push(...prepared.rows);
      if (supersede) statements.push(...this.supersedeWrites(supersede.snapshot, prepared.proposal.id, ts));
      statements.push(
        this.message(input.turnId, "assistant", message.kind, ts, { body: message.body, payload: message.payload, proposalId: prepared.proposal.id }),
        finish(status),
        this.releaseLockStmt(input.turnId, input.attempt),
      );
    }
    void row;
    try {
      await this.db.batch(statements);
    } catch (err) {
      // The first writer wins: if a cancel, a timeout or an earlier copy of this completion got there first, this is not an error.
      if (await this.hasOutcome(input.turnId, input.attempt)) return { turn: await this.getTurn(input.turnId), applied: false };
      if (supersede && !(await this.reviewMatches(supersede.snapshot))) {
        const current = await this.readReviewState(supersede.snapshot.proposalId).catch(() => null);
        return this.failTurn({
          turnId: input.turnId,
          attempt: input.attempt,
          error: {
            code: "REVIEW_CONFLICT",
            message: "The draft you were refining changed while this was being prepared. Review the current draft, then send a new refinement.",
            retryable: false,
            chargedPossibly: row.mode === "ai",
            details: { proposalId: supersede.snapshot.proposalId, reviewSeq: current?.reviewSeq ?? null },
          },
        });
      }
      throw err;
    }
    return { turn: await this.getTurn(input.turnId), applied: true };
  }

  /** An ask turn's outcome: the question already is a message; this adds the answer, no proposal and no revision (§5.1). */
  async completeTurnWithAnswer(input: CompleteAnswerInput): Promise<TurnOutcome> {
    const ts = this.timestamp();
    const message = input.message;
    try {
      await this.db.batch([
        this.outcomeStmt(input.turnId, input.attempt, "answered", ts),
        this.message(input.turnId, "assistant", "answer", ts, { body: message.body, payload: message.payload }),
        {
          sql: `UPDATE conversation_turns SET status = 'answered', error = NULL, completed_at = ?, producer = ?, context_manifest = ?, base_revision_seq = ?
                WHERE id = ? AND workspace_id = ? AND attempt = ?`,
          params: [ts, JSON.stringify(input.producer), JSON.stringify(input.manifest), input.baseSeq, input.turnId, this.ws, input.attempt],
        },
        this.releaseLockStmt(input.turnId, input.attempt),
      ]);
    } catch (err) {
      // The first writer wins: a cancel, a timeout or an earlier copy of this completion got there first.
      if (await this.hasOutcome(input.turnId, input.attempt)) return { turn: await this.getTurn(input.turnId), applied: false };
      throw err;
    }
    return { turn: await this.getTurn(input.turnId), applied: true };
  }

  /** Reserves P1's next review slot; the batch aborts if P1 is not exactly as pinned (§7.2). */
  private supersedeReviewStmt(turnId: string, newProposalId: string, snapshot: Omit<RefinementSnapshot, "sourceMap">, ts: string): SqlStatement {
    const guard = this.reviewGuard(snapshot);
    const slot = snapshot.reviewSeq + 1;
    const result = { supersededProposalId: snapshot.proposalId, proposalId: newProposalId, opIds: snapshot.ops.map((o) => o.id), reviewSeq: slot };
    return {
      sql: `INSERT INTO proposal_review_log (id, workspace_id, proposal_id, seq, action, idempotency_key, request_hash, result, revision_id, created_at)
            VALUES (?, ?, ?, ?, 'supersede', ?, ?, CASE WHEN ${guard.sql} THEN ? ELSE NULL END, NULL, ?)`,
      params: [
        this.newId(),
        this.ws,
        snapshot.proposalId,
        slot,
        `conversation-supersede:${turnId}`,
        `${turnId}:${snapshot.proposalId}:${snapshot.reviewSeq}:${snapshot.ops.map((o) => `${o.id}=${o.status}`).join(",")}`,
        ...guard.params,
        JSON.stringify(result),
        ts,
      ],
    };
  }

  private supersedeWrites(snapshot: Omit<RefinementSnapshot, "sourceMap">, newProposalId: string, ts: string): SqlStatement[] {
    const decision = JSON.stringify({ at: ts, reason: "superseded", supersededBy: newProposalId });
    return [
      ...snapshot.ops.map(
        (op): SqlStatement => ({
          sql: `UPDATE proposal_operations SET status = 'rejected', conflict = NULL, decision = ? WHERE id = ? AND workspace_id = ? AND status = ?`,
          params: [decision, op.id, this.ws, op.status],
        }),
      ),
      // Only draft evidence of the superseded ops is left; accepted anchors carry no proposal id.
      { sql: `DELETE FROM node_source_anchors WHERE workspace_id = ? AND proposal_id = ?`, params: [this.ws, snapshot.proposalId] },
      {
        sql: `UPDATE proposals SET status = 'superseded', resolved_at = ?, merge_candidates = '[]' WHERE id = ? AND workspace_id = ? AND status = ?`,
        params: [ts, snapshot.proposalId, this.ws, snapshot.status],
      },
    ];
  }

  async failTurn(input: { turnId: string; attempt: number; error: TurnError; notes?: unknown[] }): Promise<TurnOutcome> {
    const ts = this.timestamp();
    const { error } = input;
    try {
      await this.db.batch([
        this.outcomeStmt(input.turnId, input.attempt, "failed", ts),
        {
          sql: `UPDATE conversation_turns SET status = 'failed', error = ?, completed_at = ? WHERE id = ? AND workspace_id = ? AND attempt = ?`,
          params: [JSON.stringify(error), ts, input.turnId, this.ws, input.attempt],
        },
        this.releaseLockStmt(input.turnId, input.attempt),
        this.message(input.turnId, "assistant", "error", ts, {
          body: error.message,
          payload: { code: error.code, retryable: error.retryable, chargedPossibly: error.chargedPossibly, ...(input.notes?.length ? { notes: input.notes } : {}) },
        }),
      ]);
    } catch (err) {
      if (await this.hasOutcome(input.turnId, input.attempt)) return { turn: await this.getTurn(input.turnId), applied: false };
      throw err;
    }
    return { turn: await this.getTurn(input.turnId), applied: true };
  }

  /** Claims an overdue attempt as `failed: timed_out`. A completion that got there first wins and this does nothing. */
  private async claimTimeout(lock: LockRow): Promise<void> {
    const row = await this.db.first<TurnRow>(`SELECT * FROM conversation_turns WHERE id = ?`, [lock.turn_id]);
    if (!row) {
      await this.db.batch([{ sql: `DELETE FROM conversation_thread_locks WHERE thread_id = ? AND turn_id = ?`, params: [lock.thread_id, lock.turn_id] }]);
      return;
    }
    await this.failTurn({
      turnId: lock.turn_id,
      attempt: lock.attempt,
      error: {
        code: "timed_out",
        message: "This turn did not finish in time. Your input was kept; you can retry it.",
        retryable: true,
        chargedPossibly: row.mode === "ai",
      },
    });
  }

  // ==================== Cancel and retry ====================

  async cancelTurn(turnId: string): Promise<ConversationTurn> {
    const row = await this.requireRow(turnId);
    if (row.status !== "processing") return this.getTurn(turnId);
    const lock = await this.db.first<LockRow>(`SELECT * FROM conversation_thread_locks WHERE thread_id = ? AND turn_id = ?`, [this.threadId, turnId]);
    if (lock && this.isOverdue(lock)) {
      await this.claimTimeout(lock);
      return this.getTurn(turnId);
    }
    const ts = this.timestamp();
    const charged = row.mode === "ai";
    try {
      await this.db.batch([
        this.outcomeStmt(turnId, row.attempt, "cancelled", ts),
        { sql: `UPDATE conversation_turns SET status = 'cancelled', error = NULL, completed_at = ? WHERE id = ? AND workspace_id = ? AND attempt = ?`, params: [ts, turnId, this.ws, row.attempt] },
        this.releaseLockStmt(turnId, row.attempt),
        this.message(turnId, "system", "notice", ts, {
          body: charged ? "Cancelled. The AI call may already have been charged." : "Cancelled.",
          payload: { code: "cancelled", chargedPossibly: charged },
        }),
      ]);
    } catch (err) {
      if (!(await this.hasOutcome(turnId, row.attempt))) throw err;
    }
    return this.getTurn(turnId);
  }

  async retryTurn(turnId: string, attempt: number): Promise<{ turn: ConversationTurn; replayed: boolean }> {
    let row = await this.requireRow(turnId);
    if (row.status === "processing" && row.attempt === attempt + 1) return { turn: await this.getTurn(turnId), replayed: true };
    if (row.status === "processing" && row.attempt === attempt) {
      const lock = await this.db.first<LockRow>(`SELECT * FROM conversation_thread_locks WHERE thread_id = ? AND turn_id = ?`, [this.threadId, turnId]);
      if (lock && this.isOverdue(lock)) {
        await this.claimTimeout(lock);
        row = await this.requireRow(turnId);
      }
    }
    const error = parse<TurnError | null>(row.error, null);
    if (row.attempt !== attempt || (row.status !== "failed" && row.status !== "cancelled") || (row.status === "failed" && error?.retryable === false)) {
      throw new ConversationError("this turn cannot be retried", 409, "NOT_RETRYABLE", { turnId, status: row.status, attempt: row.attempt });
    }
    for (let tries = 0; tries < 2; tries++) {
      const holder = await this.db.first<LockRow>(`SELECT * FROM conversation_thread_locks WHERE thread_id = ?`, [this.threadId]);
      if (holder) {
        if (!this.isOverdue(holder)) throw new ConversationError("another turn is still being processed", 409, "TURN_IN_PROGRESS", { turnId: holder.turn_id });
        await this.claimTimeout(holder);
      }
      const ts = this.timestamp();
      const next = attempt + 1;
      try {
        await this.db.batch([
          { sql: `INSERT INTO conversation_turn_attempts (turn_id, attempt, started_at) VALUES (?, ?, ?)`, params: [turnId, next, ts] },
          { sql: `INSERT INTO conversation_thread_locks (thread_id, turn_id, attempt, acquired_at) VALUES (?, ?, ?, ?)`, params: [this.threadId, turnId, next, ts] },
          {
            sql: `UPDATE conversation_turns SET status = 'processing', attempt = ?, error = NULL, completed_at = NULL WHERE id = ? AND workspace_id = ? AND attempt = ?`,
            params: [next, turnId, this.ws, attempt],
          },
          this.message(turnId, "system", "notice", ts, { body: `Attempt ${next}`, payload: { code: "retry", attempt: next } }),
        ]);
        return { turn: await this.getTurn(turnId), replayed: false };
      } catch (err) {
        const after = await this.requireRow(turnId);
        // A concurrent retry of the same attempt won the attempt PK.
        if (after.attempt === attempt + 1 && after.status === "processing") return { turn: await this.getTurn(turnId), replayed: true };
        const lock = await this.db.first<LockRow>(`SELECT * FROM conversation_thread_locks WHERE thread_id = ?`, [this.threadId]);
        if (lock && !this.isOverdue(lock)) throw new ConversationError("another turn is still being processed", 409, "TURN_IN_PROGRESS", { turnId: lock.turn_id });
        if (tries === 1) throw err;
      }
    }
    throw new ConversationError("this turn cannot be retried", 409, "NOT_RETRYABLE", { turnId });
  }

  // ==================== Export ====================

  async exportRows(): Promise<{
    conversationThreads: ConversationThreadRecord[];
    conversationTurns: ConversationTurnRecord[];
    conversationMessages: ConversationMessageRecord[];
    proposalSources: ProposalSourceLink[];
  }> {
    const [threads, turns, messages, links] = await Promise.all([
      this.db.all<{ id: string; title: string; created_at: string; updated_at: string }>(`SELECT * FROM conversation_threads WHERE workspace_id = ? ORDER BY created_at`, [this.ws]),
      this.db.all<TurnRow>(`SELECT * FROM conversation_turns WHERE workspace_id = ? ORDER BY thread_id, seq`, [this.ws]),
      this.db.all<MessageRow>(`SELECT * FROM conversation_messages WHERE workspace_id = ? ORDER BY turn_id, ord`, [this.ws]),
      this.db.all<{ proposal_id: string; source_id: string; ord: number }>(
        `SELECT ps.* FROM proposal_sources ps JOIN proposals p ON p.id = ps.proposal_id WHERE p.workspace_id = ? ORDER BY ps.proposal_id, ps.ord`,
        [this.ws],
      ),
    ]);
    return {
      conversationThreads: threads.map((t) => ({ id: t.id, title: t.title, createdAt: t.created_at, updatedAt: t.updated_at })),
      conversationTurns: turns.map((t) => ({
        id: t.id,
        threadId: t.thread_id,
        seq: t.seq,
        clientTurnId: t.client_turn_id,
        intent: t.intent,
        mode: t.mode,
        status: t.status,
        attempt: t.attempt,
        focus: parse(t.focus, {}),
        includeDrafts: t.include_drafts === 1,
        refinesProposalId: t.refines_proposal_id,
        copiedFromTurnId: t.copied_from_turn_id,
        refinementSnapshot: parse(t.refinement_snapshot, null),
        baseRevisionSeq: t.base_revision_seq,
        contextManifest: parse(t.context_manifest, {}),
        producer: parse(t.producer, {}),
        error: parse(t.error, null),
        createdAt: t.created_at,
        completedAt: t.completed_at,
      })),
      conversationMessages: messages.map((m) => ({
        id: m.id,
        threadId: m.thread_id,
        turnId: m.turn_id,
        ord: m.ord,
        role: m.role,
        kind: m.kind,
        sourceId: m.source_id,
        proposalId: m.proposal_id,
        revisionId: m.revision_id,
        body: m.body,
        payload: parse(m.payload, {}),
        createdAt: m.created_at,
      })),
      proposalSources: links.map((l) => ({ proposalId: l.proposal_id, sourceId: l.source_id, ord: l.ord })),
    };
  }
}
