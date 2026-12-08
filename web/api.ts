import type {
  EdgeType,
  ExplorationEdge,
  ExplorationNode,
  ExplorationSession,
  FrontierInput,
  Graph,
  GraphDiff,
  GraphEvent,
  GraphRevision,
  NewEdge,
  NewNode,
  NodePatch,
  NodeRevision,
  Proposal,
  ProposalDiff,
  ProposalView,
  Source,
  SourceKind,
  SourceOrigin,
} from "../src/domain/types";
import type { BatchLayoutUpdateInput, CursorStatus } from "../src/domain/repository";

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? `${res.status} ${res.statusText}`);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const api = {
  graph: (revision?: number) => request<Graph>("GET", revision === undefined ? "/graph" : `/graph?revision=${revision}`),
  updateLayout: (input: BatchLayoutUpdateInput) => request<{ updated: number }>("PATCH", "/layout", input),
  getHead: () => request<{ seq: number; revision: GraphRevision }>("GET", "/revisions/head"),
  listGraphRevisions: (limit = 30) => request<GraphRevision[]>("GET", `/revisions?limit=${limit}`),
  diffRevisions: (from: number | "baseline" | "last_seen", to: number | "head" = "head") =>
    request<GraphDiff>("GET", `/diff?from=${from}&to=${to}`),
  proposalDiff: (id: string) => request<ProposalDiff>("GET", `/proposals/${id}/diff`),
  getCursor: () => request<CursorStatus>("GET", "/cursors/last_seen"),
  ackCursor: (revisionSeq: number) => request<CursorStatus>("POST", "/cursors/last_seen/ack", { revisionSeq }),
  createNode: (input: NewNode) => request<{ node: ExplorationNode; edge: ExplorationEdge | null }>("POST", "/nodes", input),
  updateNode: (id: string, patch: NodePatch) => request<ExplorationNode>("PATCH", `/nodes/${id}`, patch),
  deleteNode: (id: string) => request<void>("DELETE", `/nodes/${id}`),
  setFrontier: (id: string, input: FrontierInput) => request<ExplorationNode>("PUT", `/nodes/${id}/frontier`, input),
  clearFrontier: (id: string) => request<ExplorationNode>("DELETE", `/nodes/${id}/frontier`),
  createEdge: (input: NewEdge) => request<ExplorationEdge>("POST", "/edges", input),
  updateEdge: (id: string, type: EdgeType) => request<ExplorationEdge>("PATCH", `/edges/${id}`, { type }),
  deleteEdge: (id: string) => request<void>("DELETE", `/edges/${id}`),
  mergeNode: (id: string, intoId: string) => request<ExplorationNode>("POST", `/nodes/${id}/merge`, { intoId }),
  exploreNext: (id: string, useAi = false) => request<Proposal>("POST", `/nodes/${id}/explore`, { useAi }),
  revisions: (id: string) => request<NodeRevision[]>("GET", `/nodes/${id}/revisions`),
  capabilities: () => request<{ aiExtraction: boolean }>("GET", "/capabilities"),
  importSource: (input: { kind: SourceKind; origin?: SourceOrigin; name: string; content: string; domain?: string; extractor?: "ai" | "structural" }) =>
    request<Proposal>("POST", "/imports", input),
  proposals: () => request<Proposal[]>("GET", "/proposals"),
  proposal: (id: string) => request<ProposalView>("GET", `/proposals/${id}`),
  acceptProposal: (id: string, nodeIds?: string[]) =>
    request<Proposal>("POST", `/proposals/${id}/accept`, nodeIds ? { nodeIds } : undefined),
  discardProposal: (id: string) => request<Proposal>("POST", `/proposals/${id}/discard`),
  resolveMerge: (id: string, proposedNodeId: string, existingNodeId: string, decision: "merge" | "keep") =>
    request<ProposalView>("POST", `/proposals/${id}/merge-candidates`, { proposedNodeId, existingNodeId, decision }),
  sources: () => request<Source[]>("GET", "/sources"),
  source: (id: string) => request<Source>("GET", `/sources/${id}`),
  activeSession: () => request<ExplorationSession | null>("GET", "/sessions/active"),
  startSession: (title: string) => request<ExplorationSession>("POST", "/sessions", { title }),
  endSession: (id: string) => request<ExplorationSession>("POST", `/sessions/${id}/end`),
  events: (filter: { entityId?: string; sessionId?: string }) =>
    request<GraphEvent[]>("GET", `/events?${new URLSearchParams(filter as Record<string, string>)}`),
};
