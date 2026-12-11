import type {
  Authorship,
  ClaimAttribution,
  EdgeType,
  FrontierState,
  GenerationType,
  NodeStatus,
  NodeType,
  SourceKind,
  SourceOrigin,
} from "../domain/types";
import type { PerspectiveBucket } from "../domain/attribution";

export type RetrievalPurpose = "patch_matching" | "qa" | "focus";

/** Trusted context, built by server middleware. No request field can set it (§3.1). */
export interface QueryContext {
  workspaceId: string;
  principal: { kind: "user" | "agent_grant"; id: string };
  pinnedRevision?: RevisionRef;
  /** Binds opaque cursors to their issuer: a cursor from one scope is `CURSOR_INVALID` in another (#21 §11.3). */
  cursorScope?: string;
}

export type RevisionRef = { namespace?: string; seq: number; revisionId: string };
export type EntityRef = { type: "node" | "edge" | "anchor" | "frontier"; id: string };
export type EvidenceRef = { nodeId: string; anchorId: string | null; sourceId: string };

export type PartialReason = "deadline" | "work_cap" | "term_postings_capped" | "scan_window";

export interface Truncation {
  kind: "limit" | "fanout" | "body" | "quote" | "budget" | "evidence" | "max_nodes" | "depth";
  entityRef?: EntityRef;
  shown: number;
  hasMore: boolean;
}

export interface Trace {
  queryId: string;
  rounds: number;
  statements: number;
  /** Statements issued per template label (seeds, edge windows, induced edges, anchors, evidence, standard reads). */
  statementsByLabel: Record<string, number>;
  rowsScanned: number;
  rowsReturned: number;
  sourceBytesRead: number;
  elapsedMs: number;
  indexLagSeqs: number;
  deltaRows: number;
}

export interface QueryResult<T> {
  revision: RevisionRef & { createdAt: string; historyComplete: boolean; resolvedFrom: "head" | "explicit" };
  data: T;
  completeness: "complete" | "partial";
  partialReasons: PartialReason[];
  truncation: Truncation[];
  missing: EntityRef[];
  coverage?: { matchedTerms: string[]; unmatchedTerms: string[]; skippedTerms: string[]; omittedQueryTerms: number };
  page?: { nextCursor: string | null };
  trace: Trace;
}

export interface Filters {
  nodeTypes?: NodeType[];
  statuses?: NodeStatus[];
  domains?: string[];
  perspectives?: PerspectiveBucket[];
}

export interface TrustInfo {
  untrusted: boolean;
  reasons: TrustReason[];
}
export type TrustReason =
  | "external_claim"
  | "ai_claim"
  | "ai_generated"
  | "mixed_or_unknown_claim"
  | "external_document"
  | "mixed_or_unknown_document"
  | "edge_not_human";

export interface EvidenceItem {
  ref: EvidenceRef;
  lineStart: number;
  lineEnd: number;
  quote: string;
  quoteTruncated?: boolean;
  /** Set when the excerpt is shorter than the stored span: the last line whose text is in `quote` (#21 §8 audit). */
  deliveredLineEnd?: number;
  quoteVerified: boolean;
  extractedClaim: ClaimAttribution | null;
  nodeClaim: ClaimAttribution;
  documentOrigin: SourceOrigin;
  source: { id: string; name: string; kind: SourceKind; contentHash: string | null };
  trust: TrustInfo;
}

export type RetrievalReason =
  | { kind: "focus" }
  | { kind: "lexical"; fields: ("title" | "body" | "domain" | "stop_note" | "quote")[]; terms: string[] }
  | { kind: "neighbor"; fromId: string; viaEdgeId: string; edgeType: EdgeType; direction: "out" | "in"; hop: number }
  | { kind: "counterpart"; fromId: string; viaEdgeId: string; edgeType: "contradicts" | "supports" };

export interface RetrievedNode {
  id: string;
  type: NodeType;
  title: string;
  body: string;
  bodyTruncated?: { shownChars: number; totalChars: number };
  status: NodeStatus;
  stopNote: string | null;
  confidence: number | null;
  domain: string;
  claim: ClaimAttribution;
  generation: { authorship: Authorship; generationType: GenerationType; approvedByHuman: boolean };
  frontier: Omit<FrontierState, "lastExploredAt"> | null;
  evidence: EvidenceItem[];
  trust: TrustInfo;
  reasons: RetrievalReason[];
  score: number;
}

export interface RetrievedEdge {
  id: string;
  sourceId: string;
  targetId: string;
  type: EdgeType;
  generation: { authorship: Authorship; generationType: GenerationType; approvedByHuman: boolean };
  trust: TrustInfo;
}

export interface Limits {
  maxRevisionDelta: number;
  maxStatements: number;
  maxRounds: number;
  maxRowsExamined: number;
  maxSourceBytes: number;
  deadlineMs: number;
  /** Statements per round. */
  roundStatements: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxRevisionDelta: 2_000,
  maxStatements: 400,
  maxRounds: 12,
  maxRowsExamined: 50_000,
  maxSourceBytes: 2 * 1024 * 1024,
  deadlineMs: 2_000,
  roundStatements: 200,
};
export const HARD_DEADLINE_MS = 10_000;

/** Test hook: runs between rounds, e.g. to commit a write between a request's rounds (barrier driver). */
export type RoundHook = (info: { round: number }) => Promise<void> | void;

export interface ServiceOptions {
  limits?: Partial<Limits>;
  now?: () => number;
  /** Test only. */
  betweenRounds?: RoundHook;
  newQueryId?: () => string;
}
