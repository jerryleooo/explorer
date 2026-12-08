import type { BlockedOp, DiffEntry, DiffSummary, Graph, ProposalDiff } from "./types";

export interface ChangeSet {
  entries: DiffEntry[];
  totalSummary: DiffSummary;
}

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
}

export type ComparisonQuery = {
  compare: { kind: "input"; proposalId: string } | { kind: "last_seen" } | { kind: "revisions"; from: number; to: number };
  layer?: "all" | "accepted" | "pending";
  part?: "original";
  segment?: number;
};

export function parseCompare(raw: string): ComparisonQuery["compare"] {
  if (raw === "last_seen") return { kind: "last_seen" };
  if (raw.startsWith("input:")) return { kind: "input", proposalId: raw.slice("input:".length) };
  const rev = /^rev:(\d+)\.\.(\d+)$/.exec(raw);
  if (!rev) throw new Error(`unknown compare spec: ${raw}`);
  return { kind: "revisions", from: Number(rev[1]), to: Number(rev[2]) };
}

function setOf(entries: DiffEntry[] | undefined, summary: DiffSummary | undefined, empty: DiffSummary): ChangeSet {
  return { entries: entries ?? [], totalSummary: summary ?? empty };
}

export function assembleInputComparison(input: {
  diff: Extract<ProposalDiff, { available: true }>;
  graphs: ReadonlyMap<number, Graph>;
  pendingAfter?: Graph;
  layer?: "all" | "accepted" | "pending";
  part?: "original";
  segment?: number;
  emptySummary: DiffSummary;
}): ComparisonView {
  const { diff } = input;
  const before = input.graphs.get(diff.inputBaseSeq);
  if (!before) throw new Error(`missing graph at input base ${diff.inputBaseSeq}`);
  const resultSeq = diff.resultRevisionSeqs.at(-1);
  const acceptedAfter = input.graphs.get(resultSeq ?? diff.inputBaseSeq) ?? before;
  const pending = diff.pending;
  const hasPending = (pending?.entries.length ?? 0) > 0 || (pending?.blocked?.length ?? 0) > 0;
  const layer = input.layer ?? "all";

  if (input.part === "original") {
    return {
      comparison: {
        kind: "input",
        label: `Originally proposed on rev ${diff.inputBaseSeq}`,
        recordedBaseSeq: diff.inputBaseSeq,
        beforeSeq: diff.inputBaseSeq,
        contextSeq: diff.inputBaseSeq,
        afterKind: "draft",
        reviewBaseSeq: diff.reviewBaseSeq,
        resultRevisionSeqs: diff.resultRevisionSeqs,
        historyComplete: diff.historyComplete,
      },
      before,
      after: before,
      layers: {
        accepted: setOf([], input.emptySummary, input.emptySummary),
        original: setOf(diff.proposed?.entries, diff.proposed?.totalSummary, input.emptySummary),
      },
      blockedReviewOps: [],
      coordinateTime: { seq: diff.inputBaseSeq },
    };
  }

  if (input.segment !== undefined) {
    const segment = diff.committed?.segments.find((item) => item.seq === input.segment);
    const graphBefore = input.graphs.get(input.segment - 1) ?? before;
    const graphAfter = input.graphs.get(input.segment) ?? acceptedAfter;
    return {
      comparison: {
        kind: "input",
        label: `Commit rev ${input.segment}`,
        recordedBaseSeq: diff.inputBaseSeq,
        beforeSeq: input.segment - 1,
        contextSeq: input.segment,
        afterKind: "accepted",
        resultRevisionSeqs: diff.resultRevisionSeqs,
        historyComplete: diff.historyComplete,
      },
      before: graphBefore,
      after: graphAfter,
      layers: {
        accepted: setOf(segment?.entries, undefined, input.emptySummary),
        segment: setOf(segment?.entries, undefined, input.emptySummary),
      },
      blockedReviewOps: [],
      coordinateTime: { seq: input.segment },
    };
  }

  const accepted = setOf(diff.committed?.entries, diff.committed?.totalSummary, input.emptySummary);
  const pendingSet = setOf(diff.pending?.entries, diff.pending?.totalSummary, input.emptySummary);
  const useDraft = layer !== "accepted" && hasPending;
  return {
    comparison: {
      kind: "input",
      label: useDraft ? `Draft on rev ${diff.headSeq}` : `Accepted at rev ${resultSeq ?? diff.inputBaseSeq}`,
      recordedBaseSeq: diff.inputBaseSeq,
      beforeSeq: layer === "pending" ? diff.headSeq : diff.inputBaseSeq,
      contextSeq: useDraft ? diff.headSeq : (resultSeq ?? diff.inputBaseSeq),
      afterKind: useDraft ? "draft" : "accepted",
      reviewBaseSeq: diff.reviewBaseSeq,
      resultRevisionSeqs: diff.resultRevisionSeqs,
      otherRevisionSeqs: diff.committed?.interleavedRevisionSeqs,
      historyComplete: diff.historyComplete,
    },
    before: layer === "pending" ? (input.graphs.get(diff.headSeq) ?? before) : before,
    after: useDraft ? (input.pendingAfter ?? acceptedAfter) : acceptedAfter,
    layers: {
      accepted: layer === "pending" ? setOf([], input.emptySummary, input.emptySummary) : accepted,
      ...(layer === "accepted" ? {} : { pending: pendingSet }),
    },
    blockedReviewOps: diff.pending?.blocked ?? [],
    coordinateTime: useDraft || (resultSeq ?? diff.inputBaseSeq) === diff.headSeq ? "live" : { seq: resultSeq ?? diff.inputBaseSeq },
  };
}

export function assembleRevisionComparison(input: {
  kind?: "since-last-seen" | "revisions";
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
  return {
    comparison: {
      kind: input.kind ?? "revisions",
      label: input.label,
      beforeSeq: input.fromSeq,
      contextSeq: input.toSeq,
      afterKind: "accepted",
      historyComplete: input.historyComplete,
    },
    before: input.before,
    after: input.after,
    layers: { accepted: { entries: input.entries, totalSummary: input.totalSummary } },
    blockedReviewOps: [],
    coordinateTime: input.toSeq === input.headSeq ? "live" : { seq: input.toSeq },
  };
}
