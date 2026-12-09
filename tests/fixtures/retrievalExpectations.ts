import type { RetrievalFixture } from "./retrievalFixture";

export interface ExpectationCase {
  id: string;
  lang: "en" | "zh";
  purpose: "patch_matching" | "qa";
  query: string;
  revision: "head";
  k: number;
  expectedIds: string[];
  /** Scope and deletion exclusions (drafts, other workspaces): must not be returned by any route, neighbour or lexical. */
  forbiddenIds: string[];
  /** Other topics' targets: must not match this query's text. They may legitimately arrive as graph neighbours. */
  forbiddenLexicalIds: string[];
  expectedEvidence: Array<{ nodeId: string; source: string; lineStart: number; lineEnd: number; quote: string }>;
}

export interface Expectations {
  version: 1;
  seed: 20;
  /** Named fixture IDs (for example `zh-distant-target`, `merge-from`, `deleted-solo`, `ext-injection`). */
  ids: Record<string, string>;
  /** Revision seqs recorded while building (`r_before_merge`, `r_before_delete`, …). */
  seqs: Record<string, number>;
  cases: ExpectationCase[];
}

/** Cases follow from the planted structure (not from running retrieval): every topic has one hidden target at depth 11. */
export function buildExpectations(fx: RetrievalFixture): Expectations {
  const forbiddenCommon = ["draft-only-node", "ws-b-node", "ws-b-zh"];
  const cases: ExpectationCase[] = [];
  for (const t of fx.topics) {
    const others = fx.topics.filter((o) => o.index !== t.index).map((o) => o.targetId);
    const ev = fx.evidence.filter((e) => e.nodeId === t.targetId);
    cases.push({
      id: `patch-${String(t.index).padStart(2, "0")}-${t.lang}`,
      lang: t.lang,
      purpose: "patch_matching",
      query: t.lang === "en" ? `Meeting notes. We keep coming back to ${t.phrase}; compare it with the pipeline budget item.` : `会议记录。我们反复讨论${t.phrase}，并与流程预算对照。`,
      revision: "head",
      k: 10,
      expectedIds: [t.targetId],
      forbiddenIds: forbiddenCommon,
      forbiddenLexicalIds: others,
      // Default patch_matching: search, expansion and evidence compete for the same budget; the seed's verified evidence wins.
      expectedEvidence: ev,
    });
    cases.push({
      id: `qa-${String(t.index).padStart(2, "0")}-${t.lang}`,
      lang: t.lang,
      purpose: "qa",
      query: t.lang === "en" ? `What does ${t.phrase} do?` : `请问${t.phrase}？`,
      revision: "head",
      k: 10,
      expectedIds: [t.targetId],
      forbiddenIds: forbiddenCommon,
      forbiddenLexicalIds: others,
      expectedEvidence: ev,
    });
  }
  return { version: 1, seed: 20, ids: fx.ids, seqs: fx.seqs, cases };
}
