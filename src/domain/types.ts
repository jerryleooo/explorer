export const NODE_TYPES = ["question", "hypothesis", "evidence", "experiment", "finding", "opportunity"] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const EDGE_TYPES = ["led_to", "supports", "contradicts", "derived_from", "requires", "blocked_by", "similar_to"] as const;
export type EdgeType = (typeof EDGE_TYPES)[number];

/** Where exploration of a node currently stands; anything other than "open" is a recorded stop reason. */
export const NODE_STATUSES = ["open", "validated", "rejected", "blocked", "parked", "low_roi", "needs_more_evidence"] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export const LEVELS = ["low", "medium", "high"] as const;
export type Level = (typeof LEVELS)[number];

export const GENERATION_TYPES = ["human", "ai_extracted", "ai_generated", "ai_transformed", "import", "external_source"] as const;
/**
 * How content was produced:
 * - ai_extracted: AI structured an idea explicitly stated by the user/source
 * - ai_generated: AI introduced a new idea
 * - ai_transformed: AI rewrote/summarized existing content
 * - import: deterministic structural import of human content
 */
export type GenerationType = (typeof GENERATION_TYPES)[number];

/** Who actually produced the content. Approval never changes it. */
export type Authorship = "human" | "ai" | "mixed";
export type ActorType = "human" | "ai";

export function authorshipOf(generationType: GenerationType): Authorship {
  return generationType.startsWith("ai_") ? "ai" : "human";
}

/** Where in the source document a piece of the graph came from. Lines are 1-based and inclusive. */
export interface SourceAnchor {
  lineStart: number;
  lineEnd: number;
  quote: string;
}

export const SOURCE_ORIGINS = ["personal", "external", "mixed", "unknown"] as const;
/** Whose thinking a source document represents; defaults to "unknown" rather than guessing "personal". */
export type SourceOrigin = (typeof SOURCE_ORIGINS)[number];

export const CLAIM_ORIGINS = ["personal", "external", "ai", "mixed", "unknown"] as const;
/** Whose perspective or claim an individual node expresses, orthogonal to graph authorship and human approval. */
export type ClaimOrigin = (typeof CLAIM_ORIGINS)[number];

/**
 * How a node's claim attribution was determined; decides what a source reclassification may re-derive.
 * `legacy` rows (and writers that do not assert a basis) are never re-derived.
 */
export const CLAIM_BASES = ["source", "content", "model", "generated", "human", "merge", "legacy"] as const;
export type ClaimBasis = (typeof CLAIM_BASES)[number];

export interface ClaimAttribution {
  origin: ClaimOrigin;
  speaker: string | null;
  evidence: string | null;
  /** Assigned by the writer, never trusted from requests or model output. Absent means `legacy`. */
  basis?: ClaimBasis;
}

export function claimBasisOf(attribution: Pick<ClaimAttribution, "basis"> | null | undefined): ClaimBasis {
  return attribution?.basis ?? "legacy";
}

export const UNKNOWN_CLAIM_ATTRIBUTION: ClaimAttribution = { origin: "unknown", speaker: null, evidence: null };

export function normalizeSourceOrigin(value: unknown): SourceOrigin {
  return typeof value === "string" && (SOURCE_ORIGINS as readonly string[]).includes(value) ? (value as SourceOrigin) : "unknown";
}

export function normalizeClaimBasis(value: unknown): ClaimBasis {
  return typeof value === "string" && (CLAIM_BASES as readonly string[]).includes(value) ? (value as ClaimBasis) : "legacy";
}

export function normalizeClaimOrigin(value: unknown): ClaimOrigin {
  return typeof value === "string" && (CLAIM_ORIGINS as readonly string[]).includes(value) ? (value as ClaimOrigin) : "unknown";
}

export interface Provenance {
  generationType: GenerationType;
  sourceId?: string;
  anchor?: SourceAnchor;
  /** Number of other nodes folded into this node via mergeNodes (persisted even for same-source merges). */
  mergedCount?: number;
  capabilityId?: string;
  capabilityVersion?: string;
  model?: string;
  traceId?: string;
  sessionId?: string;
  /** Where this entity came from in another lineage (#16 §7.3); makes a re-import resolve to the same local entity. */
  interchange?: InterchangeRef;
}

export interface InterchangeRef {
  namespace: string;
  externalId: string;
  artifactDigest: string;
  jobId: string;
}

/** Shared by nodes, edges and frontiers: authorship, approval and provenance stay separable. */
export interface Attribution {
  authorship: Authorship;
  provenance: Provenance;
  approvedByHuman: boolean;
  approvedAt: string | null;
}

/** Frontier is a state attached to a node, not a node type. */
export interface FrontierState {
  potential: Level | null;
  uncertainty: Level | null;
  nextAction: string | null;
  blockedBy: string | null;
  reopenCondition: string | null;
  lastExploredAt: string;
  authorship: Authorship;
  generationType: GenerationType;
  approvedByHuman: boolean;
}

export interface ExplorationNode extends Attribution {
  id: string;
  /** Set while the node is part of a not-yet-accepted Proposed Graph. */
  proposalId: string | null;
  type: NodeType;
  title: string;
  body: string;
  status: NodeStatus;
  /** Conclusion or reason recorded when exploration stopped. */
  stopNote: string | null;
  /** 0..1 */
  confidence: number | null;
  /** Domain / project grouping (metadata, not a node). */
  domain: string;
  sourceRefs: string[];
  /** Whose claim/perspective this node represents, independent of graph authorship and human approval. */
  claimAttribution: ClaimAttribution;
  /** Persisted spatial coordinates on the canvas; null until placed or dragged. */
  x: number | null;
  y: number | null;
  /** When true, the node's position is locked on the canvas. */
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  frontier: FrontierState | null;
}

export interface ExplorationEdge extends Attribution {
  id: string;
  proposalId: string | null;
  sourceId: string;
  targetId: string;
  type: EdgeType;
  createdAt: string;
}

export interface Graph {
  nodes: ExplorationNode[];
  edges: ExplorationEdge[];
}

export const SOURCE_KINDS = ["markdown", "text", "conversation"] as const;
/** What a stored source row may hold: the kinds above plus the synthetic source a reviewed import records for itself (#16 §7.1). Requests never carry it. */
export const STORED_SOURCE_KINDS = [...SOURCE_KINDS, "interchange"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface Source {
  id: string;
  kind: SourceKind;
  origin: SourceOrigin;
  name: string;
  content: string;
  contentHash?: string | null;
  /** Optional citation details (S3). Stored only; the URL is never fetched. */
  author?: string | null;
  publisher?: string | null;
  originalUrl?: string | null;
  publishedAt?: string | null;
  /** Compare-and-swap slot for source metadata corrections; 0 until the first correction. */
  metadataSeq?: number;
  createdAt: string;
}

/** The auditable subset of a source that `PATCH /api/sources/:id` changes. */
export interface SourceMetadata {
  origin: SourceOrigin;
  author: string | null;
  publisher: string | null;
  originalUrl: string | null;
  publishedAt: string | null;
}

export interface SourceMetadataChange {
  sourceId: string;
  seq: number;
  before: SourceMetadata;
  after: SourceMetadata;
  reason: string | null;
  graphRevisionSeq: number | null;
  headAtWrite: number;
  createdAt: string;
}

/** Source details at a graph revision; the building block of a Snapshot export (#16). */
export interface SourceMetadataSnapshot {
  mode: "fixed" | "live";
  revision: number;
  sourceMetadataCutoff: Record<string, number>;
  sources: Array<{ id: string } & SourceMetadata>;
}

export interface SourcePatch {
  origin?: SourceOrigin;
  author?: string | null;
  publisher?: string | null;
  originalUrl?: string | null;
  publishedAt?: string | null;
  reapplyToNodes?: boolean;
  reason?: string;
  dryRun?: boolean;
  expected?: { metadataSeq: number; headSeq?: number };
}

export interface SourcePatchResult {
  source: Source;
  updatedNodeIds: string[];
  skipped: { content: number; model: number; generated: number; human: number; merge: number; legacy: number; unchanged: number };
  expected: { metadataSeq: number; headSeq: number };
}

export interface ExtractorInfo {
  capabilityId: string;
  capabilityVersion: string;
  /** The input/output schema version the capability was invoked with, recorded before the first invocation. */
  schemaVersion?: string;
  model?: string;
  traceId?: string;
  /** Set to "unavailable" when the search index could not serve merge-candidate search (#20 §10.3). */
  mergeCandidates?: "unavailable";
}

export interface MergeCandidate {
  proposedNodeId: string;
  existingNodeId: string;
  /** 0..1 */
  likelihood: number;
  reason: string;
}

export type ProposalStatus = "open" | "accepted" | "discarded" | "no_change" | "superseded";
export type ProposalInputKind = "import" | "explore_next" | "patch" | "conversation" | "interchange";

export interface Proposal {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceOrigin: SourceOrigin;
  status: ProposalStatus;
  domain: string;
  extractor: ExtractorInfo;
  mergeCandidates: MergeCandidate[];
  baseRevisionSeq: number | null;
  inputBaseRevisionSeq?: number | null;
  inputBaseKind?: "recorded" | "migrated_baseline";
  reviewBaseRevisionSeq?: number | null;
  inputPatchHash?: string | null;
  resultRevisionSeqs?: number[];
  inputKind: ProposalInputKind;
  operationCount?: number;
  /** Set for proposals produced by a conversation turn (#9). */
  turnId?: string;
  /** Set when the draft came from an agent capture (#42). `clientName` is what the agent declared about itself, unverified. */
  capture?: { id: string; clientName: string | null };
  /** The earlier draft this one refines; that draft is `superseded`. */
  supersedesProposalId?: string;
  createdAt: string;
  resolvedAt: string | null;
}

/** A proposal plus its draft graph; `graph` also contains the long-term nodes that draft edges point at. */
export interface ProposalView {
  proposal: Proposal;
  graph: Graph;
  /** Long-term nodes named by merge candidates. */
  mergeTargets: ExplorationNode[];
  operations: PatchOperation[];
  head: number;
  stale: boolean;
  conflictCount: number;
}

export interface NodeContent {
  type: NodeType;
  title: string;
  body: string;
  status: NodeStatus;
  stopNote: string | null;
  confidence: number | null;
  domain: string;
  /** Present on revisions written since attribution corrections became auditable. */
  claimAttribution?: ClaimAttribution;
}

export interface NodeRevision {
  id: string;
  nodeId: string;
  previousRevisionId: string | null;
  content: NodeContent;
  actorType: ActorType;
  generationType: GenerationType;
  provenance: Provenance;
  sessionId: string | null;
  createdAt: string;
}

export interface ExplorationSession {
  id: string;
  title: string;
  startedAt: string;
  endedAt: string | null;
  summary: string | null;
}

export type EntityType = "node" | "edge" | "frontier" | "proposal" | "source";
export type EventType = "created" | "updated" | "deleted" | "merged" | "accepted" | "discarded";

export interface GraphEvent {
  id: string;
  sessionId: string | null;
  revisionId?: string | null;
  actorType: ActorType;
  eventType: EventType;
  entityType: EntityType;
  entityId: string;
  before: unknown;
  after: unknown;
  timestamp: string;
}

export interface NewNode {
  type: NodeType;
  title: string;
  body?: string;
  domain?: string;
  claimAttribution?: Partial<ClaimAttribution>;
  x?: number | null;
  y?: number | null;
  pinned?: boolean;
  /** Optionally attach the new node beneath an existing one. */
  parent?: { nodeId: string; edgeType: EdgeType };
}

export type NodeFieldsPatch = Partial<
  Pick<ExplorationNode, "type" | "title" | "body" | "status" | "stopNote" | "confidence" | "domain" | "sourceRefs" | "x" | "y" | "pinned">
>;

export type NodePatch = NodeFieldsPatch & {
  /** Human correction of the node's perspective (S3). Written as basis `human`. */
  claimAttribution?: Partial<Pick<ClaimAttribution, "origin" | "speaker" | "evidence">>;
  attributionReason?: string;
  /** The attribution the user saw; a mismatch returns 409 STALE_ATTRIBUTION. */
  expectedAttribution?: Pick<ClaimAttribution, "origin" | "speaker">;
  /** The `updatedAt` of the node the editor read; a different one means it changed meanwhile: 409 STALE_ENTITY, nothing written. */
  expectedUpdatedAt?: string;
};

export interface NewEdge {
  sourceId: string;
  targetId: string;
  type: EdgeType;
}

export type FrontierInput = Partial<Pick<FrontierState, "potential" | "uncertainty" | "nextAction" | "blockedBy" | "reopenCondition">> & {
  touch?: boolean;
};

/** Output of a graph extractor, keyed by extractor-local keys before ids are assigned. */
export interface ExtractedNode {
  key: string;
  type: NodeType;
  title: string;
  body: string;
  generationType: GenerationType;
  confidence: number | null;
  anchor: SourceAnchor | null;
  claimAttribution?: ClaimAttribution;
  /** Set only by the structural importer: `source` for no-speaker lines, `content` for speaker cues. */
  claimBasis?: ClaimBasis;
  frontier: { nextAction: string | null; potential: Level | null; uncertainty: Level | null } | null;
}

export interface ExtractedEdge {
  sourceKey: string;
  targetKey: string;
  type: EdgeType;
  generationType: GenerationType;
}

export interface ExtractedMerge {
  key: string;
  existingNodeId: string;
  likelihood: number;
  reason: string;
}

export interface Extraction {
  domain: string;
  nodes: ExtractedNode[];
  edges: ExtractedEdge[];
  mergeCandidates: ExtractedMerge[];
  extractor: ExtractorInfo;
}

export type RevisionKind = "baseline" | "manual" | "proposal";
export type RevisionChangeEntityType = "node" | "edge" | "frontier" | "anchor";
export type RevisionChangeKind = "baseline" | "created" | "updated" | "deleted" | "merged";

export interface DiffSummary {
  nodesAdded: number;
  nodesChanged: number;
  nodesRemoved: number;
  nodesMerged: number;
  nodesMovedDomain: number;
  edgesAdded: number;
  linksBetweenExisting: number;
  edgesChanged: number;
  edgesRemoved: number;
  frontierOpened: number;
  frontierReopened: number;
  frontierResolved: number;
  frontierChanged: number;
  anchorsAdded: number;
  anchorsRemoved: number;
  /** Alias of anchorsAdded so existing callers and the smoke script keep a stable field. */
  sourcesAttached: number;
}

export interface GraphRevision {
  id: string;
  seq: number;
  parentSeq: number | null;
  reviewBaseSeq: number | null;
  kind: RevisionKind;
  actorType: ActorType;
  proposalId: string | null;
  sessionId: string | null;
  historyComplete: boolean;
  summary: DiffSummary;
  createdAt: string;
  label?: string;
}

export interface GraphRevisionChange {
  id: string;
  revisionId: string;
  revisionSeq?: number;
  ord: number;
  opId: string | null;
  entityType: RevisionChangeEntityType;
  entityId: string;
  changeKind: RevisionChangeKind;
  cause?: unknown;
  before: unknown;
  after: unknown;
}

export interface NodeSourceAnchor {
  id: string;
  nodeId: string;
  sourceId: string;
  anchor: SourceAnchor | null;
  claimAttribution: ClaimAttribution;
  revisionId: string | null;
  createdAt: string;
}

export interface GraphCursor {
  name: string;
  revisionSeq: number;
  updatedAt: string;
}

export type NodeKnowledge = Pick<
  ExplorationNode,
  "type" | "title" | "body" | "status" | "stopNote" | "confidence" | "domain" | "claimAttribution" | "sourceRefs"
>;

export type FrontierKnowledge = Pick<
  FrontierState,
  "potential" | "uncertainty" | "nextAction" | "blockedBy" | "reopenCondition"
>;

export type PatchOpStatus = "pending" | "accepted" | "rejected" | "conflict";

export interface ConflictInfo {
  opId: string;
  entityType: RevisionChangeEntityType;
  entityId: string;
  changedInSeq: number | null;
  reason: string;
  before: unknown;
  after: unknown;
}

/** What the user saw for one side of a cross-perspective merge or attach. */
export interface PerspectiveView {
  origin: ClaimOrigin;
  speaker: string | null;
}

/** A user's explicit confirmation of a merge or attach across perspectives, bound to the pair and the attributions seen. */
export interface MergeConflictConfirmation {
  fromId: string;
  intoId: string;
  /** Required on decision requests and stored confirmations (the op it authorizes). */
  opId?: string;
  from: PerspectiveView;
  into: PerspectiveView;
}

export type AttributionConflictReason = "unconfirmed" | "stale" | "chained";

/** `from`/`into` are the attributions at the moment the op would apply (after every earlier op of the same request). */
export interface AttributionConflictPair {
  fromId: string;
  intoId: string;
  opId?: string;
  from: PerspectiveView;
  into: PerspectiveView;
  reason: AttributionConflictReason;
}

export interface OpDecision {
  at: string;
  reviewLogId?: string;
  /** Head seen by an explicit edit of this op; changes up to it no longer conflict with it. */
  reviewedSeq?: number;
  editedFrom?: unknown;
  reason?: string;
  legacy?: boolean;
  /** The cross-perspective confirmation that authorizes this op (rewritten merge candidates). */
  attributionConfirmation?: MergeConflictConfirmation;
  /** Confirmations a refresh cleared because an attribution they were given for has since changed. */
  attributionConfirmationHistory?: Array<MergeConflictConfirmation & { clearedAt: string }>;
}

export type PatchOp =
  | { kind: "add_node"; nodeId: string; possibleDuplicateOf?: { nodeId: string; reason: string } }
  | { kind: "add_edge"; edgeId: string }
  | { kind: "update_node"; nodeId: string; set: Partial<NodeKnowledge>; expect: Partial<NodeKnowledge> }
  | { kind: "remove_node"; nodeId: string; expect: Partial<NodeKnowledge> }
  | { kind: "update_edge"; edgeId: string; set: { type: EdgeType }; expect: { type: EdgeType } }
  | { kind: "remove_edge"; edgeId: string; expect: { type: EdgeType } }
  | { kind: "merge_nodes"; fromId: string; intoId: string }
  | { kind: "attach_source"; anchorId: string; nodeId: string; sourceId: string; anchor: SourceAnchor | null; claimAttribution: ClaimAttribution }
  | { kind: "set_frontier"; nodeId: string; set: FrontierKnowledge; expect: FrontierKnowledge | null }
  | { kind: "clear_frontier"; nodeId: string; expect: FrontierKnowledge }
  | { kind: "set_status"; nodeId: string; status: NodeStatus; stopNote: string | null; expect: { status: NodeStatus } };

export interface PatchOperation {
  id: string;
  proposalId: string;
  ord: number;
  op: PatchOp;
  dependsOn: string[];
  status: PatchOpStatus;
  decision: OpDecision | null;
  conflict?: ConflictInfo;
  committedRevisionId: string | null;
  committedRevisionSeq: number | null;
  createdAt: string;
}

export interface FieldDiff {
  field: string;
  before?: unknown;
  after?: unknown;
  composed?: boolean;
  segments?: Array<{ seq: number; before: unknown; after: unknown }>;
}

export interface DiffEntryAttribution {
  authorship: Authorship;
  generationType: GenerationType;
  provenance: Provenance;
  claimAttribution?: ClaimAttribution;
}

export type FrontierTransitionKind = "opened" | "reopened" | "resolved" | "changed";
export type DiffKind = "added" | "changed" | "removed" | "merged";

export interface LocatorContext {
  parentIds: string[];
  childIds: string[];
  incidentEdgeIds: string[];
  parentCount: number;
  childCount: number;
  incidentEdgeCount: number;
}

export interface PositionHint {
  x: number;
  y: number;
  capturedAtSeq: number;
}

export interface AnchorRef {
  anchorId: string;
  sourceId: string;
  lineStart: number | null;
  lineEnd: number | null;
  quote: string | null;
  claimAttribution: ClaimAttribution;
}

export interface NodeLocator {
  nodeId: string;
  type: NodeType;
  title: string;
  domain: string;
  status: NodeStatus;
  hasFrontier: boolean;
  claimAttribution: ClaimAttribution;
  provenance: Provenance;
  anchors: AnchorRef[];
  context: LocatorContext;
  position: PositionHint | null;
  existsAtHead?: boolean;
  attributed?: boolean;
}

export interface NodeRef {
  nodeId: string;
  title: string;
  domain: string;
  position: PositionHint | null;
  existsAtHead?: boolean;
}

export interface EdgeLocator {
  edgeId: string;
  type: EdgeType;
  attribution: DiffEntryAttribution;
  source: NodeRef;
  target: NodeRef;
  attributed?: boolean;
}

export interface AnchorLocator {
  anchorId: string;
  nodeId: string;
  /** Domain of the anchored node, so domain filters can match evidence. */
  domain: string;
  attributed?: boolean;
  sourceId: string;
  lineStart: number | null;
  lineEnd: number | null;
  quote: string | null;
  claimAttribution: ClaimAttribution;
}

export interface FrontierLocator {
  nodeId: string;
  domain: string;
  attributed?: boolean;
  frontier: FrontierKnowledge | null;
  status: NodeStatus;
}

export type Locator = NodeLocator | EdgeLocator | AnchorLocator | FrontierLocator;

export interface DiffFacets {
  movedDomain?: { from: string; to: string };
  endpointsChanged?: boolean;
  betweenExisting?: boolean;
  crossDomain?: boolean;
  frontierTransition?: FrontierTransitionKind;
}

export interface DiffTransition {
  seq: number;
  revisionChangeId: string;
  changeKind: RevisionChangeKind;
  cause: unknown;
}

export interface MergeHop {
  fromId: string;
  intoId: string;
  seq: number;
  revisionChangeId: string;
}

export interface MergeTerminal {
  entityKey: string;
  presentAtTo: boolean;
  removedAtSeq: number | null;
  removedRevisionChangeId: string | null;
  entryChangeId: string | null;
  locator: NodeLocator;
}

export interface DiffEntry {
  changeId: string;
  entityKey: string;
  entityType: RevisionChangeEntityType;
  entityId: string;
  kind: DiffKind;
  facets: DiffFacets;
  fields: FieldDiff[];
  before: Locator | null;
  after: Locator | null;
  revisionChangeIds: string[];
  transitions: DiffTransition[];
  opIds: string[];
  attribution: DiffEntryAttribution | null;
  mergeChain?: MergeHop[];
  mergedInto?: string;
  mergeTerminal?: MergeTerminal;
  repointedEdgeChangeIds?: string[];
  movedAnchorChangeIds?: string[];
  interleavedChanges?: Array<{ seq: number; revisionChangeId: string; fields: string[] }>;
  supersededBy?: Array<{ seq: number; revisionChangeId: string; fields: string[] }>;
}

export interface BlockedOp {
  opId: string;
  entityType?: string;
  entityId?: string;
  changedInSeq?: number | null;
  reason: string;
  before?: unknown;
  after?: unknown;
  /** Set when the operation is blocked only because of what it depends on. */
  code?: "rejected_dependency" | "blocked_dependency";
  dependencyOpIds?: string[];
}

export interface RevisionRef {
  kind: "revision";
  seq: number;
  revisionId: string;
  createdAt: string;
  historyComplete: boolean;
}

export interface DraftRef {
  kind: "draft";
  proposalId: string;
  baseSeq: number;
  headSeq: number;
  reviewLogSeq?: number;
  part?: "proposed" | "pending";
  state?: "current" | "rebasable" | "conflicted";
}

export interface DiffPage {
  limit: number;
  nextCursor: string | null;
  total: number;
}

export interface GraphDiff {
  from: RevisionRef;
  to: RevisionRef | DraftRef;
  historyComplete: boolean;
  label: string;
  summary: DiffSummary;
  totalSummary: DiffSummary;
  filteredSummary?: DiffSummary;
  entries: DiffEntry[];
  blocked?: BlockedOp[];
  page: DiffPage;
  empty?: boolean;
  inputPatchHash?: string;
}

export interface CommittedField {
  field: string;
  before?: unknown;
  after?: unknown;
  composed: boolean;
  segments?: Array<{ seq: number; before: unknown; after: unknown }>;
}

export interface CommittedDiff extends GraphDiff {
  segments: Array<{ seq: number; revisionId: string; entries: DiffEntry[] }>;
  interleavedRevisionSeqs: number[];
}

export type ProposalDiff =
  | {
      available: true;
      proposalId: string;
      status: ProposalStatus;
      inputBaseSeq: number;
      inputBaseKind: "recorded" | "migrated_baseline";
      reviewBaseSeq: number;
      headSeq: number;
      resultRevisionSeqs: number[];
      inputPatchHash: string | null;
      historyComplete: boolean;
      label?: string;
      proposed?: GraphDiff;
      pending?: GraphDiff;
      committed?: CommittedDiff | null;
      base: RevisionRef;
      head: RevisionRef;
      preview: GraphDiff;
    }
  | {
      available: false;
      proposalId: string;
      reason: string;
    };

export interface ReviewLogEntry {
  id: string;
  proposalId: string;
  seq: number;
  action: string;
  idempotencyKey: string | null;
  requestHash: string;
  result: unknown;
  revisionId: string | null;
  createdAt: string;
}

export interface GraphExport extends Graph {
  version: 1;
  exportedAt: string;
  sources: Source[];
  sourceMetadataChanges: SourceMetadataChange[];
  revisions: NodeRevision[];
  sessions: ExplorationSession[];
  events: GraphEvent[];
  graphRevisions: GraphRevision[];
  revisionChanges: GraphRevisionChange[];
  proposalOperations: PatchOperation[];
  proposalReviewLog: ReviewLogEntry[];
  sourceAnchors: NodeSourceAnchor[];
  cursors: GraphCursor[];
  /** Conversation rows (#9). Empty on a database that has not applied 0006. */
  conversationThreads: ConversationThreadRecord[];
  conversationTurns: ConversationTurnRecord[];
  conversationMessages: ConversationMessageRecord[];
  proposalSources: ProposalSourceLink[];
}

export interface ConversationThreadRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationTurnRecord {
  id: string;
  threadId: string;
  seq: number;
  clientTurnId: string;
  intent: string;
  mode: string;
  status: string;
  attempt: number;
  focus: unknown;
  includeDrafts: boolean;
  refinesProposalId: string | null;
  copiedFromTurnId: string | null;
  refinementSnapshot: unknown;
  baseRevisionSeq: number | null;
  contextManifest: unknown;
  producer: unknown;
  error: unknown;
  createdAt: string;
  completedAt: string | null;
}

export interface ConversationMessageRecord {
  id: string;
  threadId: string;
  turnId: string;
  ord: number;
  role: string;
  kind: string;
  sourceId: string | null;
  proposalId: string | null;
  revisionId: string | null;
  body: string;
  payload: unknown;
  createdAt: string;
}

export interface ProposalSourceLink {
  proposalId: string;
  sourceId: string;
  ord: number;
}
