import { summarizeEntries } from "./canonicalDiff";
import { ValidationError } from "./repository";
import type { BlockedOp, DiffEntry, DiffSummary, Graph, ProposalDiff, ProposalStatus, ProposalView } from "./types";

export interface ChangeSet {
  entries: DiffEntry[];
  totalSummary: DiffSummary;
}

export type ComparisonLayer = "all" | "accepted" | "pending";

export interface ComparisonView {
  comparison: {
    kind: "input" | "since-last-seen" | "revisions";
    label: string;
    recordedBaseSeq?: number;
    beforeSeq: number;
    contextSeq: number;
    afterKind: "accepted" | "draft";
    reviewBaseSeq?: number;
    resultRevisionSeqs?: number[];
    otherRevisionSeqs?: number[];
    historyComplete: boolean;
    /** Accepted head when the view was assembled; lets the UI say "head moved". */
    headSeq: number;
    inputStatus?: ProposalStatus;
  };
  before: Graph;
  after: Graph;
  layers: {
    accepted: ChangeSet;
    pending?: ChangeSet;
    original?: ChangeSet;
    segment?: ChangeSet;
  };
  blockedReviewOps: BlockedOp[];
  coordinateTime: "live" | { seq: number };
  /** Inputs only: the operations to decide on, read at the same point as everything above. */
  inputReview?: { seq: number; proposal: ProposalView };
}

export interface ComparisonQuery {
  compare: string;
  layer?: ComparisonLayer;
  part?: "original";
  segment?: number;
  /** Pinned bounds of an already-resolved last_seen comparison. */
  from?: number;
  to?: number;
}

export type CompareSpec =
  | { kind: "input"; proposalId: string }
  | { kind: "last_seen" }
  | { kind: "revisions"; from: number; to: number };

export function parseCompare(raw: string): CompareSpec {
  if (raw === "last_seen") return { kind: "last_seen" };
  if (raw.startsWith("input:") && raw.length > "input:".length) return { kind: "input", proposalId: raw.slice("input:".length) };
  const rev = /^rev:(\d+)\.\.(\d+)$/.exec(raw);
  if (!rev) throw new ValidationError(`unknown compare spec: ${raw}`);
  return { kind: "revisions", from: Number(rev[1]), to: Number(rev[2]) };
}

function changeSet(entries: DiffEntry[] | undefined, totalSummary?: DiffSummary): ChangeSet {
  const list = entries ?? [];
  return { entries: list, totalSummary: totalSummary ?? summarizeEntries(list) };
}

/** Revisions inside the canvas interval that this input did not make. */
function foreignSeqs(fromSeq: number, toSeq: number, own: readonly number[]): number[] {
  const mine = new Set(own);
  const out: number[] = [];
  for (let seq = fromSeq + 1; seq <= toSeq; seq++) if (!mine.has(seq)) out.push(seq);
  return out;
}

export function assembleInputComparison(input: {
  diff: Extract<ProposalDiff, { available: true }>;
  graphs: ReadonlyMap<number, Graph>;
  /** #6 effective pending projection on the current head. */
  pendingAfter?: Graph;
  /** #6 original patch projection on the recorded input base. */
  originalAfter?: Graph;
  layer?: ComparisonLayer;
  part?: "original";
  segment?: number;
}): ComparisonView {
  const { diff } = input;
  const graphAt = (seq: number): Graph => {
    const graph = input.graphs.get(seq);
    if (!graph) throw new Error(`missing graph at revision ${seq}`);
    return graph;
  };
  const base = diff.inputBaseSeq;
  const head = diff.headSeq;
  const results = diff.resultRevisionSeqs;
  const resultSeq = results.at(-1) ?? base;
  const shared = {
    kind: "input" as const,
    recordedBaseSeq: base,
    reviewBaseSeq: diff.reviewBaseSeq,
    resultRevisionSeqs: results,
    historyComplete: diff.historyComplete,
    headSeq: head,
    inputStatus: diff.status,
  };

  if (input.part === "original") {
    if (!input.originalAfter) throw new Error("missing original projection");
    return {
      comparison: { ...shared, label: `Originally proposed on rev ${base}`, beforeSeq: base, contextSeq: base, afterKind: "draft" },
      before: graphAt(base),
      after: input.originalAfter,
      layers: { accepted: changeSet([]), original: changeSet(diff.proposed?.entries, diff.proposed?.totalSummary) },
      blockedReviewOps: [],
      coordinateTime: { seq: base },
    };
  }

  if (input.segment !== undefined) {
    const segment = diff.committed?.segments.find((item) => item.seq === input.segment);
    if (!segment) throw new ValidationError(`revision ${input.segment} was not committed from this input`);
    const entries = changeSet(segment.entries);
    return {
      comparison: {
        ...shared,
        label: `Input commit rev ${segment.seq} (rev ${segment.seq - 1} → ${segment.seq})`,
        beforeSeq: segment.seq - 1,
        contextSeq: segment.seq,
        afterKind: "accepted",
      },
      before: graphAt(segment.seq - 1),
      after: graphAt(segment.seq),
      layers: { accepted: entries, segment: entries },
      blockedReviewOps: [],
      coordinateTime: { seq: segment.seq },
    };
  }

  const layer = input.layer ?? "all";
  const unresolved = diff.status === "open";
  const accepted = changeSet(diff.committed?.entries, diff.committed?.totalSummary);
  const pending = changeSet(diff.pending?.entries, diff.pending?.totalSummary);
  const blocked = unresolved ? (diff.pending?.blocked ?? []) : [];
  const draft = layer !== "accepted" && unresolved;
  const beforeSeq = layer === "pending" ? head : base;
  const contextSeq = draft || layer === "pending" ? head : resultSeq;

  const acceptedLabel = results.length ? `Accepted at rev ${resultSeq}` : `Nothing accepted (rev ${base})`;
  const label =
    layer === "pending"
      ? `Pending review on rev ${head} · review base rev ${diff.reviewBaseSeq} · recorded input base rev ${base}`
      : draft
        ? `Recorded base rev ${base} → Draft on rev ${head} · proposed (draft)`
        : `Recorded base rev ${base} → ${acceptedLabel}`;

  return {
    comparison: {
      ...shared,
      label,
      beforeSeq,
      contextSeq,
      afterKind: draft ? "draft" : "accepted",
      otherRevisionSeqs: layer === "pending" ? [] : foreignSeqs(base, contextSeq, results),
    },
    before: graphAt(beforeSeq),
    after: draft ? (input.pendingAfter ?? graphAt(head)) : graphAt(contextSeq),
    layers: {
      accepted: layer === "pending" ? changeSet([]) : accepted,
      ...(layer === "accepted" ? {} : { pending: unresolved ? pending : changeSet([]) }),
    },
    blockedReviewOps: layer === "accepted" ? [] : blocked,
    coordinateTime: draft || contextSeq === head ? "live" : { seq: contextSeq },
  };
}

export function assembleRevisionComparison(input: {
  kind: "since-last-seen" | "revisions";
  fromSeq: number;
  toSeq: number;
  before: Graph;
  after: Graph;
  entries: DiffEntry[];
  totalSummary: DiffSummary;
  historyComplete: boolean;
  label: string;
  headSeq: number;
}): ComparisonView {
  // An explicit revision range has fixed coordinates even when its target is head.
  const live = input.kind === "since-last-seen" && input.toSeq === input.headSeq;
  return {
    comparison: {
      kind: input.kind,
      label: input.label,
      beforeSeq: input.fromSeq,
      contextSeq: input.toSeq,
      afterKind: "accepted",
      historyComplete: input.historyComplete,
      headSeq: input.headSeq,
    },
    before: input.before,
    after: input.after,
    layers: { accepted: { entries: input.entries, totalSummary: input.totalSummary } },
    blockedReviewOps: [],
    coordinateTime: live ? "live" : { seq: input.toSeq },
  };
}
