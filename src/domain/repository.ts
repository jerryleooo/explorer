import type { LayoutBatchInput, LayoutBatchResult, NodeLayoutInput, NodeLayoutResult, PlacementPage, PlacementQuery } from "./spatial";
import type { DiffProjection, TimeResolution } from "./canonicalDiff";
import type {
  ClaimAttribution,
  ClaimBasis,
  InterchangeRef,
  ClaimOrigin,
  ConflictInfo,
  EdgeType,
  ExplorationEdge,
  ExplorationNode,
  ExplorationSession,
  Extraction,
  ExtractorInfo,
  FrontierInput,
  FrontierKnowledge,
  GenerationType,
  Graph,
  GraphDiff,
  GraphEvent,
  GraphExport,
  GraphRevision,
  GraphRevisionChange,
  Level,
  MergeConflictConfirmation,
  MergeCandidate,
  NewEdge,
  NewNode,
  NodeKnowledge,
  NodePatch,
  NodeRevision,
  NodeSourceAnchor,
  NodeStatus,
  NodeType,
  PatchOp,
  PatchOperation,
  Proposal,
  ProposalDiff,
  ProposalInputKind,
  ProposalView,
  Source,
  SourceAnchor,
  SourceKind,
  SourceMetadataChange,
  SourceMetadataSnapshot,
  SourceOrigin,
  SourcePatch,
  SourcePatchResult,
} from "./types";

export interface NewProposal {
  source: { kind: SourceKind; origin?: SourceOrigin; name: string; content: string };
  domain: string;
  extraction: Extraction;
  /** Merge candidates keyed by extracted node key (resolved to ids on insert). */
  mergeCandidates: Array<Omit<MergeCandidate, "proposedNodeId"> & { key: string }>;
  /** Optional existing node to attach root extracted nodes under (e.g. "Explore next layer"). */
  attachTo?: { nodeId: string; edgeType: EdgeType };
  inputKind?: ProposalInputKind;
  receipt?: CreationReceipt;
  /**
   * The revision the extractor was shown (#20 §10.3). If the head has moved by the time the proposal is created, the
   * request fails with `HEAD_MOVED` instead of recording a newer input base than the bytes the producer saw.
   */
  expectedBaseSeq?: number;
}

/** Identity of a keyed submission, written in the same batch as the proposal (§4.1.1). */
export interface CreationReceipt {
  key: string;
  hash: string;
}

export interface ReviewOptions {
  idempotencyKey?: string;
  /** The review log position the caller saw (0 before any review); a different one is `REVIEW_CHANGED`. */
  expectedReviewSeq?: number;
}

export interface NewDraftNodeSpec {
  id?: string;
  /** The source occurrence this claim comes from; defaults to the proposal's source. */
  sourceId?: string;
  type: NodeType;
  title: string;
  body?: string;
  domain?: string;
  confidence?: number | null;
  status?: NodeStatus;
  stopNote?: string | null;
  generationType?: GenerationType;
  anchor?: SourceAnchor | null;
  claimAttribution?: Partial<ClaimAttribution>;
  /** Asserted by trusted producers only (never parsed from requests); checked against `generationType`. */
  claimBasis?: ClaimBasis;
  /** Set by the reviewed import only (never parsed from requests): the entity's identity in another lineage. */
  interchange?: InterchangeRef;
  frontier?: {
    potential?: Level | null;
    uncertainty?: Level | null;
    nextAction?: string | null;
    blockedBy?: string | null;
    reopenCondition?: string | null;
  } | null;
  x?: number | null;
  y?: number | null;
}

export interface NewDraftEdgeSpec {
  id?: string;
  sourceId: string;
  targetId: string;
  type: EdgeType;
  generationType?: GenerationType;
  /** Set by the reviewed import only (never parsed from requests). */
  interchange?: InterchangeRef;
}

export type NewPatchOpInput =
  | {
      opId?: string;
      kind: "add_node";
      node: NewDraftNodeSpec;
      dependsOn?: string[];
      possibleDuplicateOf?: { nodeId: string; reason: string };
    }
  | { opId?: string; kind: "add_edge"; edge: NewDraftEdgeSpec; dependsOn?: string[] }
  | {
      opId?: string;
      kind: "update_node";
      nodeId: string;
      set: Partial<NodeKnowledge>;
      expect?: Partial<NodeKnowledge>;
      dependsOn?: string[];
    }
  | {
      opId?: string;
      kind: "remove_node";
      nodeId: string;
      expect?: Partial<NodeKnowledge>;
      dependsOn?: string[];
    }
  | {
      opId?: string;
      kind: "update_edge";
      edgeId: string;
      set: { type: EdgeType };
      expect?: { type: EdgeType };
      dependsOn?: string[];
    }
  | {
      opId?: string;
      kind: "remove_edge";
      edgeId: string;
      expect?: { type: EdgeType };
      dependsOn?: string[];
    }
  | { opId?: string; kind: "merge_nodes"; fromId: string; intoId: string; dependsOn?: string[] }
  | {
      opId?: string;
      kind: "attach_source";
      nodeId: string;
      sourceId?: string;
      anchor?: SourceAnchor | null;
      claimAttribution?: Partial<ClaimAttribution>;
      dependsOn?: string[];
    }
  | {
      opId?: string;
      kind: "set_frontier";
      nodeId: string;
      set: FrontierKnowledge;
      expect?: FrontierKnowledge | null;
      dependsOn?: string[];
    }
  | {
      opId?: string;
      kind: "clear_frontier";
      nodeId: string;
      expect?: FrontierKnowledge;
      dependsOn?: string[];
    }
  | {
      opId?: string;
      kind: "set_status";
      nodeId: string;
      status: NodeStatus;
      stopNote?: string | null;
      expect?: { status: NodeStatus };
      dependsOn?: string[];
    };

export interface NewPatchProposal {
  source?: { kind: SourceKind; origin?: SourceOrigin; name: string; content: string };
  sourceId?: string;
  domain?: string;
  inputKind?: ProposalInputKind;
  extractor?: ExtractorInfo;
  /** Producing claim origin for conflict guard (e.g. external/ai cannot overwrite personal nodes). */
  producingClaimOrigin?: ClaimAttribution["origin"];
  producingSpeaker?: string | null;
  /**
   * The accepted revision the author's view was based on (#16 §7.4). The ops are validated against that revision and it is
   * recorded as input and review base, so #6's (base, head] staleness and conflict rules apply. Defaults to the head.
   */
  base?: number;
  operations: NewPatchOpInput[];
  mergeCandidates?: MergeCandidate[];
  idempotencyKey?: string;
}

export interface PatchProposalResult {
  proposal: Proposal;
  operations: PatchOperation[];
  preview: GraphDiff;
}

export interface KeptSeparatePair {
  otherNodeId: string;
  otherTitle: string;
  /** Perspectives as they were when the review kept them apart. */
  thisAttribution: { origin: ClaimOrigin; speaker: string | null } | null;
  otherAttribution: { origin: ClaimOrigin; speaker: string | null } | null;
  proposalId: string;
  keptAt: string;
}

export interface DecideOperationsInput extends ReviewOptions {
  accept?: string[] | "all";
  reject?: string[];
  includeDependencies?: boolean;
  reason?: string;
  /** Confirmations of cross-perspective merges/attaches, each naming the op it authorizes. */
  confirmMergeConflicts?: MergeConflictConfirmation[];
}

export interface DecideOperationsResult {
  proposal: Proposal;
  revision: GraphRevision | null;
  rebased: boolean;
  replayed: boolean;
  includedDependencies?: string[];
  rejectedDependents?: string[];
}

export interface EditOperationInput extends ReviewOptions {
  op?: Partial<PatchOp>;
  node?: Partial<Pick<ExplorationNode, "type" | "title" | "body" | "status" | "stopNote" | "confidence" | "domain" | "claimAttribution">>;
  edge?: { type?: EdgeType; sourceId?: string; targetId?: string };
}

export interface RefreshProposalResult {
  proposal: Proposal;
  operations: PatchOperation[];
  head: number;
  previousReviewBaseSeq: number;
  conflicts: ConflictInfo[];
}

export interface GraphRevisionDetail {
  revision: GraphRevision;
  changes: GraphRevisionChange[];
  diff: GraphDiff;
}

export interface CursorStatus {
  name: string;
  revisionSeq: number;
  updatedAt: string;
  head: number;
}

/**
 * Storage port for the exploration graph. Implementations must not leak their
 * backing technology (D1, local SQLite, ...) into callers. Methods without an
 * explicit actor are human actions.
 */
export interface GraphRepository {
  /** The long-term graph only (accepted / manually created). */
  getGraph(): Promise<Graph>;
  getNode(id: string): Promise<ExplorationNode | null>;
  createNode(input: NewNode): Promise<{ node: ExplorationNode; edge: ExplorationEdge | null }>;
  updateNode(id: string, patch: NodePatch): Promise<ExplorationNode>;
  /** `expect.updatedAt` is the node version the caller confirmed; a different one is 409 STALE_ENTITY and nothing is written. */
  /** One #6 manual revision attaching a verified source excerpt to an accepted node; an exact repeat writes nothing (`revisionSeq: null`). */
  attachEvidence(nodeId: string, input: AttachEvidenceInput): Promise<AttachEvidenceResult>;
  deleteNode(id: string, expect?: { updatedAt?: string; relations?: string }): Promise<void>;
  /** Folds `fromId` into `intoId`: edges are re-pointed, the source reference kept, `fromId` removed. */
  mergeNodes(fromId: string, intoId: string, options?: { confirm?: MergeConflictConfirmation; updatedAt?: string; relations?: string; intoUpdatedAt?: string; intoRelations?: string }): Promise<ExplorationNode>;
  listRevisions(nodeId: string): Promise<NodeRevision[]>;

  createEdge(input: NewEdge): Promise<ExplorationEdge>;
  updateEdge(id: string, type: EdgeType, expect?: { type?: EdgeType }): Promise<ExplorationEdge>;
  deleteEdge(id: string): Promise<void>;

  setFrontier(nodeId: string, input: FrontierInput): Promise<ExplorationNode>;
  clearFrontier(nodeId: string): Promise<ExplorationNode>;

  createProposal(input: NewProposal): Promise<Proposal>;
  /** Runs `create` once per key: a retry or a concurrent duplicate gets the stored response with `replayed`. */
  withCreationKey<T extends object>(
    key: string | undefined,
    request: unknown,
    create: (receipt: CreationReceipt | undefined) => Promise<T>,
  ): Promise<T & { replayed?: boolean }>;
  getProposal(id: string): Promise<ProposalView>;
  listProposals(): Promise<Proposal[]>;
  /** Merges all (or selected) draft nodes into the long-term graph; approval is recorded, authorship is untouched. */
  acceptProposal(
    id: string,
    nodeIds?: string[],
    options?: ReviewOptions & { confirmMergeConflicts?: MergeConflictConfirmation[] },
  ): Promise<Proposal & { replayed?: boolean }>;
  discardProposal(id: string, options?: ReviewOptions): Promise<Proposal & { replayed?: boolean }>;
  resolveMergeCandidate(
    proposalId: string,
    proposedNodeId: string,
    existingNodeId: string,
    decision: "merge" | "keep",
    options?: ReviewOptions & { confirm?: MergeConflictConfirmation },
  ): Promise<ProposalView>;
  /** Accepted node pairs a review kept separate (or a rejected typed merge) that are both still accepted: offer Link as. */
  listKeptSeparate(nodeId: string): Promise<KeptSeparatePair[]>;
  getSource(id: string): Promise<Source>;
  listSources(): Promise<Source[]>;
  /** Auditable source reclassification and citation details (S3). */
  updateSource(id: string, patch: SourcePatch): Promise<SourcePatchResult>;
  listSourceHistory(id: string): Promise<SourceMetadataChange[]>;
  getSourceMetadataAt(input?: { revision?: number; sourceMetadataCutoff?: Record<string, number> }): Promise<SourceMetadataSnapshot>;

  getActiveSession(): Promise<ExplorationSession | null>;
  startSession(title: string): Promise<ExplorationSession>;
  endSession(id: string): Promise<ExplorationSession>;

  listEvents(filter: { entityId?: string; sessionId?: string }): Promise<GraphEvent[]>;
  exportAll(): Promise<GraphExport>;

  // Versioned Graph Diff (#6)
  getHead(): Promise<{ seq: number; revision: GraphRevision }>;
  /** The head revision seq without baselining: `seq` is null while the workspace has no history. Writes nothing. */
  peekHead(): Promise<{ seq: number | null; empty: boolean }>;
  /**
   * What history readers may rely on without initializing anything. `baselined` is false until the first history
   * access writes revision 0; `proposalExists` is whether the named proposal belongs to this workspace; `proposalBackfilled` is false for a legacy open draft whose operations are still
   * synthesized on first access. Pure read: unlike getHead, it never creates a baseline or backfills a draft.
   */
  peekHistory(proposalId?: string): Promise<{ baselined: boolean; proposalExists: boolean; proposalBackfilled: boolean }>;
  /** The accepted graph and evidence anchors as they are now, read without touching revision history. */
  getLiveSnapshot(): Promise<Graph & { anchors: NodeSourceAnchor[] }>;
  listGraphRevisions(opts?: { beforeSeq?: number; limit?: number }): Promise<GraphRevision[]>;
  getGraphRevision(seq: number): Promise<GraphRevisionDetail>;
  getGraphAt(seq: number): Promise<Graph & { anchors: NodeSourceAnchor[] }>;
  diffRevisions(from: number | "baseline" | "last_seen", to: number | "head", opts?: DiffProjection): Promise<GraphDiff>;
  resolveRevisionAt(time: string): Promise<TimeResolution>;
  resolveTimeRange(fromTime: string, toTime: string): Promise<TimeResolution & { fromSeq?: number; toSeq?: number; fromTime: string; toTime: string; rule: "half-open"; empty?: boolean }>;
  getProposalDiff(id: string): Promise<ProposalDiff>;
  getComparisonView(query: import("./comparisonView").ComparisonQuery): Promise<import("./comparisonView").ComparisonView | { available: false; reason: string }>;
  createPatchProposal(input: NewPatchProposal): Promise<PatchProposalResult & { replayed?: boolean }>;
  decideOperations(proposalId: string, input: DecideOperationsInput): Promise<DecideOperationsResult>;
  editOperation(proposalId: string, opId: string, input: EditOperationInput): Promise<PatchOperation>;
  refreshProposal(proposalId: string, options?: ReviewOptions): Promise<RefreshProposalResult & { replayed?: boolean }>;
  getCursor(name?: string): Promise<CursorStatus>;
  ackCursor(revisionSeq: number, name?: string): Promise<CursorStatus>;

  // Natural Exploration Map presentation store (#8): layout never creates graph revisions.
  /** One page of every eligible placement (accepted and the authorized preview's drafts), ignoring visibility filters. */
  getPlacements(query: PlacementQuery): Promise<PlacementPage>;
  /** Atomic, guarded batch for incremental settlement and Tidy. */
  applyLayout(input: LayoutBatchInput): Promise<LayoutBatchResult>;
  /** Deliberate manual drag, pin or unpin of one node. */
  setNodeLayout(id: string, input: NodeLayoutInput): Promise<NodeLayoutResult>;
}

export interface AttachEvidenceInput {
  sourceId: string;
  lineStart: number;
  lineEnd: number;
  quote: string;
  /** The node version the caller read; a different one is 409 STALE_ENTITY and nothing is written. */
  expectedUpdatedAt?: string;
}

export interface AttachEvidenceResult {
  node: ExplorationNode;
  anchor: NodeSourceAnchor;
  revisionSeq: number | null;
}

export class NotFoundError extends Error {}
export class ValidationError extends Error {}

export class UnprocessableError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** A write failed in a way no caller-visible drift explains (#17 §5.3): a storage fault, never reported as a stale preview. */
export class StorageIntegrityError extends Error {
  readonly code = "STORAGE_INTEGRITY_ERROR";
  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export class ConflictError extends Error {
  constructor(
    message: string,
    readonly code:
      | "STALE_CONFLICT" | "HEAD_MOVED" | "CONFLICT" | "REVIEW_CONFLICT" | "REVIEW_CHANGED" | "ALREADY_DECIDED"
      | "STALE_LAYOUT" | "NODE_PINNED" | "STALE_SOURCE" | "STALE_HEAD" | "STALE_ATTRIBUTION" | "TURN_IN_PROGRESS" | "ATTRIBUTION_CONFLICT"
      | "WORKSPACE_NOT_EMPTY" | "ID_COLLISION" | "JOB_IN_PROGRESS" | "JOB_LOST" | "REFERENCE_REMOVED_SINCE_BASE" | "PREVIEW_STALE" | "STALE_PROJECTION" | "STALE_ENTITY",
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
