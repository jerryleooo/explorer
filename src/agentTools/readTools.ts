import { RetrievalError, type RetrievalErrorCode } from "../retrieval/errors";
import { GraphQueryService } from "../retrieval/service";
import type { QueryContext, QueryResult } from "../retrieval/types";
import type { SqlDatabase } from "../storage/sql";
import { ToolError, type ToolErrorCode } from "./errors";
import type { ReturnedRefs, ToolGrant } from "./types";
import { parseToolInput } from "./schemas";
import type { ToolName } from "./catalog";

/** Tool-level defaults keep an unqualified call inside the 64 KB response cap (§5.3); #20's service defaults are larger. */
const DEFAULT_BODY_CHARS = 600;
const DEFAULT_EVIDENCE_CHARS = 2_000;

const RETRIEVAL_CODE: Record<RetrievalErrorCode, ToolErrorCode> = {
  INVALID_QUERY: "INVALID_ARGS",
  LIMIT_EXCEEDED: "LIMIT_EXCEEDED",
  BUDGET_TOO_SMALL: "LIMIT_EXCEEDED",
  REVISION_NOT_FOUND: "REVISION_UNAVAILABLE",
  REVISION_HISTORY_UNINITIALIZED: "REVISION_UNAVAILABLE",
  HISTORICAL_DELTA_TOO_LARGE: "REVISION_UNAVAILABLE",
  REVISION_MISMATCH: "REVISION_MISMATCH",
  REVISION_NOT_GRANTED: "REVISION_NOT_GRANTED",
  SEARCH_INDEX_UNAVAILABLE: "SEARCH_INDEX_UNAVAILABLE",
  CURSOR_INVALID: "CURSOR_INVALID",
};

/** #20's internal codes are mapped at the tool boundary so agentaab sees exactly the enumerated set (§7.1). */
export function toToolError(err: unknown): ToolError {
  if (err instanceof ToolError) return err;
  if (err instanceof RetrievalError) {
    const code = RETRIEVAL_CODE[err.code];
    const named = code === "REVISION_UNAVAILABLE" ? `the pinned revision can no longer be served (${err.code})` : err.code === "INVALID_QUERY" ? `invalid ${String(err.details.field ?? "query")}` : err.code;
    return new ToolError(code, named);
  }
  throw err;
}

/** Field-by-field comparison with the grant revision (A3). */
export function assertRevision(grant: ToolGrant, asserted: { seq: number; revisionId: string } | undefined): void {
  if (asserted && (asserted.seq !== grant.revision.seq || asserted.revisionId !== grant.revision.revisionId)) throw new ToolError("REVISION_NOT_GRANTED");
}

export function queryContext(grant: ToolGrant): QueryContext {
  return { workspaceId: grant.workspaceId, principal: { kind: "agent_grant", id: grant.principalId }, pinnedRevision: { seq: grant.revision.seq, revisionId: grant.revision.revisionId }, cursorScope: `grant:${grant.id}:${grant.workspaceId}` };
}

/** The two-key transport projection of #20's `QueryResult` (§5.2). #20's extra revision metadata moves to `retrieval`. */
export function projectRead<T>(res: QueryResult<T>, toolCallId: string | null) {
  const { revision, data, completeness, partialReasons, truncation, missing, coverage, page, trace } = res;
  return {
    revision: { seq: revision.seq, revisionId: revision.revisionId },
    retrieval: { createdAt: revision.createdAt, historyComplete: revision.historyComplete, resolvedFrom: "pinned" as const },
    data,
    completeness,
    partialReasons,
    truncation,
    missing,
    ...(coverage ? { coverage } : {}),
    ...(page ? { page } : {}),
    trace,
    toolCallId,
  };
}

export type ReadToolName = Exclude<ToolName, "graph_validate_patch">;

export async function runReadTool(db: SqlDatabase, name: ReadToolName, grant: ToolGrant, args: unknown, toolCallId: string | null, opts: { deadlineMs: number; log?: (line: Record<string, unknown>) => void }) {
  const svc = new GraphQueryService(db, { limits: { deadlineMs: opts.deadlineMs }, log: opts.log });
  const ctx = queryContext(grant);
  try {
    switch (name) {
      case "graph_search": {
        const { revision, ...q } = parseToolInput(name, args);
        assertRevision(grant, revision);
        return projectRead(await svc.search(ctx, { ...q, maxBodyChars: q.maxBodyChars ?? DEFAULT_BODY_CHARS }), toolCallId);
      }
      case "graph_get_nodes": {
        const { revision, ...q } = parseToolInput(name, args);
        assertRevision(grant, revision);
        return projectRead(await svc.getNodes(ctx, { ...q, maxBodyChars: q.maxBodyChars ?? DEFAULT_BODY_CHARS }), toolCallId);
      }
      case "graph_get_neighborhood": {
        const { revision, ...q } = parseToolInput(name, args);
        assertRevision(grant, revision);
        return projectRead(await svc.getNeighborhood(ctx, { ...q, maxBodyChars: q.maxBodyChars ?? DEFAULT_BODY_CHARS }), toolCallId);
      }
      case "graph_get_evidence": {
        const { revision, ...q } = parseToolInput(name, args);
        assertRevision(grant, revision);
        return projectRead(await svc.getEvidence(ctx, { ...q, maxChars: q.maxChars ?? DEFAULT_EVIDENCE_CHARS }), toolCallId);
      }
    }
  } catch (err) {
    throw toToolError(err);
  }
}

type NodeLike = { id: string; evidence?: Array<{ ref: { nodeId: string; anchorId: string | null; sourceId: string }; lineStart: number; lineEnd: number; deliveredLineEnd?: number }> };

/** The IDs and exact evidence line ranges a response actually contains (§8). Never text. */
export function returnedRefs(output: unknown): ReturnedRefs {
  const data = (output as { data?: { items?: unknown[]; nodes?: unknown[]; edges?: unknown[] } }).data;
  if (!data) return {};
  const nodes = ((data.items ?? data.nodes ?? []) as NodeLike[]).filter((n) => n && typeof n.id === "string");
  const evidence = new Map<string, { nodeId: string; anchorId: string | null; sourceId: string; lineStart: number; lineEnd: number }>();
  // A truncated excerpt audits only the lines it delivered, never the stored anchor's full span.
  const add = (e: { ref: { nodeId: string; anchorId: string | null; sourceId: string }; lineStart: number; lineEnd: number; deliveredLineEnd?: number }) => {
    const lineEnd = e.deliveredLineEnd ?? e.lineEnd;
    evidence.set(JSON.stringify([e.ref.nodeId, e.ref.anchorId, e.ref.sourceId, e.lineStart, lineEnd]), { nodeId: e.ref.nodeId, anchorId: e.ref.anchorId, sourceId: e.ref.sourceId, lineStart: e.lineStart, lineEnd });
  };
  for (const n of nodes) for (const e of n.evidence ?? []) add(e);
  // getEvidence returns evidence items directly in `items`.
  for (const it of (data.items ?? []) as Array<{ ref?: { nodeId: string; anchorId: string | null; sourceId: string }; lineStart?: number; lineEnd?: number; deliveredLineEnd?: number }>) {
    if (it.ref && typeof it.lineStart === "number" && typeof it.lineEnd === "number") add({ ref: it.ref, lineStart: it.lineStart, lineEnd: it.lineEnd, deliveredLineEnd: it.deliveredLineEnd });
  }
  // `graph_get_evidence` returns evidence items only: their node IDs are results too.
  const nodeIds = [...new Set([...nodes.map((n) => n.id), ...[...evidence.values()].map((e) => e.nodeId)])];
  const edges = ((data.edges ?? []) as Array<{ id: string }>).map((e) => e.id);
  const anchors = [...new Set([...evidence.values()].flatMap((e) => (e.anchorId ? [e.anchorId] : [])))];
  const sources = [...new Set([...evidence.values()].map((e) => e.sourceId))];
  return { ...(nodeIds.length ? { nodes: nodeIds } : {}), ...(edges.length ? { edges } : {}), ...(anchors.length ? { anchors } : {}), ...(sources.length ? { sources } : {}), ...(evidence.size ? { evidence: [...evidence.values()] } : {}) };
}
