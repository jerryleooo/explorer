import type {
  EdgeType,
  ExplorationEdge,
  ExplorationNode,
  ExplorationSession,
  FrontierInput,
  Graph,
  GraphEvent,
  GraphRevision,
  MergeConflictConfirmation,
  NewEdge,
  NewNode,
  NodePatch,
  NodeRevision,
  PatchOperation,
  Proposal,
  ProposalDiff,
  ProposalView,
  NodeSourceAnchor,
  Source,
  SourceKind,
  SourceMetadataChange,
  SourceOrigin,
  SourcePatch,
  SourcePatchResult,
} from "../src/domain/types";
import type { ConversationThreadView, ConversationTurn } from "../src/conversation/types";
import type { AdmitResult, CaptureView } from "../src/capture/types";
import type { DeviceRequestView, GrantSummary } from "../src/capture/deviceTypes";
import type { AuthorizeErrorResult, AuthorizeParams, ConnectionSummary, ConnectPreview } from "../src/capture/connect/types";
import type { ComparisonView } from "../src/domain/comparisonView";
import type { ProjectionResponse } from "../src/projection/contract";
import type {
  CursorStatus,
  DecideOperationsInput,
  DecideOperationsResult,
  EditOperationInput,
  KeptSeparatePair,
  RefreshProposalResult,
} from "../src/domain/repository";

/** The review version the reader was looking at; the server refuses the write if it has moved. */
export interface ReviewPrecondition {
  expectedReviewSeq: number;
}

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

/** Keeps the #6 error code and details (dependency lists, conflicts) for the review UI. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api${path}`, {
    signal,
    method,
    headers: body === undefined ? extraHeaders : { "content-type": "application/json", ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as ({ error?: string; code?: string } & Record<string, unknown>) | null;
    throw new ApiError(payload?.error ?? `${res.status} ${res.statusText}`, res.status, payload?.code, payload ?? {});
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const api = {
  graph: () => request<Graph>("GET", "/graph"),
  graphAt: (revision: number) => request<Graph>("GET", `/graph?revision=${revision}`),
  comparisonView: (query: string) => request<ComparisonView | { available: false; reason: string }>("GET", `/comparisons/view?${query}`),
  proposalDiff: (id: string) => request<ProposalDiff>("GET", `/proposals/${id}/diff`),
  decide: (id: string, input: DecideOperationsInput & ReviewPrecondition) => request<DecideOperationsResult>("POST", `/proposals/${id}/decisions`, input),
  editOperation: (id: string, opId: string, input: EditOperationInput & Partial<ReviewPrecondition>) =>
    request<PatchOperation>("PATCH", `/proposals/${id}/operations/${encodeURIComponent(opId)}`, input),
  lastSeen: () => request<CursorStatus>("GET", "/cursors/last_seen"),
  ackLastSeen: (revisionSeq: number) => request<CursorStatus>("POST", "/cursors/last_seen/ack", { revisionSeq }),
  head: () => request<{ seq: number }>("GET", "/revisions/head"),
  graphRevisions: (beforeSeq?: number) =>
    request<GraphRevision[]>("GET", `/revisions?limit=50${beforeSeq === undefined ? "" : `&beforeSeq=${beforeSeq}`}`),
  createNode: (input: NewNode) => request<{ node: ExplorationNode; edge: ExplorationEdge | null }>("POST", "/nodes", input),
  updateNode: (id: string, patch: NodePatch) => request<ExplorationNode>("PATCH", `/nodes/${id}`, patch),
  deleteNode: (id: string, expect: { updatedAt?: string; relations?: string } = {}) => {
    const params = new URLSearchParams();
    if (expect.updatedAt !== undefined) params.set("expectedUpdatedAt", expect.updatedAt);
    if (expect.relations !== undefined) params.set("expectedRelations", expect.relations);
    const query = params.toString();
    return request<void>("DELETE", `/nodes/${id}${query ? `?${query}` : ""}`);
  },
  setFrontier: (id: string, input: FrontierInput) => request<ExplorationNode>("PUT", `/nodes/${id}/frontier`, input),
  clearFrontier: (id: string) => request<ExplorationNode>("DELETE", `/nodes/${id}/frontier`),
  createEdge: (input: NewEdge) => request<ExplorationEdge>("POST", "/edges", input),
  updateEdge: (id: string, type: EdgeType, expectedType?: EdgeType) => request<ExplorationEdge>("PATCH", `/edges/${id}`, { type, ...(expectedType === undefined ? {} : { expectedType }) }),
  deleteEdge: (id: string) => request<void>("DELETE", `/edges/${id}`),
  mergeNode: (id: string, intoId: string, confirm?: MergeConflictConfirmation, expect: { updatedAt?: string; relations?: string; intoUpdatedAt?: string; intoRelations?: string } = {}) =>
    request<ExplorationNode>("POST", `/nodes/${id}/merge`, {
      intoId,
      ...(confirm ? { confirm } : {}),
      ...(expect.updatedAt === undefined ? {} : { expectedUpdatedAt: expect.updatedAt }),
      ...(expect.relations === undefined ? {} : { expectedRelations: expect.relations }),
      ...(expect.intoUpdatedAt === undefined ? {} : { intoExpectedUpdatedAt: expect.intoUpdatedAt }),
      ...(expect.intoRelations === undefined ? {} : { intoExpectedRelations: expect.intoRelations }),
    }),
  attachEvidence: (id: string, input: { sourceId: string; lineStart: number; lineEnd: number; quote: string; expectedUpdatedAt?: string }) =>
    request<{ node: ExplorationNode; anchor: NodeSourceAnchor; revisionSeq: number | null }>("POST", `/nodes/${id}/evidence`, input),
  keptSeparate: (id: string) => request<KeptSeparatePair[]>("GET", `/nodes/${id}/kept-separate`),
  exploreNext: (id: string, useAi = false) => request<Proposal>("POST", `/nodes/${id}/explore`, { useAi }),
  revisions: (id: string) => request<NodeRevision[]>("GET", `/nodes/${id}/revisions`),
  capabilities: () => request<{ captureApi?: boolean; captureConnect?: boolean; aiExtraction: boolean; aiConversation?: boolean; aiPatch?: boolean; aiAnswer?: boolean; demo?: boolean; workspaceId: string }>("GET", "/capabilities"),
  conversation: () => request<ConversationThreadView>("GET", "/conversation?limit=100"),
  turnByClientId: (clientTurnId: string) =>
    request<{ turn: ConversationTurn }>("GET", `/conversation/turns?clientTurnId=${encodeURIComponent(clientTurnId)}`),
  submitTurn: (body: SubmitTurnRequest) => request<{ turn: ConversationTurn; replayed?: boolean }>("POST", "/conversation/turns", body),
  retryTurn: (id: string, attempt: number) => request<{ turn: ConversationTurn; replayed?: boolean }>("POST", `/conversation/turns/${id}/retry`, { attempt }),
  cancelTurn: (id: string) => request<{ turn: ConversationTurn }>("POST", `/conversation/turns/${id}/cancel`),
  /** #42: a capture file the user chose to send. `allowSecrets` lists the exact findings the user confirmed after the warning. */
  uploadCapture: async (text: string, contentType: "application/json" | "text/markdown", allowSecrets?: string[]) => {
    const res = await fetch("/api/capture/manual", {
      method: "POST",
      headers: { "content-type": contentType, ...(allowSecrets?.length ? { "x-capture-allow-secrets": allowSecrets.join(",") } : {}) },
      body: text,
    });
    const payload = (await res.json().catch(() => null)) as ({ error?: string; code?: string } & Record<string, unknown>) | null;
    if (!res.ok) throw new ApiError(payload?.error ?? `${res.status} ${res.statusText}`, res.status, payload?.code, payload ?? {});
    return payload as unknown as { receipt: Omit<AdmitResult, "needsProcessing">; capture: CaptureView };
  },
  /** #42 device flow, human side. The intent header and the browser's own Origin are what the server checks (§5.3). */
  lookupDevice: (userCode: string) => request<{ request: DeviceRequestView }>("POST", "/capture/device/lookup", { userCode }),
  approveDevice: (id: string, input: { userCode: string; ttlSeconds: number; maxUploads: number }) =>
    request<{ request: DeviceRequestView }>("POST", `/capture/device/${id}/approve`, input, { "x-explorer-intent": "capture-device" }),
  denyDevice: (id: string) => request<{ request: DeviceRequestView }>("POST", `/capture/device/${id}/deny`, {}, { "x-explorer-intent": "capture-device" }),
  captureGrants: () => request<{ grants: GrantSummary[] }>("GET", "/capture/grants"),
  revokeCaptureGrant: (id: string) => request<{ grant: GrantSummary }>("POST", `/capture/grants/${id}/revoke`, {}, { "x-explorer-intent": "capture-device" }),
  /** #110 slice C: the approval page and the Connected tools list. */
  connectPreview: (params: AuthorizeParams) => request<ConnectPreview | AuthorizeErrorResult>("POST", "/capture/connect/preview", params),
  connectApprove: (params: AuthorizeParams, label: string) => request<{ status: "approved"; redirectTo: string } | AuthorizeErrorResult>("POST", "/capture/connect/approve", { ...params, label }, { "x-explorer-intent": "capture-connect" }),
  connectCancel: (params: AuthorizeParams) => request<{ status: "cancelled"; redirectTo: string } | AuthorizeErrorResult>("POST", "/capture/connect/cancel", params, { "x-explorer-intent": "capture-connect" }),
  connections: () => request<{ connections: ConnectionSummary[] }>("GET", "/capture/connections"),
  revokeConnection: (id: string) => request<{ connection: ConnectionSummary }>("POST", `/capture/connections/${encodeURIComponent(id)}/revoke`, {}, { "x-explorer-intent": "capture-connect" }),
  captures: () => request<{ captures: CaptureView[] }>("GET", "/capture/captures"),
  capture: (id: string) => request<{ capture: CaptureView }>("GET", `/capture/captures/${encodeURIComponent(id)}`),
  processCapture: (id: string) => request<{ capture: CaptureView }>("POST", `/capture/captures/${id}/process`),
  discardCapture: (id: string) => request<{ capture: CaptureView }>("POST", `/capture/captures/${id}/discard`),
  /** The renderer-neutral read model (§8.4); the map and the Compact List both read it. */
  projection: (workspaceId: string, query: Record<string, string | number | undefined>, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, String(value));
    return request<ProjectionResponse>("GET", `/workspaces/${encodeURIComponent(workspaceId)}/projection?${params}`, undefined, undefined, signal);
  },
  importSource: (
    input: { kind: SourceKind; origin?: SourceOrigin; name: string; content: string; domain?: string; attachToNodeId?: string; extractor?: "ai" | "structural" },
    idempotencyKey?: string,
  ) => request<Proposal>("POST", "/imports", input, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined),
  proposals: () => request<Proposal[]>("GET", "/proposals"),
  proposal: (id: string) => request<ProposalView>("GET", `/proposals/${id}`),
  acceptProposal: (id: string, nodeIds?: string[]) =>
    request<Proposal>("POST", `/proposals/${id}/accept`, nodeIds ? { nodeIds } : undefined),
  refreshProposal: (id: string, input: ReviewPrecondition & { idempotencyKey: string }) =>
    request<RefreshProposalResult>("POST", `/proposals/${id}/refresh`, input),
  discardProposal: (id: string, input: ReviewPrecondition, idempotencyKey: string) =>
    request<Proposal>("POST", `/proposals/${id}/discard`, input, { "Idempotency-Key": idempotencyKey }),
  resolveMerge: (
    id: string,
    input: ReviewPrecondition & { proposedNodeId: string; existingNodeId: string; decision: "merge" | "keep"; confirm?: MergeConflictConfirmation },
    idempotencyKey: string,
  ) => request<ProposalView>("POST", `/proposals/${id}/merge-candidates`, input, { "Idempotency-Key": idempotencyKey }),
  sources: () => request<Source[]>("GET", "/sources"),
  source: (id: string) => request<Source>("GET", `/sources/${id}`),
  updateSource: (id: string, patch: SourcePatch) => request<SourcePatchResult>("PATCH", `/sources/${id}`, patch),
  sourceHistory: (id: string) => request<SourceMetadataChange[]>("GET", `/sources/${id}/history`),
  activeSession: () => request<ExplorationSession | null>("GET", "/sessions/active"),
  startSession: (title: string) => request<ExplorationSession>("POST", "/sessions", { title }),
  endSession: (id: string) => request<ExplorationSession>("POST", `/sessions/${id}/end`),
  events: (filter: { entityId?: string; sessionId?: string }) =>
    request<GraphEvent[]>("GET", `/events?${new URLSearchParams(filter as Record<string, string>)}`),
};
