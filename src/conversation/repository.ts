import type { NewPatchOpInput, PatchProposalResult } from "../domain/repository";
import type {
  ExtractorInfo,
  ExplorationEdge,
  ExplorationNode,
  Graph,
  GraphRevision,
  MergeCandidate,
  NodeSourceAnchor,
  PatchOperation,
  SourceKind,
  SourceOrigin,
} from "../domain/types";
import type {
  AdmissionInput,
  AdmissionPlan,
  AdmissionResult,
  ContextManifest,
  ConversationThreadView,
  ConversationTurn,
  OutcomeMessage,
  RefinementSnapshot,
  TurnError,
} from "./types";

/** One stored source occurrence of a turn, with its full bytes. */
export interface TurnSource {
  id: string;
  name: string;
  kind: SourceKind;
  origin: SourceOrigin;
  content: string;
  messageKind: "text" | "attachment";
}

/** Accepted state at one revision: what a turn's proposal is normalized and validated against. */
export interface AcceptedBase {
  head: GraphRevision;
  graph: Graph;
  anchors: NodeSourceAnchor[];
  /** Hash of each source's content, for anchor comparison. */
  sourceHashes: Map<string, string>;
  /** Accepted nodes that still exist at the current head; a draft edge cannot point at one that has since gone. */
  liveNodeIds: Set<string>;
}

export interface RefinementTarget {
  snapshot: Omit<RefinementSnapshot, "sourceMap">;
  domain: string;
  turnId: string;
  /** P1's readable inputs, in the order they are carried forward (§4.0). */
  carried: TurnSource[];
  /** P1's reviewable operations with their draft content, for draft-id carry and the v1→v2 comparison. */
  operations: PatchOperation[];
  drafts: { nodes: Map<string, ExplorationNode>; edges: Map<string, ExplorationEdge> };
}

export interface ConvertibleTurn {
  turn: ConversationTurn;
  inputs: AdmissionInput[];
}

/** The proposal a turn produced, before it has an id or statements. */
export interface TurnProposalBuild {
  baseSeq: number;
  /** Every readable occurrence of the turn; the first is the proposal's primary source. */
  sources: Array<{ id: string; name: string; origin: SourceOrigin; kind: SourceKind }>;
  domain: string;
  extractor: ExtractorInfo;
  operations: NewPatchOpInput[];
  mergeCandidates: MergeCandidate[];
  supersede?: {
    snapshot: RefinementSnapshot;
    retainedNodeIds: ReadonlySet<string>;
    retainedEdgeIds: ReadonlySet<string>;
  };
}

export interface CompleteTurnInput {
  turnId: string;
  attempt: number;
  build: TurnProposalBuild;
  /** Built from the stored proposal's own preview (C4); `null` when nothing survived and no proposal was written. */
  message: (prepared: PatchProposalResult | null) => OutcomeMessage;
  producer: Partial<ExtractorInfo>;
  manifest: ContextManifest;
}

export interface CompleteAnswerInput {
  turnId: string;
  attempt: number;
  baseSeq: number;
  message: OutcomeMessage;
  producer: Partial<ExtractorInfo>;
  manifest: ContextManifest;
}

export interface TurnOutcome {
  turn: ConversationTurn;
  /** False when another writer (cancel, timeout, a concurrent completion) had already claimed the outcome. */
  applied: boolean;
}

export interface ConversationRepository {
  /** Side-effect free: before the first turn this is a virtual empty thread and writes nothing. */
  getThread(opts?: { beforeSeq?: number; limit?: number }): Promise<ConversationThreadView>;
  getTurn(id: string): Promise<ConversationTurn>;
  findTurnByClientId(clientTurnId: string): Promise<ConversationTurn | null>;

  /** Reads P1 as the user saw it; throws 404 / NOT_REFINABLE. */
  readRefinementTarget(proposalId: string): Promise<RefinementTarget>;
  readConvertibleTurn(turnId: string): Promise<ConvertibleTurn>;
  /** The review state a refinement turn pinned at admission (with its source map), or null for any other turn. */
  readTurnSnapshot(turnId: string): Promise<RefinementSnapshot | null>;
  listTurnSources(turnId: string): Promise<TurnSource[]>;
  readAcceptedBase(seq?: number): Promise<AcceptedBase>;

  admitTurn(plan: AdmissionPlan): Promise<AdmissionResult>;
  retryTurn(turnId: string, attempt: number): Promise<{ turn: ConversationTurn; replayed: boolean }>;
  cancelTurn(turnId: string): Promise<ConversationTurn>;
  /** Records what the producer was shown, before it runs. Not an outcome. */
  recordTurnProgress(turnId: string, attempt: number, progress: { baseRevisionSeq: number; manifest: ContextManifest; producer: Partial<ExtractorInfo> }): Promise<void>;

  completeTurnWithProposal(input: CompleteTurnInput): Promise<TurnOutcome>;
  completeTurnWithAnswer(input: CompleteAnswerInput): Promise<TurnOutcome>;
  failTurn(input: { turnId: string; attempt: number; error: TurnError; notes?: unknown[] }): Promise<TurnOutcome>;
}
