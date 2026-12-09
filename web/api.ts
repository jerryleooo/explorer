import type {
  EdgeType,
  ExplorationEdge,
  ExplorationNode,
  ExplorationSession,
  FrontierInput,
  Graph,
  GraphEvent,
  NewEdge,
  NewNode,
  NodePatch,
  NodeRevision,
  Proposal,
  ProposalView,
  Source,
  SourceKind,
  SourceOrigin,
} from "../src/domain/types";
import type { ConversationThreadView, ConversationTurn } from "../src/conversation/types";

export interface SubmitTurnRequest {
  clientTurnId: string;
  intent: "organize" | "ask";
  mode: "ai" | "structural";
  text?: string;
  textOrigin?: SourceOrigin;
  attachments?: Array<{ name: string; content: string; origin?: SourceOrigin }>;
  unsupported?: Array<{ name: string; reason?: string }>;
  focus?: { nodeIds?: string[]; domain?: string };
  includeDrafts?: boolean;
  refinesProposalId?: string;
  copyFromTurnId?: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly status?: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as ({ error?: string; code?: string } & Record<string, unknown>) | null;
    const { error: _error, code: _code, ...details } = payload ?? {};
    throw new ApiError(payload?.error ?? `${res.status} ${res.statusText}`, payload?.code, res.status, details);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const api = {
  graph: () => request<Graph>("GET", "/graph"),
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
  capabilities: () => request<{ aiExtraction: boolean; aiConversation?: boolean }>("GET", "/capabilities"),
  conversation: () => request<ConversationThreadView>("GET", "/conversation?limit=100"),
  turnByClientId: (clientTurnId: string) =>
    request<{ turn: ConversationTurn }>("GET", `/conversation/turns?clientTurnId=${encodeURIComponent(clientTurnId)}`),
  submitTurn: (body: SubmitTurnRequest) => request<{ turn: ConversationTurn; replayed?: boolean }>("POST", "/conversation/turns", body),
  retryTurn: (id: string, attempt: number) => request<{ turn: ConversationTurn; replayed?: boolean }>("POST", `/conversation/turns/${id}/retry`, { attempt }),
  cancelTurn: (id: string) => request<{ turn: ConversationTurn }>("POST", `/conversation/turns/${id}/cancel`),
  importSource: (input: { kind: SourceKind; origin?: SourceOrigin; name: string; content: string; domain?: string; extractor?: "ai" | "structural" }) =>
    request<Proposal>("POST", "/imports", input),
  proposals: () => request<Proposal[]>("GET", "/proposals"),
  proposal: (id: string) => request<ProposalView>("GET", `/proposals/${id}`),
  acceptProposal: (id: string, nodeIds?: string[]) =>
    request<Proposal>("POST", `/proposals/${id}/accept`, nodeIds ? { nodeIds } : undefined),
  refreshProposal: (id: string) => request<unknown>("POST", `/proposals/${id}/refresh`, { idempotencyKey: crypto.randomUUID() }),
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
