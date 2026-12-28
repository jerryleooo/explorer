import type { ClaimAttribution, NodeStatus } from "../domain/types";

/** The shapes an answer is stored and served in. Types only, so the web app can import them without the validator. */

export type CitedPlace = "title" | "body" | "evidence";

export interface VerifiedQuote {
  nodeId: string;
  nodeTitle: string;
  where: CitedPlace;
  anchorId: string | null;
  /** The stored passage, verbatim. */
  text: string;
  lines: { start: number; end: number } | null;
  source: { id: string; name: string } | null;
  attribution: { origin: ClaimAttribution["origin"]; speaker: string | null };
  status: NodeStatus;
}

export type DraftOp = "add_node" | "update_node" | "attach_source";

export interface DraftQuote extends Omit<VerifiedQuote, "status" | "where" | "anchorId" | "lines" | "source"> {
  where: "title" | "body";
  proposalId: string;
  reviewSeq: number;
  opId: string;
  draftId: string;
  /** What the pending operation does: a new claim, a proposed change to an existing one, or new evidence for it. */
  op: DraftOp;
  /** The accepted claim an update or attachment is about. */
  targetNodeId: string | null;
  /** For proposed evidence: the lines of the source it would cite. */
  lines: { start: number; end: number } | null;
}

export type CitationVerdict = "kept" | "stripped" | "downgraded";

export interface ReportedCitation {
  segment: number;
  nodeId: string;
  where: string;
  verdict: CitationVerdict;
  /** Why a citation was not kept as retrieved. */
  reason?: "unknown_node" | "not_shown" | "not_in_evidence_set" | "passage_not_found" | "text_not_verbatim" | "not_relevant" | "draft_changed";
  relevance?: { ok: boolean; matched: string[] };
}

export type ServedSegment =
  | { kind: "retrieved"; quote: VerifiedQuote }
  | { kind: "related"; quote: VerifiedQuote; reason: string }
  | { kind: "draft"; quote: DraftQuote }
  | { kind: "inference"; text: string; quotes: VerifiedQuote[] }
  | { kind: "unknown"; text: string; origin: "coverage" | "model" | "none" };

export interface ConflictGroup {
  /** The cited claim the disagreement is about. */
  about: string;
  edgeId: string;
  quote: VerifiedQuote;
}

export interface AnswerReport {
  citations: ReportedCitation[];
  modelCoverage: string | null;
  coverage: "answered" | "partial" | "none";
  parts: Array<{ part: string; covered: boolean }>;
  stripped: Array<{ segment: number; reason: string }>;
  conflictsAdded: number;
  draftSnapshot: Array<{ proposalId: string; reviewSeq: number; opId: string; draftId: string; digest: string }>;
  /** Pending draft operations that matched but did not fit the snapshot budget. */
  draftOmitted?: number;
  /** Open proposals that were not read at all: past the scan cap, or legacy ones that have no stored operations yet. */
  draftUnread?: number;
}

export interface ValidatedAnswer {
  answerer: "ai" | "retrieval";
  label: string | null;
  coverage: "answered" | "partial" | "none";
  segments: ServedSegment[];
  conflicts: ConflictGroup[];
  report: AnswerReport;
}

