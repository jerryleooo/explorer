import type { GraphDiff, ExtractorInfo, SourceKind, SourceOrigin, DiffSummary, ProposalStatus } from "../domain/types";

export const TURN_INTENTS = ["organize", "ask"] as const;
export type TurnIntent = (typeof TURN_INTENTS)[number];

export const TURN_MODES = ["ai", "structural"] as const;
export type TurnMode = (typeof TURN_MODES)[number];

export type TurnStatus = "processing" | "completed" | "no_change" | "answered" | "failed" | "cancelled";

export const MESSAGE_KINDS = ["text", "attachment", "unsupported", "summary", "answer", "no_change", "error", "commit", "notice"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];
export type MessageRole = "user" | "assistant" | "system";

/** Hard bounds enforced at admission (§4.0). The whole turn is rejected if any is exceeded. */
export const MAX_SOURCE_CHARS = 400_000;
export const MAX_TURN_CHARS = 1_000_000;
export const MAX_ATTACHMENTS = 12;
/** An admitted AI turn above this is persisted and then fails before any AI call (§4.4). */
export const MAX_AI_INPUT_CHARS = 120_000;
/** Producer timeout; the margin keeps a slow-but-alive attempt from being claimed too early (§4.0). */
export const PRODUCER_TIMEOUT_MS = 180_000;
export const LOCK_TIMEOUT_MARGIN_MS = 30_000;
export const SUPPORTED_ATTACHMENT = /\.(md|markdown|txt|text)$/i;

export const DEFAULT_THREAD_ID = "thread:default";

export interface TurnFocus {
  nodeIds?: string[];
  domain?: string;
}

export interface TurnError {
  code: string;
  message: string;
  retryable: boolean;
  chargedPossibly: boolean;
  details?: Record<string, unknown>;
}

/** What the producer was allowed to see. Stored on the turn so tests can verify the context exactly (§4.2). */
export interface ContextManifest {
  /** `not_used` for structural turns. */
  retrieval: string;
  nodeIds?: string[];
  edgeIds?: string[];
  /** Evidence anchors and sources whose lines were in the pack, by id (what the producer was actually shown). */
  anchorIds?: string[];
  sourceIds?: string[];
  /** The bounds the request carried. */
  maxNodes?: number;
  maxChars?: number;
  truncated?: boolean;
  omittedCount?: number;
  revisionServed?: number;
  traceId?: string;
  /** Ask turns with `includeDrafts`: the draft snapshot the answer was validated against (§5.2). */
  draftEvidence?: Array<{ proposalId: string; reviewSeq: number; opId: string; draftId: string; digest: string }>;
  /** Pending draft operations that matched the question but did not fit the snapshot budget. */
  draftOmitted?: number;
  /** Open proposals that were not read at all: past the scan cap, or legacy ones that have no stored operations yet. */
  draftUnread?: number;
}

export interface SourceMeta {
  id: string;
  name: string;
  kind: SourceKind;
  origin: SourceOrigin;
  length: number;
  /** First characters only; the full text is `GET /api/sources/:id`. */
  preview: string;
}

export interface ConversationMessage {
  id: string;
  turnId: string;
  ord: number;
  role: MessageRole;
  kind: MessageKind;
  sourceId: string | null;
  proposalId: string | null;
  revisionId: string | null;
  body: string;
  payload: Record<string, unknown>;
  createdAt: string;
  source?: SourceMeta;
}

export interface OpCounts {
  pending: number;
  conflict: number;
  accepted: number;
  rejected: number;
}

export interface TurnProposalRef {
  id: string;
  status: ProposalStatus;
  inputBaseRevisionSeq: number | null;
  reviewBaseRevisionSeq: number | null;
  /** Accepted head now. */
  head: number;
  /** #6's flag: the map moved past this draft's review base. */
  stale: boolean;
  /** The proposal's last review-log position; send it as `expectedReviewSeq` when acting on what the user saw. */
  reviewSeq: number;
  opCounts: OpCounts;
  resultRevisionSeqs: number[];
  supersedes: string | null;
  supersededBy: string | null;
  /** Other pending drafts proposing an equivalent claim (§7.1). Advisory only. */
  alsoPendingIn: Array<{ proposalId: string; turnId: string; turnSeq: number }>;
}

export interface ConversationTurn {
  id: string;
  threadId: string;
  /** Set for a turn that processes an agent capture (#42); null for composer turns. */
  captureId: string | null;
  seq: number;
  clientTurnId: string;
  intent: TurnIntent;
  mode: TurnMode;
  status: TurnStatus;
  attempt: number;
  focus: TurnFocus;
  includeDrafts: boolean;
  refinesProposalId: string | null;
  copiedFromTurnId: string | null;
  /** Old source → admitted copy, for a refinement (§4.0). */
  sourceMap: Record<string, string> | null;
  baseRevisionSeq: number | null;
  contextManifest: ContextManifest;
  producer: Partial<ExtractorInfo>;
  error: TurnError | null;
  /** A processing attempt past its timeout. Reads report it; only a later write claims it (§4.0). */
  expired: boolean;
  createdAt: string;
  completedAt: string | null;
  proposal: TurnProposalRef | null;
  /** True for an admitted AI organize turn that failed or was cancelled and may be sent again as a structural turn. */
  convertible: boolean;
  messages: ConversationMessage[];
}

export interface PendingDraft {
  proposalId: string;
  turnId: string;
  turnSeq: number;
  createdAt: string;
  inputBaseRevisionSeq: number | null;
  reviewBaseRevisionSeq: number | null;
  head: number;
  stale: boolean;
  reviewSeq: number;
  opCounts: OpCounts;
  supersedes: string | null;
  sourceName: string;
}

export interface ConversationThreadView {
  id: string;
  /** False until the first turn is admitted: a read never writes (§2). */
  persisted: boolean;
  head: number;
  turns: ConversationTurn[];
  hasMore: boolean;
  pendingDrafts: PendingDraft[];
}

/** One input of an admitted turn, in submission order. */
export type AdmissionInput =
  | {
      type: "source";
      messageKind: "text" | "attachment";
      name: string;
      kind: SourceKind;
      origin: SourceOrigin;
      content: string;
      /** The earlier occurrence this is a verbatim copy of (refinement carry-forward, structural conversion). */
      copyOf?: string;
    }
  | { type: "notice"; messageKind: "unsupported" | "notice"; body: string; payload: Record<string, unknown> }
  /** An ask turn's question: a user message with no source row (§5.1). */
  | { type: "question"; body: string };

/** P1 as the user saw it when refining; pinned to admission and again to completion (§7.2). */
export interface RefinementSnapshot {
  proposalId: string;
  reviewSeq: number;
  status: ProposalStatus;
  /** Reviewable (pending / conflict) ops only, in op order. */
  ops: Array<{ id: string; status: "pending" | "conflict" }>;
  /** Old source id → the fresh occurrence made for this turn. */
  sourceMap: Record<string, string>;
}

export interface AdmissionPlan {
  clientTurnId: string;
  requestHash: string;
  intent: TurnIntent;
  mode: TurnMode;
  focus: TurnFocus;
  includeDrafts: boolean;
  inputs: AdmissionInput[];
  refinement?: { snapshot: Omit<RefinementSnapshot, "sourceMap"> };
  conversion?: { fromTurnId: string };
  /** A capture turn (#42): its own rows go into the same admission batch, so the turn and the capture exist together or not at all. */
  capture?: { captureId: string; statements: (ids: { turnId: string; sourceId: string | null; ts: string }) => Array<{ sql: string; params?: Array<string | number | null> }> };
}

export interface AdmissionResult {
  turn: ConversationTurn;
  replayed: boolean;
  /** Source rows made for this turn, in input order (readable occurrences only). */
  sources: Array<{ id: string; name: string; kind: SourceKind; origin: SourceOrigin; content: string; copyOf?: string }>;
}

export interface OutcomeMessage {
  kind: MessageKind;
  body: string;
  payload: Record<string, unknown>;
}

export interface ValidationNote {
  code: string;
  message: string;
  /** The producer op this note is about, when there is one. */
  op?: number;
  nodeId?: string;
  detail?: Record<string, unknown>;
}

export interface TurnSummaryPayload {
  /** From the stored proposal's pending preview (C4), never from the producer. */
  summary: DiffSummary;
  opCount: number;
  preview?: Pick<GraphDiff, "label">;
  notes: ValidationNote[];
  rationales: Array<{ opId: string; text: string }>;
  refinement?: { supersedes: string; added: number; changed: number; dropped: number };
  capability: string;
  /** Said once, so the summary never implies semantic analysis that did not happen. */
  semanticAnalysis: boolean;
}
