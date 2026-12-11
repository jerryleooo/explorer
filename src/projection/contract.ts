/**
 * The renderer-neutral read contract (#8 spec §8.4). Hybrid Map and Compact List both read this shape.
 * Nothing here knows about coordinates, cameras, React or a layout algorithm.
 */
import type { DiffFacets, DiffKind, DiffSummary, EdgeType, NodeStatus, NodeType, RevisionChangeEntityType } from "../domain/types";

/** Response caps of §8.4: entities/groups, edges, changes and evidence excerpts per response. */
export const PROJECTION_CAPS = {
  entities: 120,
  groups: 120,
  edges: 240,
  changes: 100,
  evidence: 20,
  hops: 2,
  /** Characters of an entity body per detail page. */
  content: 4000,
  /** Characters of one evidence quote; longer quotes are cut and flagged. */
  quote: 1200,
} as const;

export type ProjectionScope = "overview" | "neighborhood" | "detail" | "changes";
export type ProjectionMode = "before" | "diff" | "after";
export type ProjectionLayer = "all" | "accepted" | "pending";
/** Detail scope pages three collections independently. */
export type DetailSection = "body" | "edges" | "evidence";

/** `accepted` is knowledge on the map, `draft` is pending review, `historical` exists only as of the comparison. */
export type EntityState = "accepted" | "draft" | "historical";

export interface ProjectionQuery {
  workspaceId: string;
  /** Accepted revision: `head` or a concrete seq. Omitted means "the one the comparison ends on, else head". */
  revision?: "head" | number;
  /** `last_seen`, `rev:A..B` or `input:ID`; the same spec #7 puts in the URL. */
  compare?: string;
  /** Pinned bounds of an already-resolved `last_seen` comparison. */
  from?: number;
  to?: number;
  layer?: ProjectionLayer;
  /** Proposal diff part: `proposed`, `pending` or `committed`. */
  part?: "proposed" | "pending" | "committed";
  segment?: number;
  mode?: ProjectionMode;
  scope: ProjectionScope;
  /** Canonical node ID the read is centred on. */
  focus?: string;
  depth?: number;
  /** Overview drill-down key (`d:<domain>`), returns that group's entities. */
  group?: string;
  domain?: string;
  nodeTypes?: NodeType[];
  changeKinds?: DiffKind[];
  changeEntityTypes?: RevisionChangeEntityType[];
  section?: DetailSection;
  limit?: number;
  cursor?: string;
}

export interface ProjectionComparison {
  kind: "input" | "since-last-seen" | "revisions";
  label: string;
  beforeSeq: number;
  contextSeq: number;
  afterKind: "accepted" | "draft";
  layer: ProjectionLayer;
  historyComplete: boolean;
  proposalId?: string;
  inputStatus?: string;
  reviewBaseSeq?: number;
  /** The review log position pending pages are bound to; reviews send it back as `expectedReviewSeq`. */
  reviewSeq?: number;
  /** `live` coordinates follow head, otherwise they are as of `{ seq }`. */
  coordinateTime: "live" | { seq: number };
}

export interface ProjectionIdentity {
  workspaceId: string;
  /** Concrete accepted revision the read resolved to. */
  revisionSeq: number;
  headSeq: number;
  comparison: ProjectionComparison | null;
  mode: ProjectionMode;
  scope: ProjectionScope;
  focus: string | null;
  filters: { domain?: string; nodeTypes?: NodeType[]; changeKinds?: DiffKind[]; changeEntityTypes?: RevisionChangeEntityType[]; group?: string };
}

export interface ProjectionChangeRef {
  changeIds: string[];
  /** The strongest status among the entity's changes. */
  status: string;
  draft: boolean;
}

export interface ProjectionEntity {
  id: string;
  kind: "node";
  type: NodeType;
  title: string;
  domain: string;
  state: EntityState;
  status: NodeStatus;
  frontier: boolean;
  claimOrigin: string;
  authorship: string;
  approvedByHuman: boolean;
  inDegree: number;
  outDegree: number;
  change?: ProjectionChangeRef;
  /** Distance from the focus in a neighborhood read. */
  hop?: number;
}

export interface ProjectionEdge {
  id: string;
  type: EdgeType;
  sourceId: string;
  targetId: string;
  state: EntityState;
  change?: ProjectionChangeRef;
}

/** An endpoint outside this page: enough to name and open it. */
export interface ProjectionStub {
  id: string;
  title: string;
  type: NodeType;
  domain: string;
  state: EntityState;
  /** Part of the same traversal window, available on another page. */
  inWindow: boolean;
}

export interface ProjectionChangeCounts {
  added: number;
  changed: number;
  removed: number;
  merged: number;
  total: number;
}

export interface ProjectionGroup {
  key: string;
  label: string;
  entityCount: number;
  edgeCount: number;
  crossEdgeCount: number;
  frontierCount: number;
  changes: ProjectionChangeCounts;
}

export interface ProjectionLocator {
  kind: "node" | "edge" | "anchor" | "frontier";
  id: string;
  title?: string;
  type?: string;
  domain?: string;
  nodeId?: string;
  sourceId?: string;
  lineStart?: number | null;
  lineEnd?: number | null;
  quote?: string | null;
  sourceTitle?: string;
  targetTitle?: string;
}

export interface ProjectionChange {
  changeId: string;
  layer: string;
  draft: boolean;
  kind: DiffKind;
  entityType: RevisionChangeEntityType;
  entityId: string;
  facets: DiffFacets;
  fields: Array<{ field: string; before?: unknown; after?: unknown }>;
  before: ProjectionLocator | null;
  after: ProjectionLocator | null;
  opIds: string[];
  /** Entities that locate the change in a renderer. */
  locations: string[];
  mergedInto?: string;
}

export interface ProjectionEvidence {
  id: string;
  nodeId: string;
  sourceId: string;
  /** Null when the source is not readable in this workspace. */
  sourceName: string | null;
  sourceOrigin: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  quote: string | null;
  quoteTruncated: boolean;
  claimOrigin: string;
  speaker: string | null;
  state: EntityState;
}

export interface ProjectionImpact {
  edges: number;
  incidentEdges: Array<{ id: string; type: EdgeType; otherId: string; otherTitle: string; direction: "in" | "out" }>;
  frontier: boolean;
  evidence: number;
  children: number;
  /** Fingerprint of every incident relation (not just the first 50 listed): the precondition of delete and merge. */
  relationsDigest: string;
}

export interface ProjectionDetail {
  entity: ProjectionEntity;
  body: { text: string; offset: number; total: number };
  stopNote: string | null;
  confidence: number | null;
  frontier: { potential: string | null; uncertainty: string | null; nextAction: string | null; blockedBy: string | null; reopenCondition: string | null } | null;
  sourceRefs: string[];
  provenance: { generationType: string; sourceId?: string; model?: string };
  createdAt: string;
  updatedAt: string;
  impact: ProjectionImpact;
}

export interface ProjectionReviewOp {
  id: string;
  ord: number;
  kind: string;
  status: string;
  dependsOn: string[];
  label: string;
  entityId: string | null;
  /** Why it cannot be approved right now. */
  blocked: string | null;
}

export interface ProjectionReview {
  proposalId: string;
  status: string;
  /** Send back as `expectedReviewSeq` with every review command. */
  reviewSeq: number;
  headSeq: number;
  reviewBaseSeq: number;
  stale: boolean;
  ops: ProjectionReviewOp[];
}

export interface ProjectionTotals {
  /** Entities after filters, over the whole read, not just this page. */
  entities: number;
  unfilteredEntities: number;
  edges: number;
  changes: {
    /** Authoritative #6 totals of the selected layer, before any filter. */
    unfiltered: DiffSummary | null;
    layers: Partial<Record<"accepted" | "pending" | "original" | "segment", DiffSummary>>;
    /** Distinct changes in the selected layer. */
    count: number;
    /** Distinct changes matching the filters. */
    filteredCount: number;
  };
}

export interface ProjectionPage {
  limit: number;
  nextCursor: string | null;
  /** Detail scope pages its collections separately. */
  sections?: Partial<Record<DetailSection, string | null>>;
}

export interface ProjectionTarget {
  id: string;
  available: boolean;
  reason?: "not_in_view";
}

export interface ProjectionResponse {
  identity: ProjectionIdentity;
  /** Set when the comparison cannot be assembled (#6's explicit unavailable history). */
  unavailable?: { reason: string };
  target?: ProjectionTarget;
  entities: ProjectionEntity[];
  edges: ProjectionEdge[];
  stubs: ProjectionStub[];
  groups?: ProjectionGroup[];
  changes?: ProjectionChange[];
  evidence?: ProjectionEvidence[];
  detail?: ProjectionDetail;
  review?: ProjectionReview;
  totals: ProjectionTotals;
  page: ProjectionPage;
}
