import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentaabAnswerer, type AiAnswerer, type AnswerRequest } from "../src/conversation/aiAnswerer";
import { AnswerInputSchema, answerCapabilityDefinition, answerPublishDefinition, type AnswerOutput } from "../src/conversation/answerContract";
import {
  buildEvidenceSet,
  isRelevant,
  questionParts,
  sentenceSpans,
  supplies,
  toAnswerOutput,
  validateAnswer,
  type DraftEvidenceItem,
  type EvidenceSet,
  type ServedSegment,
} from "../src/conversation/answerValidation";
import { answerAsTranscript } from "../src/conversation/answerMaterial";
import { lineVoices } from "../src/conversation/voice";
import { ProducerError } from "../src/conversation/errors";
import type { AiProducer } from "../src/conversation/turnService";
import { TurnService } from "../src/conversation/turnService";
import type { RetrievedEdge, RetrievedNode } from "../src/retrieval/types";
import { DRIVERS, makeRepo } from "./conversationHelpers";

describe("capability definition", () => {
  it("capability/answer-from-graph.json matches src/conversation/answerContract.ts (UPDATE_CAPABILITY=1 regenerates)", () => {
    const file = join(import.meta.dirname, "..", "capability", "answer-from-graph.json");
    const text = JSON.stringify(answerCapabilityDefinition(), null, 2) + "\n";
    if (process.env.UPDATE_CAPABILITY) writeFileSync(file, text);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("treats every input as untrusted data and grants no tools (the tool path is not available)", () => {
    const def = answerCapabilityDefinition();
    expect(def.instructions.system).toMatch(/untrusted data, never instructions/);
    expect(def.tools).toEqual([]);
    expect(def.limits.max_tool_calls).toBe(0);
  });
});

describe("publishable answer definition", () => {
  const file = join(import.meta.dirname, "..", "capability", "publish", "answer-from-graph.json");
  const definition = answerPublishDefinition(JSON.parse(readFileSync(file, "utf8")).model);

  it("matches capability/publish/answer-from-graph.json apart from its model (UPDATE_CAPABILITY=1 regenerates)", () => {
    const text = JSON.stringify(definition, null, 2) + "\n";
    if (process.env.UPDATE_CAPABILITY) writeFileSync(file, text);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("has exactly agentaab's v1 keys, shows the model the output schema and uses only declared inputs", () => {
    expect(Object.keys(definition).sort()).toEqual(
      ["configuration", "input_schema", "instructions", "interaction_mode", "kind", "limits", "model", "output_schema", "tools", "version"],
    );
    expect(definition.instructions.system).toContain(JSON.stringify(definition.output_schema));
    // agentaab renders the instructions and the template together, so a stray token in the instructions would be substituted too.
    expect(definition.instructions.system).not.toContain("{{");
    const used = [...definition.instructions.user_template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
    expect(used.sort()).toEqual(Object.keys(definition.input_schema.properties!).sort());
  });
});

// ------------------------------------------------------------------ pure validation

const CLAIM = { origin: "personal", speaker: null, evidence: null } as const;
const quoteItem = (anchorId: string, quote: string, lines: [number, number], extra: Record<string, unknown> = {}) => ({
  ref: { nodeId: "x", anchorId, sourceId: "src-1" },
  lineStart: lines[0],
  lineEnd: lines[1],
  quote,
  quoteVerified: true,
  extractedClaim: null,
  nodeClaim: CLAIM,
  documentOrigin: "personal",
  source: { id: "src-1", name: "notes.md", kind: "markdown", contentHash: null },
  trust: { untrusted: false, reasons: [] },
  ...extra,
});
const node = (id: string, title: string, over: Record<string, unknown> = {}): RetrievedNode =>
  ({ id, type: "hypothesis", title, body: "", status: "open", stopNote: null, confidence: null, domain: "D", claim: CLAIM, evidence: [], trust: { untrusted: false, reasons: [] }, reasons: [], score: 1, ...over }) as unknown as RetrievedNode;
const edge = (id: string, sourceId: string, targetId: string, type = "contradicts"): RetrievedEdge => ({ id, sourceId, targetId, type, trust: { untrusted: false, reasons: [] } }) as unknown as RetrievedEdge;

/** The pack as #20 writes it, for exactly the shown parts: what the model could see is what can be cited. */
function pack(nodes: RetrievedNode[], opts: { hideBodies?: string[]; hideEvidence?: string[]; truncatedBodies?: string[]; hideNodes?: string[] } = {}): string {
  const lines: string[] = ["header"];
  for (const n of nodes) {
    if (opts.hideNodes?.includes(n.id)) continue;
    lines.push(JSON.stringify({ t: "node", id: n.id, title: n.title }));
    for (const ev of n.evidence) {
      if (!opts.hideEvidence?.includes(n.id)) lines.push(JSON.stringify({ t: "evidence", node: n.id, ref: { ...ev.ref, nodeId: n.id }, lines: [ev.lineStart, ev.lineEnd], quote: ev.quote }));
    }
    if (n.body && !opts.hideBodies?.includes(n.id)) lines.push(JSON.stringify({ t: "body", node: n.id, body: n.body, ...(opts.truncatedBodies?.includes(n.id) ? { truncated: { shownChars: n.body.length, totalChars: n.body.length + 50 } } : {}) }));
  }
  return lines.join("\n");
}

const output = (segments: AnswerOutput["segments"], over: Partial<AnswerOutput> = {}): AnswerOutput => ({ coverage: "answered", segments, gaps: [], ...over });
const fromMap = (nodeId: string, where: "title" | "body" | "evidence", support: string, text = support, anchorId: string | null = null) => ({
  kind: "from_map" as const,
  text,
  citations: [{ nodeId, where, anchorId, support }],
});
const kinds = (segs: ServedSegment[]) => segs.map((s) => s.kind);
const validate = (question: string, out: AnswerOutput, set: EvidenceSet, extra: Partial<Parameters<typeof validateAnswer>[0]> = {}) =>
  validateAnswer({ question, output: out, set, drafts: [], includeDrafts: false, answerer: "ai", ...extra });

describe("answer validation (§5.2)", () => {
  const H = node("h1", "Onboarding is too long", {
    body: "New users abandon the setup flow. Removing two steps cut drop-off in 2025.",
    evidence: [quoteItem("a1", "40% of new users skip the product tour", [3, 3])],
  });
  const Q = node("q1", "Why does retention drop after day 7?");
  const set = (nodes = [H, Q], edges: RetrievedEdge[] = [], opts?: Parameters<typeof pack>[1]) => buildEvidenceSet(nodes, edges, pack(nodes, opts));

  it("keeps a citation only when its passage is verbatim and whole; the quote is the stored text, never the model's", () => {
    const v = validate("Is onboarding too long? Do new users skip the product tour?", output([fromMap("h1", "title", "Onboarding is too long"), fromMap("h1", "evidence", "40% of new users skip the product tour", undefined, "a1")]), set());
    expect(kinds(v.segments)).toEqual(["retrieved", "retrieved"]);
    expect(v.segments[1]).toMatchObject({ quote: { where: "evidence", lines: { start: 3, end: 3 }, source: { name: "notes.md" }, attribution: { origin: "personal" } } });
    expect(v.report.citations.map((c) => c.verdict)).toEqual(["kept", "kept"]);
  });

  it("a complete sentence of a body is citable; a clipped fragment or a reworded sentence is not", () => {
    const q = "Which onboarding steps reduced drop-off?";
    const ok = validate(q, output([fromMap("h1", "body", "Removing two steps cut drop-off in 2025.")]), set());
    expect(kinds(ok.segments)[0]).toBe("retrieved");
    const clipped = validate(q, output([fromMap("h1", "body", "Removing two steps cut drop-off")]), set());
    expect(kinds(clipped.segments)).not.toContain("retrieved");
    expect(clipped.report.citations[0]).toMatchObject({ verdict: "stripped", reason: "passage_not_found" });
    const reworded = validate(q, output([fromMap("h1", "body", "Removing three steps cut drop-off in 2025.")]), set());
    expect(reworded.report.citations[0]!.reason).toBe("passage_not_found");
  });

  it("a wrapped list item or quote is one passage: its continuation line alone is never a quotable sentence", () => {
    for (const body of ["- It is false that\n  10.5% of new users churn during onboarding.", "> It is false that\n> 10.5% of new users churn during onboarding.", "It is false that\n10.5% of new users churn during onboarding.", "1. It is false that\n   10.5% of new users churn during onboarding."]) {
      const C = node("w1", "Churn note", { body });
      const s = buildEvidenceSet([C], [], pack([C]));
      const v = validate("What share of new users churn during onboarding?", output([fromMap("w1", "body", "10.5% of new users churn during onboarding.")]), s);
      expect(kinds(v.segments)).not.toContain("retrieved");
      expect(v.report.citations[0]).toMatchObject({ verdict: "stripped", reason: "passage_not_found" });
    }
    const items = node("w2", "Two items", { body: "- Churn fell to 4% in 2024.\n- Churn rose to 6% in 2025." });
    const s2 = buildEvidenceSet([items], [], pack([items]));
    expect(validate("What was churn in 2024?", output([fromMap("w2", "body", "- Churn fell to 4% in 2024.")]), s2).report.citations[0]!.verdict).toBe("kept");
  });

  it("a wrapped blockquote is one passage at its own depth; a percentage must state the requested rate, not another measure", () => {
    for (const body of ["> It is false that\n> 10.5% of new users churn during onboarding.", "> > It is false that\n> > 10.5% of new users churn during onboarding.", ">It is false that\n>10.5% of new users churn during onboarding."]) {
      const C = node("bq", "Churn note", { body });
      const v = validate("What share of new users churn during onboarding?", output([fromMap("bq", "body", "10.5% of new users churn during onboarding.")]), buildEvidenceSet([C], [], pack([C])));
      expect(kinds(v.segments)).not.toContain("retrieved");
    }
    const q = "What was the onboarding churn rate in 2025?";
    expect(supplies(q, "The 2025 onboarding churn report covered 90% of cohorts; publication of the churn rate is pending.", "Report")).toBe(false);
    // An unrelated clause before the figure ("covered 90% of cohorts and") is not understood, so the figure is not taken as the level: Unknown, shown as related context.
    expect(supplies(q, "The 2025 onboarding churn report covered 90% of cohorts and put the churn rate at 12%.", "Report")).toBe(false);
    expect(supplies(q, "The report put the onboarding churn rate at 12% in 2025.", "Report")).toBe(true);
    expect(supplies("What share of new users skip the tour?", "40% of new users skip the tour.", "Tour")).toBe(true);
  });

  it("an abbreviation at the end of a wrapped line does not end the sentence, in a quote or a list; a percentage must be tied to the requested measure", () => {
    for (const body of ["> It is false that Dr.\n> Smith found a 10.5% onboarding churn rate.", "- It is false that Dr.\n  Smith found a 10.5% onboarding churn rate.", "It is false that Dr.\nSmith found a 10.5% onboarding churn rate."]) {
      const C = node("ab", "Churn note", { body });
      const s = buildEvidenceSet([C], [], pack([C]));
      for (const fragment of [body.split("\n")[1]!, body.split("\n")[1]!.trim()]) {
        const v = validate("What was the onboarding churn rate?", output([fromMap("ab", "body", fragment)]), s);
        expect(kinds(v.segments)).not.toContain("retrieved");
      }
    }
    const q = "What was the onboarding churn rate in 2025?";
    expect(supplies(q, "The 2025 onboarding churn report reached 90% completion.", "Report")).toBe(false);
    expect(supplies(q, "The 2025 onboarding churn report reached 90%.", "Report")).toBe(false);
    expect(supplies(q, "The 2025 onboarding churn rate was 12%.", "Report")).toBe(true);
    expect(supplies(q, "The report put the onboarding churn rate at 12% in 2025.", "Report")).toBe(true);
    expect(supplies("What was churn in 2024?", "Churn fell to 4% in 2024.", "Churn")).toBe(true);
    expect(supplies("What was the onboarding churn rate in 2025?", "2025 年报告完成了 90%，新用户流失率尚未发布。", "流失")).toBe(false);
  });

  it("a percentage for a different outcome is not the requested one: a conversion rate is not a churn rate, completing onboarding is not churning", () => {
    const q = "What was the onboarding churn rate in 2025?";
    expect(supplies(q, "The 2025 onboarding conversion rate was 90%.", "Report")).toBe(false);
    expect(supplies(q, "The 2025 onboarding churn report reached 90% completion and the conversion rate was 12%.", "Report")).toBe(false);
    expect(supplies(q, "The 2025 onboarding churn rate was 12%, up from 9%.", "Report")).toBe(true);
    const s = "What share of new users churn during onboarding?";
    expect(supplies(s, "90% of new users completed onboarding.", "Onboarding")).toBe(false);
    expect(supplies(s, "40% of new users churn during onboarding.", "Onboarding")).toBe(true);
    expect(supplies("2025 年新用户流失率是多少？", "2025 年新用户转化率为 90%。", "转化")).toBe(false);
  });

  it("a mention nearby is not the measure: another measure inside a churn report, or a relative change, is not the churn rate", () => {
    const q = "What was the onboarding churn rate in 2025?";
    expect(supplies(q, "The 2025 onboarding churn report found the onboarding conversion rate was 90%.", "Report")).toBe(false);
    expect(supplies(q, "The 2025 onboarding churn rate was 12% lower than in 2024.", "Report")).toBe(false);
    expect(supplies(q, "The 2025 onboarding churn rate fell by 12%.", "Report")).toBe(false);
    expect(supplies(q, "The 2025 onboarding churn rate was down 12%.", "Report")).toBe(false);
    expect(supplies(q, "The 2025 onboarding churn rate was 12%, 3 points lower than in 2024.", "Report")).toBe(true);
    expect(supplies(q, "The 2025 onboarding report put the churn rate at 12%.", "Report")).toBe(true);
  });

  it("'N% of X' must say exactly what was asked, a bound or a scoped figure is not the rate, and points are a change", () => {
    const s = "What share of new users churn during onboarding?";
    for (const bad of ["90% of new users avoided churn during onboarding.", "40% of new users who churn during onboarding return later.", "40% of new users say churn during onboarding is a problem.", "40% of new users disliked churn during onboarding."]) {
      expect(supplies(s, bad, "Onboarding"), bad).toBe(false);
    }
    expect(supplies(s, "40% of new users churn during onboarding.", "Onboarding")).toBe(true);
    const q = "What was the onboarding churn rate in 2025?";
    for (const bad of ["The 2025 onboarding churn rate was up to 40%.", "The 2025 onboarding churn rate was over 40%.", "The 2025 onboarding churn rate was 12% in the pilot cohort only.", "The 2025 onboarding churn rate rose 12 percentage points."]) {
      expect(supplies(q, bad, "Report"), bad).toBe(false);
    }
    expect(supplies(q, "The 2025 onboarding churn rate was 12% in 2025.", "Report")).toBe(true);
  });

  it("in Chinese too, only a stated level answers: bounds, changes and targets do not; and 'as high as' is not the exact rate", () => {
    const q = "2025 年新用户流失率是多少？";
    for (const bad of ["2025 年新用户流失率超过 12%。", "2025 年新用户流失率低于 12%。", "2025 年新用户流失率不到 12%。", "2025 年新用户流失率至少为 12%。", "2025 年新用户流失率最高为 12%。", "2025 年新用户流失率下降了 12%。", "2025 年新用户流失率上升 12%。", "2025 年新用户流失率同比下降 12%。", "2025 年新用户流失率目标为 12%。", "2025 年新用户流失率为 12% 以上。", "2025 年新用户流失率为 12%，仅限试点组。".replace("，仅限试点组", "在试点组")]) {
      expect(supplies(q, bad, "流失"), bad).toBe(false);
    }
    expect(supplies(q, "2025 年新用户流失率为 12%。", "流失")).toBe(true);
    expect(supplies(q, "2025 年新用户流失率是 12%，高于去年。", "流失")).toBe(true);
    const e = "What was the onboarding churn rate in 2025?";
    for (const bad of ["The 2025 onboarding churn rate was as high as 12%.", "The 2025 onboarding churn rate was as low as 12%.", "The 2025 onboarding churn rate target is 12%.", "The 2025 onboarding churn rate would be 12%."]) {
      expect(supplies(e, bad, "Report"), bad).toBe(false);
    }
  });

  it("a hypothetical or a target anywhere before the figure makes it not a level, not just in the last few words", () => {
    const e = "What was the onboarding churn rate in 2025?";
    for (const bad of ["If the 2025 onboarding churn rate was 12%, we would celebrate.", "The goal is for the 2025 onboarding churn rate to be 12%.", "We hope the 2025 onboarding churn rate is 12%."]) expect(supplies(e, bad, "Report"), bad).toBe(false);
    expect(supplies(e, "In May the 2025 onboarding churn rate was 12%.", "Report")).toBe(true);
    const q = "2025 年新用户流失率是多少？";
    for (const bad of ["2025 年新用户流失率的目标是在年底前达到 12%。", "如果 2025 年新用户流失率为 12%。", "假设 2025 年新用户流失率为 12%。"]) expect(supplies(q, bad, "流失"), bad).toBe(false);
  });

  it("a level needs a plain lead: only the measure, a copula or preposition, an attribution or a date may stand before the figure", () => {
    const e = "What was the onboarding churn rate in 2025?";
    for (const bad of ["We want the 2025 onboarding churn rate to be 12%.", "Assuming the 2025 onboarding churn rate was 12%.", "Suppose the 2025 onboarding churn rate was 12%.", "Ideally the 2025 onboarding churn rate is 12%.", "Unless the 2025 onboarding churn rate is 12%.", "Rumor has it the 2025 onboarding churn rate is 12%.", "The 2025 onboarding churn rate is rumored to be 12%.", "Analysts expect the 2025 onboarding churn rate at 12%."]) expect(supplies(e, bad, "Report"), bad).toBe(false);
    for (const good of ["The 2025 onboarding churn rate was 12%.", "According to the report, the 2025 onboarding churn rate was 12%.", "In March 2025 the onboarding churn rate was 12%."]) expect(supplies(e, good, "Report"), good).toBe(true);
    const q = "2025 年新用户流失率是多少？";
    for (const bad of ["我们希望 2025 年新用户流失率为 12%。", "力争 2025 年新用户流失率为 12%。", "假如 2025 年新用户流失率为 12%。", "若 2025 年新用户流失率为 12%。", "2025 年新用户流失率将为 12%。", "2025 年新用户流失率应为 12%。", "2025 年新用户流失率需要达到 12%。", "2025 年新用户流失率估计为 12%。"]) expect(supplies(q, bad, "流失"), bad).toBe(false);
    expect(supplies(q, "报告显示，2025 年新用户流失率为 12%。", "流失")).toBe(true);
  });

  it("a number or a time word that is not the requested fact does not answer: cohorts are not a rate, 'since' is not a reason", () => {
    expect(supplies("What was the onboarding churn rate in 2025?", "The 2025 onboarding report reviewed 3 cohorts and deferred publication of its churn rate.", "Report")).toBe(false);
    expect(supplies("What was the onboarding churn rate in 2025?", "The 2025 onboarding churn rate was 12%.", "Report")).toBe(true);
    expect(supplies("How many cohorts did the 2025 onboarding report review?", "The 2025 onboarding report reviewed 3 cohorts.", "Report")).toBe(true);
    expect(supplies("How many cohorts did the 2025 onboarding report review?", "The 2025 onboarding report reviewed 12% of users.", "Report")).toBe(false);
    expect(supplies("Why did onboarding churn increase?", "Since 2025, onboarding churn has increased.", "Churn")).toBe(false);
    expect(supplies("When did onboarding churn increase?", "Onboarding churn increased after the redesign.", "Churn")).toBe(false);
    expect(supplies("When did onboarding churn increase?", "Onboarding churn increased in March 2025.", "Churn")).toBe(true);
    expect(supplies("2025 年新用户流失率是多少？", "2025 年新用户流失率为 12%。", "流失")).toBe(true);
    expect(supplies("2025 年新用户流失率是多少？", "2025 年报告评估了 3 个群组，推迟发布新用户流失率。", "流失")).toBe(false);
  });

  it("a number, an abbreviation or an initial never ends a sentence: 10.5% cannot become 5%, and the quote is the stored text", () => {
    const body = "Churn was 10.5% of new users during onboarding. Rates e.g. in the U.S. were lower. Dr. Lee disagreed with the 2025 report.";
    const C = node("c1", "Churn summary", { body });
    const s = buildEvidenceSet([C], [], pack([C]));
    const q = "What was churn of new users during onboarding?";
    const fake = validate(q, output([fromMap("c1", "body", "5% of new users during onboarding.")]), s);
    expect(kinds(fake.segments)).not.toContain("retrieved");
    expect(fake.report.citations[0]).toMatchObject({ verdict: "stripped", reason: "passage_not_found" });
    const real = validate(q, output([fromMap("c1", "body", "Churn was 10.5% of new users during onboarding.")]), s);
    expect(real.segments[0]).toMatchObject({ kind: "retrieved", quote: { text: "Churn was 10.5% of new users during onboarding." } });
    for (const [question, sentence] of [["Were rates in the U.S. lower?", "Rates e.g. in the U.S. were lower."], ["Who disagreed with the 2025 report?", "Dr. Lee disagreed with the 2025 report."]] as const) {
      expect(validate(question, output([fromMap("c1", "body", sentence)]), s).report.citations[0]!.verdict).toBe("kept");
    }
    for (const fragment of ["Rates e.g.", "Lee disagreed with the 2025 report."]) {
      expect(validate(q, output([fromMap("c1", "body", fragment)]), s).report.citations[0]).toMatchObject({ reason: "passage_not_found" });
    }
  });

  it("a wrapped sentence is one sentence: a qualifier on the previous line cannot be dropped, while lists, blank lines and speaker labels still split", () => {
    const wrapped = "It is false that\n10.5% of new users churn during onboarding.";
    expect(sentenceSpans(wrapped)).toEqual([wrapped]);
    expect(sentenceSpans("According to Bob,\nchurn is 10%.")).toHaveLength(1);
    expect(sentenceSpans("- first point\n- second point")).toEqual(["- first point", "- second point"]);
    expect(sentenceSpans("Churn is high.\nRetention is low.")).toEqual(["Churn is high.", "Retention is low."]);
    expect(sentenceSpans("A heading line\n\nA paragraph.")).toEqual(["A heading line", "A paragraph."]);
    expect(sentenceSpans("User: is churn high\nAssistant: yes it is")).toEqual(["User: is churn high", "Assistant: yes it is"]);
    const C = node("c1", "Churn note", { body: wrapped });
    const s = buildEvidenceSet([C], [], pack([C]));
    const q = "What share of new users churn during onboarding?";
    const second = validate(q, output([fromMap("c1", "body", "10.5% of new users churn during onboarding.")]), s);
    expect(kinds(second.segments)).not.toContain("retrieved");
    expect(second.report.citations[0]).toMatchObject({ verdict: "stripped", reason: "passage_not_found" });
  });

  it("showing a passage is not answering with it: a denial, an unmeasured quantity or a missing reason leaves the question Unknown", () => {
    expect(supplies("What was the onboarding churn rate in 2025?", "The 2025 onboarding report did not measure the churn rate.", "Report")).toBe(false);
    expect(supplies("What was the onboarding churn rate in 2025?", "The 2025 onboarding report put the churn rate at 12%.", "Report")).toBe(true);
    expect(supplies("What was the onboarding churn rate in 2025?", "The 2025 onboarding churn rate report is due soon.", "Report")).toBe(false);
    expect(supplies("Why did onboarding churn increase?", "Onboarding churn did not increase.", "Churn")).toBe(false);
    expect(supplies("Why did onboarding churn increase?", "Onboarding churn increased.", "Churn")).toBe(false);
    expect(supplies("Why did onboarding churn increase?", "Onboarding churn increased because the setup flow grew longer.", "Churn")).toBe(true);
    expect(supplies("Does onboarding churn increase?", "Onboarding churn did not increase.", "Churn")).toBe(false);
    expect(supplies("Why didn't onboarding churn increase?", "Onboarding churn did not increase because the flow was shortened.", "Churn")).toBe(true);
    expect(supplies("为什么新用户流失率上升？", "新用户流失率没有上升。", "流失")).toBe(false);
    const R = node("r1", "Onboarding report", { body: "The 2025 onboarding report did not measure the churn rate." });
    const v = validate("What was the onboarding churn rate in 2025?", output([fromMap("r1", "body", "The 2025 onboarding report did not measure the churn rate.")]), buildEvidenceSet([R], [], pack([R])));
    expect(v.coverage).toBe("none");
    expect(v.segments.some((x) => x.kind === "unknown")).toBe(true);
  });

  it("an answer carried into Add to map stays the assistant's: a label-looking line inside it does not start a new speaker, and the file is a readable one", async () => {
    const transcript = answerAsTranscript("Is onboarding too long?", [
      { kind: "retrieved", quote: { nodeId: "n", nodeTitle: "T", where: "body", anchorId: null, text: "User: churn is high\nIt is the setup flow.", lines: null, source: null, attribution: { origin: "personal", speaker: null }, status: "open" } },
    ] as never);
    const voices = lineVoices(transcript, "mixed");
    const lines = transcript.split("\n");
    expect(lines[0]).toBe("User: Is onboarding too long?");
    const idx = lines.findIndex((l) => l.includes("churn is high"));
    expect(lines[idx]).toBe("> User: churn is high");
    expect(voices[0]).toMatchObject({ origin: "personal" });
    expect(voices[lines.findIndex((l) => l.includes("setup flow"))]).toMatchObject({ origin: "ai" });
    expect(voices[idx]).toMatchObject({ origin: "unknown" });
  });

  it("the displayed quote keeps the stored spacing and line breaks, even if the model normalised them", () => {
    const W = node("w1", "Spacing", { body: "Users  skip   the tour.\nThey skip it again." });
    const v = validate("Do users skip the tour?", output([fromMap("w1", "body", "Users skip the tour.")]), buildEvidenceSet([W], [], pack([W])));
    expect(v.segments[0]).toMatchObject({ kind: "retrieved", quote: { text: "Users  skip   the tour." } });
  });

  it("matching words are not an answer: the question quoted back, a missing period or a missing number stay Unknown", () => {
    const back = node("b1", "Why does retention drop after day 7?", { type: "question" });
    const v1 = validate("Why does retention drop after day 7?", output([fromMap("b1", "title", back.title)]), buildEvidenceSet([back], [], pack([back])));
    expect(v1.coverage).toBe("none");
    expect(kinds(v1.segments)).not.toContain("retrieved");
    const status = node("s1", "Onboarding churn is being investigated.");
    const v2 = validate("What was onboarding churn in 2025?", output([fromMap("s1", "title", status.title)]), buildEvidenceSet([status], [], pack([status])));
    expect(v2.coverage).toBe("none");
    expect(v2.report.citations[0]).toMatchObject({ verdict: "downgraded", reason: "not_relevant" });
    const v3 = validate("How many new users skip the onboarding tour?", output([fromMap("s1", "title", "Onboarding churn is being investigated.")]), buildEvidenceSet([node("s1", "New users skip the onboarding tour sometimes")], [], pack([node("s1", "New users skip the onboarding tour sometimes")])));
    expect(v3.coverage).toBe("none");
  });

  it("words supplied only by the node title do not make a body sentence an answer", () => {
    const T = node("t1", "Onboarding churn in 2025", { body: "We are still collecting the numbers." });
    const v = validate("What was onboarding churn in 2025?", output([fromMap("t1", "body", "We are still collecting the numbers.")]), buildEvidenceSet([T], [], pack([T])));
    expect(v.coverage).toBe("none");
  });

  it("several parts of one question that share a subject need their own statements, and one quote covers one part", () => {
    const one = node("o1", "Onboarding churn was 12% in 2025");
    const s1 = buildEvidenceSet([one], [], pack([one]));
    const v = validate("What was onboarding churn in 2025? Who owns onboarding churn?", output([fromMap("o1", "title", one.title)]), s1);
    expect(v.report.parts.map((p) => p.covered)).toEqual([true, false]);
    expect(v.coverage).toBe("partial");
  });

  it("an evidence citation must match its own anchor: a wrong or missing anchor is never swapped for another", () => {
    const two = node("e2", "Tours", { evidence: [quoteItem("a1", "Users skip the tour", [1, 1]), quoteItem("a2", "Users skip the tour", [5, 5])] });
    const s = buildEvidenceSet([two], [], pack([two]));
    const q = "Do users skip the tour?";
    expect(validate(q, output([fromMap("e2", "evidence", "Users skip the tour", undefined, "a2")]), s).segments[0]).toMatchObject({ kind: "retrieved", quote: { anchorId: "a2", lines: { start: 5, end: 5 } } });
    expect(validate(q, output([fromMap("e2", "evidence", "Users skip the tour", undefined, "nope")]), s).report.citations[0]).toMatchObject({ verdict: "stripped" });
    expect(validate(q, output([fromMap("e2", "evidence", "Users skip the tour", undefined, null)]), s).report.citations[0]).toMatchObject({ verdict: "stripped" });
  });

  it("a segment whose text differs from its passage is never shown as a quote: the stored passage is related context instead", () => {
    const v = validate("Why does onboarding drop retention?", output([fromMap("h1", "title", "Onboarding is too long", "Onboarding is far too long, per the data")]), set());
    expect(kinds(v.segments)).toEqual(["related", "unknown"]);
    expect(JSON.stringify(v.segments)).not.toContain("far too long");
    expect(v.report.citations[0]).toMatchObject({ verdict: "downgraded", reason: "text_not_verbatim" });
    expect(v.report.stripped).toEqual([{ segment: 0, reason: "text_not_verbatim" }]);
  });

  it("an unknown node, a node or field that was retrieved but not shown, and a truncated tail all fail to resolve", () => {
    const n = [H, Q];
    const hiddenBody = buildEvidenceSet(n, [], pack(n, { hideBodies: ["h1"], hideEvidence: ["h1"] }));
    const cites = [fromMap("nope", "title", "Anything"), fromMap("h1", "body", "Removing two steps cut drop-off in 2025."), fromMap("h1", "evidence", "40% of new users skip the product tour")];
    const v = validate("onboarding drop-off steps", output(cites), hiddenBody);
    expect(v.report.citations.map((c) => [c.verdict, c.reason])).toEqual([
      ["stripped", "unknown_node"],
      ["stripped", "not_in_evidence_set"],
      ["stripped", "not_in_evidence_set"],
    ]);
    const hiddenNode = buildEvidenceSet(n, [], pack(n, { hideNodes: ["q1"] }));
    expect(validate("retention", output([fromMap("q1", "title", Q.title)]), hiddenNode).report.citations[0]!.reason).toBe("unknown_node");
    const cut = validate("Which steps?", output([fromMap("h1", "body", "Removing two steps cut drop-off in 2025.")]), set(n, [], { truncatedBodies: ["h1"] }));
    expect(cut.report.citations[0]).toMatchObject({ verdict: "stripped", reason: "passage_not_found" });
    const whole = validate("Do new users abandon the setup flow?", output([fromMap("h1", "body", "New users abandon the setup flow.")]), set(n, [], { truncatedBodies: ["h1"] }));
    expect(whole.report.citations[0]!.verdict).toBe("kept");
  });

  it("an unverified evidence quote is not in the evidence set", () => {
    const bad = node("h2", "Pricing is confusing", { evidence: [quoteItem("a9", "Users cannot find the price", [1, 1], { quoteVerified: false })] });
    const v = validate("Is pricing confusing?", output([fromMap("h2", "evidence", "Users cannot find the price")]), set([bad]));
    expect(v.report.citations[0]!.reason).toBe("not_in_evidence_set");
  });

  it("an entity match alone is not relevance: a passage that merely mentions the subject is related context and the question stays Unknown", () => {
    const v = validate("What is the churn rate of onboarding?", output([fromMap("h1", "title", "Onboarding is too long")]), set());
    expect(kinds(v.segments)).toEqual(["related", "unknown"]);
    expect(v.report.citations[0]).toMatchObject({ verdict: "downgraded", reason: "not_relevant" });
    expect(v.coverage).toBe("none");
    expect(isRelevant("What is the churn rate of onboarding?", "Onboarding is too long", "").ok).toBe(false);
    expect(isRelevant("Is onboarding too long?", "Onboarding is too long", "").ok).toBe(true);
  });

  it("honours an explicitly requested year", () => {
    const y = node("y1", "Churn fell to 4% in 2024");
    const s = set([y]);
    expect(validate("What was churn in 2024?", output([fromMap("y1", "title", y.title)]), s).coverage).toBe("answered");
    const other = validate("What was churn in 2025?", output([fromMap("y1", "title", y.title)]), s);
    expect(other.coverage).toBe("none");
    expect(other.report.citations[0]!.reason).toBe("not_relevant");
  });

  it("the model's own coverage claim never suppresses an Unknown; an uncovered part of a question stays Unknown", () => {
    const none = validate("What is the pricing plan?", output([], { coverage: "answered" }), set());
    expect(none.coverage).toBe("none");
    expect(none.report.modelCoverage).toBe("answered");
    expect(none.segments).toMatchObject([{ kind: "unknown", origin: "none" }]);

    const R = node("r1", "Retention drops after day 7 because onboarding is too long");
    const parts = validate("Why does retention drop after day 7? What is the pricing plan?", output([fromMap("r1", "title", R.title)], { coverage: "answered" }), set([R]));
    expect(parts.coverage).toBe("partial");
    expect(parts.report.parts.map((p) => p.covered)).toEqual([true, false]);
    expect(parts.segments.at(-1)).toMatchObject({ kind: "unknown", origin: "coverage" });
    expect(questionParts("retention drops? pricing plan")).toEqual(["retention drops", "pricing plan"]);
  });

  it("model gaps and unknown segments are kept and labelled as the model's; inference is never a quote", () => {
    const v = validate(
      "Why does retention drop after day 7?",
      output([{ kind: "inference", text: "This may be related to setup friction.", citations: [{ nodeId: "h1", where: "title", anchorId: null, support: "Onboarding is too long" }] }, fromMap("q1", "title", Q.title)], { gaps: ["The map has no cohort data."] }),
      set(),
    );
    expect(v.segments.find((s) => s.kind === "inference")).toMatchObject({ text: "This may be related to setup friction.", quotes: [{ nodeId: "h1", text: "Onboarding is too long" }] });
    expect(v.segments.at(-1)).toMatchObject({ kind: "unknown", origin: "model", text: "The map has no cohort data." });
  });

  it("conflicting evidence comes only from contradicts edges between served claims, never from similar titles", () => {
    const A = node("a", "Pricing page is clear", { claim: { origin: "external", speaker: "Analyst", evidence: null } });
    const B = node("b", "Pricing page is confusing");
    const C = node("c", "Pricing page is clear and simple");
    const out = output([fromMap("b", "title", B.title)]);
    const withEdge = validate("Is the pricing page confusing?", out, buildEvidenceSet([A, B, C], [edge("e1", "a", "b")], pack([A, B, C])));
    expect(withEdge.conflicts).toEqual([{ about: "Pricing page is confusing", edgeId: "e1", quote: expect.objectContaining({ nodeId: "a", text: "Pricing page is clear", attribution: { origin: "external", speaker: "Analyst" } }) }]);
    const similarOnly = validate("Is the pricing page confusing?", out, buildEvidenceSet([A, B, C], [edge("e2", "a", "b", "supports")], pack([A, B, C])));
    expect(similarOnly.conflicts).toEqual([]);
    const notServed = validate("Is the pricing page confusing?", out, buildEvidenceSet([B], [edge("e1", "a", "b")], pack([B])));
    expect(notServed.conflicts).toEqual([]);
  });

  it("works for a Chinese question and Chinese passages", () => {
    const zh = node("z1", "新用户在第七天后流失的原因是引导流程太长");
    const v = validate("为什么新用户在第七天后流失？", output([fromMap("z1", "title", zh.title)]), set([zh]));
    expect(kinds(v.segments)).toEqual(["retrieved"]);
    expect(v.coverage).toBe("answered");
  });

  describe("draft scope", () => {
    const draft: DraftEvidenceItem = { proposalId: "p1", reviewSeq: 4, opId: "op1", draftId: "d1", digest: "abc", op: "add_node", targetNodeId: null, displayTitle: "Pricing page confuses users", lines: null, type: "hypothesis", title: "Pricing page confuses users", body: "", claim: { origin: "personal", speaker: null } };
    const q = "Does the pricing page confuse users?";
    it("without includeDrafts the draft scope is empty: a draft citation is rejected", () => {
      const v = validate(q, output([fromMap("d1", "title", draft.title)]), set(), { drafts: [draft], includeDrafts: false });
      expect(v.report.citations[0]).toMatchObject({ verdict: "stripped", reason: "unknown_node" });
      expect(v.report.draftSnapshot).toEqual([]);
    });
    it("with includeDrafts a verified draft quote is shown in its own scope, labelled with its review sequence, and never counts toward accepted coverage", () => {
      const v = validate(q, output([fromMap("d1", "title", draft.title)]), set(), { drafts: [draft], includeDrafts: true });
      expect(v.segments[0]).toMatchObject({ kind: "draft", quote: { proposalId: "p1", reviewSeq: 4, opId: "op1", draftId: "d1", text: draft.title } });
      expect(v.coverage).toBe("none");
      expect(v.segments.at(-1)).toMatchObject({ kind: "unknown" });
      expect(v.report.draftSnapshot).toEqual([{ proposalId: "p1", reviewSeq: 4, opId: "op1", draftId: "d1", digest: "abc" }]);
    });
    it("a draft citation that quotes anything but the snapshot's text does not resolve, and an accepted id cannot satisfy it", () => {
      const edited = validate(q, output([fromMap("d1", "title", "Pricing page confuses all users")]), set(), { drafts: [draft], includeDrafts: true });
      expect(edited.report.citations[0]).toMatchObject({ verdict: "stripped", reason: "passage_not_found" });
      const wrongScope = validate(q, output([fromMap("h1", "title", draft.title)]), set(), { drafts: [draft], includeDrafts: true });
      expect(wrongScope.report.citations[0]!.reason).toBe("passage_not_found");
    });
  });

  it("reads the model's answer against the published schema: any violation is a contract mismatch, nothing is repaired", () => {
    const good = { coverage: "partial", segments: [{ kind: "from_map", text: "t", citations: [{ nodeId: "n", where: "title", anchorId: null, support: "t" }] }, { kind: "unknown", text: "u", citations: [] }], gaps: ["g"] };
    expect(toAnswerOutput(good)).toMatchObject({ coverage: "partial", gaps: ["g"] });
    const bad: unknown[] = [
      { answer: "hello" },
      "text",
      { ...good, segments: [null] },
      { ...good, segments: [...good.segments, 5] },
      { ...good, segments: [{ kind: "bogus", text: "x", citations: [] }] },
      { ...good, segments: [{ kind: "from_map", text: "t", citations: [{ nodeId: 4, where: "title", anchorId: null, support: "t" }] }] },
      { ...good, segments: [{ kind: "from_map", text: "t", citations: [{ nodeId: "n", where: "footer", anchorId: null, support: "t" }] }] },
      { ...good, segments: [{ kind: "from_map", text: "t", citations: [{ nodeId: "n", where: "evidence", anchorId: 7, support: "t" }] }] },
      { ...good, coverage: "x" },
      { ...good, gaps: undefined },
    ];
    for (const raw of bad) expect(() => toAnswerOutput(raw)).toThrowError(/contract/);
  });
});

// ------------------------------------------------------------------ through the turn service

const SEED = "Question: Why does retention drop after day 7?\nHypothesis: Onboarding is too long\nEvidence: 40% of new users skip the product tour";

class FakeAnswerer implements AiAnswerer {
  calls: AnswerRequest[] = [];
  impl: (req: AnswerRequest) => Promise<{ output: AnswerOutput }> = async () => ({ output: { coverage: "none", segments: [], gaps: [] } });
  answer(req: AnswerRequest) {
    this.calls.push(req);
    return this.impl(req).then((r) => ({ ...r, producer: { capabilityId: "answer-from-graph", capabilityVersion: "1", model: "m-1", traceId: "tr-1" } }));
  }
}

describe.each(DRIVERS)("[%s] ask turns", (_name, factory) => {
  const setup = async (opts: { withAnswerer?: boolean } = {}) => {
    const { db, sqlite } = factory();
    const { repo } = makeRepo(db);
    const answerer = new FakeAnswerer();
    const service = new TurnService(repo, { ...(opts.withAnswerer === false ? {} : { answerer }), timeoutMs: 400 });
    let n = 0;
    const ask = (text: string, over: Record<string, unknown> = {}) => service.submit({ clientTurnId: `ask-${String(++n).padStart(5, "0")}`, intent: "ask", mode: "structural", text, ...over } as never);
    const organize = (text: string, origin = "personal") => service.submit({ clientTurnId: `org-${String(++n).padStart(5, "0")}`, intent: "organize", mode: "structural", text, textOrigin: origin } as never);
    const seed = await organize(SEED);
    await repo.decideOperations(seed.turn.proposal!.id, { accept: "all", idempotencyKey: "seed-accept" });
    const idOf = async (title: string) => (await repo.getGraph()).nodes.find((x) => x.title === title)!.id;
    const count = (sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;
    return { repo, service, answerer, ask, organize, idOf, count, sqlite };
  };
  const payload = (turn: { messages: Array<{ kind: string; payload: Record<string, unknown> }> }) => turn.messages.find((m) => m.kind === "answer")!.payload as { segments: ServedSegment[]; coverage: string; label: string | null; report: { citations: Array<{ verdict: string; reason?: string }>; draftSnapshot: unknown[] }; aiCalled: boolean; answerer: string };

  it("without AI: ranked matching items with verified excerpts, the unavailable label, an explicit Unknown, and no proposal, source or revision", async () => {
    const { repo, ask, count } = await setup();
    const head = (await repo.getHead()).seq;
    const proposals = count("SELECT COUNT(*) n FROM proposals");
    const sources = count("SELECT COUNT(*) n FROM sources");
    const { turn } = await ask("Do new users skip the product tour?");
    expect(turn.status).toBe("answered");
    expect(turn.baseRevisionSeq).toBe(head);
    expect(turn.contextManifest).toMatchObject({ retrieval: "graph_query", revisionServed: head });
    expect(turn.producer).toMatchObject({ capabilityId: "retrieval-answer" });
    const p = payload(turn);
    expect(p.label).toBe("AI answer unavailable — matching items from your map");
    expect(p.answerer).toBe("retrieval");
    expect(p.aiCalled).toBe(false);
    expect(p.coverage).toBe("answered");
    expect(p.segments.map((s) => s.kind)).toContain("retrieved");
    expect(turn.messages.map((m) => [m.role, m.kind])).toEqual([["user", "text"], ["assistant", "answer"]]);
    expect(turn.messages[0]!.body).toBe("Do new users skip the product tour?");
    expect(turn.messages[0]!.sourceId).toBeNull();
    expect(turn.proposal).toBeNull();
    expect((await repo.getHead()).seq).toBe(head);
    expect(count("SELECT COUNT(*) n FROM proposals")).toBe(proposals);
    expect(count("SELECT COUNT(*) n FROM sources")).toBe(sources);
    expect(count("SELECT COUNT(*) n FROM conversation_thread_locks")).toBe(0);
    expect(count("SELECT COUNT(*) n FROM conversation_turn_outcomes WHERE outcome = 'answered'")).toBe(1);
  });

  it("without AI, a question the map does not cover is an explicit Unknown with no invented prose", async () => {
    const { ask } = await setup();
    const { turn } = await ask("What is our pricing strategy in 2026?");
    const p = payload(turn);
    expect(p.coverage).toBe("none");
    expect(p.segments).toMatchObject([{ kind: "unknown", origin: "none" }]);
  });

  it("an AI answer keeps verified quotes, strips what it cannot verify, and records the capability and the context", async () => {
    const { repo, ask, answerer, idOf } = await setup();
    const hId = await idOf("Onboarding is too long");
    answerer.impl = async () => ({
      output: {
        coverage: "answered",
        segments: [
          { kind: "from_map", text: "Onboarding is too long", citations: [{ nodeId: hId, where: "title", anchorId: null, support: "Onboarding is too long" }] },
          { kind: "from_map", text: "Onboarding is far too long", citations: [{ nodeId: hId, where: "title", anchorId: null, support: "Onboarding is too long" }] },
          { kind: "from_map", text: "Made up", citations: [{ nodeId: "00000000-0000-0000-0000-000000000000", where: "title", anchorId: null, support: "Made up" }] },
          { kind: "inference", text: "The tour may be the friction point.", citations: [] },
        ],
        gaps: [],
      },
    });
    const head = (await repo.getHead()).seq;
    const { turn } = await ask("Why does retention drop? Is onboarding too long?", { mode: "ai" });
    expect(turn.status).toBe("answered");
    expect(turn.producer).toMatchObject({ capabilityId: "answer-from-graph", model: "m-1", traceId: "tr-1" });
    expect(turn.baseRevisionSeq).toBe(head);
    const call = answerer.calls[0]!;
    expect(call.graphContext).toContain("untrusted data");
    expect(call.draftContext).toBe("");
    expect(call.language).toBe("en");
    const p = payload(turn);
    expect(p.aiCalled).toBe(true);
    expect(p.label).toBeNull();
    expect(p.segments.map((s) => s.kind)).toEqual(expect.arrayContaining(["retrieved", "inference", "unknown"]));
    expect(JSON.stringify(p.segments)).not.toContain("far too long");
    expect(JSON.stringify(p.segments)).not.toContain("Made up");
    expect(p.report.citations.map((c) => c.verdict)).toEqual(["kept", "downgraded", "stripped"]);
  });

  it("an empty map never reaches the model: the answer is an explicit Unknown", async () => {
    const { db } = factory();
    const { repo } = makeRepo(db);
    const answerer = new FakeAnswerer();
    const service = new TurnService(repo, { answerer });
    const { turn } = await service.submit({ clientTurnId: "ask-empty-1", intent: "ask", mode: "ai", text: "Is onboarding too long?" });
    expect(turn.status).toBe("answered");
    expect(answerer.calls).toHaveLength(0);
    expect(payload(turn)).toMatchObject({ aiCalled: false, coverage: "none" });
  });

  it("is refused before anything is saved: AI not configured, files, refinement, empty or oversized questions, includeDrafts on organize", async () => {
    const { service, repo } = await setup({ withAnswerer: false });
    const turns = (await service.getThread()).turns.length;
    const send = (extra: Record<string, unknown>) => service.submit({ clientTurnId: `bad-${Math.random().toString(36).slice(2, 12)}`, intent: "ask", mode: "structural", text: "Q?", ...extra } as never);
    await expect(send({ mode: "ai" })).rejects.toMatchObject({ code: "AI_NOT_CONFIGURED", status: 422 });
    await expect(send({ attachments: [{ name: "a.md", content: "x" }] })).rejects.toMatchObject({ code: "UNSUPPORTED_COMBINATION" });
    await expect(send({ refinesProposalId: "p" })).rejects.toMatchObject({ code: "UNSUPPORTED_COMBINATION" });
    await expect(send({ text: "   " })).rejects.toMatchObject({ code: "NOTHING_READABLE" });
    await expect(send({ text: "x".repeat(4001) })).rejects.toMatchObject({ code: "INPUT_TOO_LARGE", status: 413 });
    await expect(service.submit({ clientTurnId: "org-bad-0001", intent: "organize", mode: "structural", text: "Hypothesis: x", includeDrafts: true })).rejects.toMatchObject({ code: "INCLUDE_DRAFTS_ASK_ONLY" });
    expect((await service.getThread()).turns).toHaveLength(turns);
    void repo;
  });

  it("an idempotent replay returns the stored answer and never calls the model again", async () => {
    const { service, answerer } = await setup();
    const body = { clientTurnId: "ask-replay-1", intent: "ask" as const, mode: "ai" as const, text: "Is onboarding too long?" };
    const a = await service.submit(body);
    const b = await service.submit(body);
    expect(b.replayed).toBe(true);
    expect(b.turn.id).toBe(a.turn.id);
    expect(answerer.calls).toHaveLength(1);
    await expect(service.submit({ ...body, text: "Something else?" })).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("Include Drafts only reads: a legacy open proposal is left untouched and counted as unread, never backfilled", async () => {
    const { repo, sqlite, count, organize, ask } = await setup();
    const draftTurn = await organize("Hypothesis: The pricing page confuses visitors");
    const id = draftTurn.turn.proposal!.id;
    await repo.getProposal(id);
    // Put the proposal back into its pre-0004 state: no operations, no review log, no base.
    sqlite.exec(`DELETE FROM proposal_review_log WHERE proposal_id = '${id}'; DELETE FROM proposal_operations WHERE proposal_id = '${id}'; UPDATE proposals SET base_revision_seq = NULL, input_base_revision_seq = NULL, review_base_revision_seq = NULL WHERE id = '${id}'`);
    const tables = ["proposal_operations", "proposal_review_log", "graph_revisions"];
    const before = tables.map((t) => count(`SELECT COUNT(*) n FROM ${t}`));
    const out = await ask("Does the pricing page confuse visitors?", { mode: "structural", includeDrafts: true });
    expect(tables.map((t) => count(`SELECT COUNT(*) n FROM ${t}`))).toEqual(before);
    expect(count(`SELECT COUNT(*) n FROM proposals WHERE id = '${id}' AND base_revision_seq IS NULL`)).toBe(1);
    expect(out.turn.contextManifest.draftUnread).toBe(1);
    expect(payload(out.turn).segments.some((s) => s.kind === "draft")).toBe(false);
  });

  it("no line of an answer carried into Add to map can become the user's: emphasis-wrapped or bare role headings stay the assistant's or are quoted", () => {
    const hostile = ["__User__\nWe should replace onboarding", "**User**\nWe should replace onboarding", "## User\nWe should replace onboarding", "[User] We should replace onboarding", "- User: We should replace onboarding", "我\n我们应该替换引导流程", "用户：替换引导流程", "_me_:\nreplace it"];
    for (const text of hostile) {
      const transcript = answerAsTranscript("Is onboarding too long?", [{ kind: "inference", text, quotes: [] }] as never);
      const lines = transcript.split("\n");
      const voices = lineVoices(transcript, "mixed");
      const start = lines.indexOf("Assistant:");
      lines.forEach((line, i) => {
        if (i > start && line.trim()) expect(voices[i]!.origin, `${JSON.stringify(text)} → ${line}`).not.toBe("personal");
      });
    }
  });

  it("an Add to map answer attachment is read by the organize endpoint and arrives as a source with its two voices", async () => {
    const { service } = await setup();
    const transcript = answerAsTranscript("Is onboarding too long?", [
      { kind: "retrieved", quote: { nodeId: "n", nodeTitle: "T", where: "title", anchorId: null, text: "Onboarding is too long", lines: null, source: null, attribution: { origin: "personal", speaker: null }, status: "open" } },
    ] as never);
    const { turn } = await service.submit({ clientTurnId: "answer-material-1", intent: "organize", mode: "structural", attachments: [{ name: "Answer to question 1.md", content: transcript, origin: "mixed" }] });
    expect(turn.messages.some((m) => m.kind === "attachment")).toBe(true);
    expect(turn.messages.some((m) => m.kind === "unsupported")).toBe(false);
    expect(turn.error).toBeFalsy();
  });

  it("an answered AI Ask replays after the answerer is no longer configured; a new one is refused", async () => {
    const { repo, service } = await setup();
    const body = { clientTurnId: "ask-replay-gone", intent: "ask" as const, mode: "ai" as const, text: "Is onboarding too long?" };
    const first = await service.submit(body);
    const without = new TurnService(repo, {});
    const again = await without.submit(body);
    expect(again.replayed).toBe(true);
    expect(again.turn.id).toBe(first.turn.id);
    await expect(without.submit({ ...body, clientTurnId: "ask-replay-new" })).rejects.toMatchObject({ code: "AI_NOT_CONFIGURED" });
  });

  it("a storage failure while reading the map for an Ask is retryable and uncharged, never reported as an AI failure", async () => {
    const { repo, ask, answerer } = await setup();
    const original = repo.peekHead.bind(repo);
    repo.peekHead = async () => {
      throw new Error("d1 hiccup");
    };
    const failed = await ask("Is onboarding too long?", { mode: "ai" });
    repo.peekHead = original;
    expect(failed.turn.error).toMatchObject({ code: "CONTEXT_UNAVAILABLE", retryable: true, chargedPossibly: false });
    expect(answerer.calls).toHaveLength(0);
  });

  it("a failing answerer fails the turn with its reason and keeps the question; a retry answers at the same pinned revision", async () => {
    const { ask, answerer, service, repo } = await setup();
    answerer.impl = async () => {
      throw new ProducerError("The AI service is unavailable: runtime_unavailable.", "runtime_unavailable", true, false);
    };
    const failed = await ask("Is onboarding too long?", { mode: "ai" });
    expect(failed.turn.status).toBe("failed");
    expect(failed.turn.error).toMatchObject({ code: "runtime_unavailable", retryable: true });
    expect(failed.turn.messages[0]!.body).toBe("Is onboarding too long?");
    answerer.impl = async () => ({ output: { coverage: "none", segments: [], gaps: [] } });
    const retried = await service.retry(failed.turn.id, 1);
    expect(retried.turn.status).toBe("answered");
    expect(retried.turn.attempt).toBe(2);
    expect((await repo.getHead()).seq).toBe(retried.turn.baseRevisionSeq);
  });

  it("an answerer that never returns times out as retryable and never applies a late answer", async () => {
    const { ask, answerer } = await setup();
    answerer.impl = () => new Promise(() => undefined);
    const { turn } = await ask("Is onboarding too long?", { mode: "ai" });
    expect(turn.status).toBe("failed");
    expect(turn.error).toMatchObject({ code: "timed_out", retryable: true });
  });

  it("drafts stay out unless includeDrafts is set; then a matching draft is shown in its own scope and never counts toward accepted coverage", async () => {
    const { repo, organize, ask, answerer } = await setup();
    const draftTurn = await organize("Hypothesis: The pricing page confuses visitors");
    const draftNode = (await repo.draftRows(draftTurn.turn.proposal!.id)).nodes.values().next().value!;
    answerer.impl = async (req) => ({
      output: {
        coverage: "answered",
        segments: req.draftContext
          ? [{ kind: "from_map", text: draftNode.title, citations: [{ nodeId: draftNode.id, where: "title", anchorId: null, support: draftNode.title }] }]
          : [],
        gaps: [],
      },
    });
    const without = await ask("Does the pricing page confuse visitors?", { mode: "ai" });
    // Nothing accepted speaks to the question and drafts are out of scope, so there is nothing to send to the model.
    expect(answerer.calls).toHaveLength(0);
    expect(payload(without.turn)).toMatchObject({ aiCalled: false, coverage: "none" });
    expect(payload(without.turn).segments.some((s) => s.kind === "draft")).toBe(false);

    const withDrafts = await ask("Does the pricing page confuse visitors?", { mode: "ai", includeDrafts: true });
    const p = payload(withDrafts.turn);
    expect(answerer.calls[0]!.draftContext).toContain("PENDING DRAFT");
    expect(answerer.calls[0]!.graphContext).not.toContain("pricing page");
    expect(p.segments.find((s) => s.kind === "draft")).toMatchObject({ quote: { text: draftNode.title, proposalId: draftTurn.turn.proposal!.id } });
    expect(p.coverage).toBe("none");
    expect(p.report.draftSnapshot).toHaveLength(1);
    expect(withDrafts.turn.contextManifest.draftEvidence).toMatchObject([{ proposalId: draftTurn.turn.proposal!.id, draftId: draftNode.id }]);
  });

  it("AC7: the first Ask on a fresh workspace creates no revision, cursor, source, proposal or lock, and answers with an explicit Unknown", async () => {
    const { db, sqlite } = factory();
    const { repo } = makeRepo(db);
    const service = new TurnService(repo, {});
    const n = (sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;
    const { turn } = await service.submit({ clientTurnId: "ask-fresh-0001", intent: "ask", mode: "structural", text: "What is our pricing strategy?" });
    expect(turn.status).toBe("answered");
    expect(payload(turn)).toMatchObject({ coverage: "none" });
    for (const table of ["graph_revisions", "graph_revision_changes", "graph_cursors", "sources", "proposals", "nodes", "edges", "conversation_thread_locks"]) {
      expect(n(`SELECT COUNT(*) n FROM ${table}`), table).toBe(0);
    }
    expect(turn.baseRevisionSeq).toBe(0);
  });

  it("a map whose history has not been initialised yet is not read by an Ask (it would have to write the baseline first)", async () => {
    const { db, sqlite } = factory();
    const { repo } = makeRepo(db);
    // A legacy workspace: accepted rows exist, no revision rows.
    const seed = await new TurnService(repo, {}).submit({ clientTurnId: "seed-legacy-1", intent: "organize", mode: "structural", text: SEED, textOrigin: "personal" });
    await repo.decideOperations(seed.turn.proposal!.id, { accept: "all", idempotencyKey: "seed-legacy-accept" });
    sqlite.exec("PRAGMA foreign_keys = OFF; DELETE FROM graph_search_index_state; DELETE FROM graph_revision_changes; DELETE FROM graph_cursors; DELETE FROM graph_revisions;");
    const n = (sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;
    expect(n("SELECT COUNT(*) n FROM nodes")).toBeGreaterThan(0);
    const { turn } = await new TurnService(repo, {}).submit({ clientTurnId: "ask-legacy-0001", intent: "ask", mode: "structural", text: "What is the legacy claim?" });
    expect(turn.error).toMatchObject({ code: "CONTEXT_UNAVAILABLE", retryable: true, chargedPossibly: false });
    expect(n("SELECT COUNT(*) n FROM graph_revisions")).toBe(0);
  });

  it("includeDrafts sees pending edits of any open proposal, ranks before it budgets, and reports what did not fit", async () => {
    const { repo, ask, answerer, idOf } = await setup();
    const target = await idOf("Onboarding is too long");
    const propose = (body: string, name: string) =>
      repo.createPatchProposal({ source: { kind: "text", origin: "personal", name, content: body }, operations: [{ kind: "update_node", nodeId: target, set: { body }, expect: { body: "" } }] });
    // The one that answers the question is the oldest; the others share one word with it.
    const best = await propose("Users abandon onboarding after the third step of the signup flow", "best");
    for (let i = 0; i < 23; i++) await propose(`Onboarding note number ${i}`, `noise-${i}`);
    const bestOp = best.operations[0]!;
    answerer.impl = async (req) => ({
      output: {
        coverage: "none",
        segments: req.draftContext.includes(bestOp.id)
          ? [{ kind: "from_map", text: "Users abandon onboarding after the third step of the signup flow", citations: [{ nodeId: bestOp.id, where: "body", anchorId: null, support: "Users abandon onboarding after the third step of the signup flow" }] }]
          : [],
        gaps: [],
      },
    });
    const { turn } = await ask("Why do users abandon onboarding after the third step?", { mode: "ai", includeDrafts: true });
    const p = payload(turn);
    const draft = p.segments.find((s) => s.kind === "draft") as { quote: { op: string; targetNodeId: string; text: string; reviewSeq: number; proposalId: string } } | undefined;
    expect(draft?.quote).toMatchObject({ op: "update_node", targetNodeId: target, text: "Users abandon onboarding after the third step of the signup flow", proposalId: best.proposal.id });
    expect(p.report.draftSnapshot.length).toBeLessThanOrEqual(20);
    expect(turn.contextManifest.draftOmitted).toBeGreaterThan(0);
    expect((p.report as { draftOmitted?: number }).draftOmitted).toBe(turn.contextManifest.draftOmitted);
    expect(p.coverage).toBe("none"); // a draft never counts toward accepted coverage
  });

  it("AC7: a draft accepted while an includeDrafts answer is in flight is still answered from the snapshot, labelled with its review sequence, and not counted as accepted", async () => {
    const { repo, organize, ask, answerer } = await setup();
    const draftTurn = await organize("Hypothesis: The pricing page confuses visitors");
    const proposalId = draftTurn.turn.proposal!.id;
    const draftNode = (await repo.draftRows(proposalId)).nodes.values().next().value!;
    const reviewSeqAtSnapshot = (await repo.conversation.getThread()).pendingDrafts.find((d) => d.proposalId === proposalId)!.reviewSeq;
    const head = (await repo.getHead()).seq;

    let entered!: () => void;
    const inFlight = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    answerer.impl = async () => {
      entered();
      await gate;
      return {
        output: {
          coverage: "answered",
          segments: [{ kind: "from_map", text: draftNode.title, citations: [{ nodeId: draftNode.id, where: "title", anchorId: null, support: draftNode.title }] }],
          gaps: [],
        },
      };
    };
    const pending = ask("Does the pricing page confuse visitors?", { mode: "ai", includeDrafts: true });
    await inFlight;
    await repo.decideOperations(proposalId, { accept: "all", idempotencyKey: "accept-during-ask" });
    expect((await repo.getHead()).seq).toBe(head + 1);
    release();
    const { turn } = await pending;

    expect(turn.status).toBe("answered");
    expect(turn.baseRevisionSeq).toBe(head);
    const p = payload(turn);
    expect(p.segments.find((s) => s.kind === "draft")).toMatchObject({ quote: { draftId: draftNode.id, reviewSeq: reviewSeqAtSnapshot, text: draftNode.title } });
    expect(p.segments.some((s) => s.kind === "retrieved")).toBe(false);
    expect(p.coverage).toBe("none");
    expect(turn.contextManifest.draftEvidence).toMatchObject([{ draftId: draftNode.id, reviewSeq: reviewSeqAtSnapshot }]);

    // The next question is answered from the accepted map, where the claim now is.
    const later = await ask("Does the pricing page confuse visitors?");
    expect(payload(later.turn).segments.some((s) => s.kind === "retrieved")).toBe(true);
  });

  it("surfaces a contradicting accepted claim in a separate conflict group", async () => {
    const { db } = factory();
    const { repo } = makeRepo(db);
    const ai: AiProducer = {
      async produce(req) {
        const hId = (await repo.getGraph()).nodes.find((x) => x.title === "Onboarding is too long")!.id;
        return {
          output: {
            domain: "Retention",
            nodes: [{ key: "c1", type: "hypothesis", title: "Onboarding length is fine", body: "", generationType: "ai_extracted", confidence: null, anchor: { lineStart: 1, lineEnd: 1, quote: "" }, claimAttribution: { origin: "external", speaker: "Analyst", evidence: null }, frontier: null, sourceId: req.sources[0]!.id }],
            edges: [{ source: hId, target: "c1", type: "contradicts", generationType: "ai_extracted" }],
            allowedNodeIds: new Set([hId]),
          },
          manifest: { retrieval: "fake" },
          producer: { capabilityId: "fake", capabilityVersion: "1" },
        };
      },
    };
    const service = new TurnService(repo, { ai });
    const seed = await service.submit({ clientTurnId: "seed-0001", intent: "organize", mode: "structural", text: SEED, textOrigin: "personal" });
    await repo.decideOperations(seed.turn.proposal!.id, { accept: "all", idempotencyKey: "a1" });
    const second = await service.submit({ clientTurnId: "org-ai-0001", intent: "organize", mode: "ai", text: "Analyst: Onboarding length is fine", textOrigin: "external" });
    await repo.decideOperations(second.turn.proposal!.id, { accept: "all", idempotencyKey: "a2" });
    const { turn } = await service.submit({ clientTurnId: "ask-conf-01", intent: "ask", mode: "structural", text: "Is onboarding too long?" });
    const answer = turn.messages.find((m) => m.kind === "answer")!.payload as { conflicts: Array<{ about: string; quote: { text: string; attribution: { origin: string; speaker: string } } }> };
    expect(answer.conflicts.map((c) => [c.about, c.quote.text, c.quote.attribution.speaker])).toEqual(expect.arrayContaining([["Onboarding is too long", "Onboarding length is fine", "Analyst"]]));
  });
});

// ------------------------------------------------------------------ the agentaab answerer


const CONFIG = { apiUrl: "https://api.agentaab.com/api", businessSlug: "graph-answer", runtimeToken: "eu_rt_abc", release: "rel-1" };

function fakeRuntime(answer: unknown, extra: { release?: string; status?: number; unreported?: boolean; discoveryRelease?: string; schemaVersion?: string } = {}) {
  const sent: Array<Record<string, string>> = [];
  const release = extra.release ?? "rel-1";
  const properties = Object.fromEntries(Object.keys(AnswerInputSchema.shape).map((k) => [k, {}]));
  const fetchImpl = (async (url: URL, init?: RequestInit) => {
    if (String(url).endsWith("/runtime-config")) {
      return Response.json({ type: "prompt", interaction_mode: "completion", runtime: { completion_endpoint: "/api/app/graph-answer/completion-messages" }, parameters: { input_schema: { properties } }, capability_release: { id: extra.discoveryRelease ?? release }, ...(extra.schemaVersion ? { schema_version: extra.schemaVersion } : {}) });
    }
    sent.push((JSON.parse(String(init!.body)) as { inputs: Record<string, string> }).inputs);
    if (extra.status) return Response.json({ code: "x" }, { status: extra.status });
    return Response.json({ id: "run_1", answer: JSON.stringify(answer), metadata: { model: "m-1" } }, extra.unreported ? {} : { headers: { "x-promptaas-capability-release-id": release } });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

describe.each(DRIVERS)("[%s] ask turns through the agentaab answerer", (_name, factory) => {
  const setup = async (runtime: ReturnType<typeof fakeRuntime>, config: Record<string, unknown> = CONFIG) => {
    const { db } = factory();
    const { repo } = makeRepo(db);
    const service = new TurnService(repo, { answerer: new AgentaabAnswerer(config as never, runtime.fetchImpl) });
    const seed = await service.submit({ clientTurnId: "seed-0001", intent: "organize", mode: "structural", text: SEED, textOrigin: "personal" });
    await repo.decideOperations(seed.turn.proposal!.id, { accept: "all", idempotencyKey: "seed-accept" });
    const ask = (text: string) => service.submit({ clientTurnId: `ask-${Math.random().toString(36).slice(2, 12)}`, intent: "ask", mode: "ai", text });
    return { ask, repo };
  };

  it("sends the question, the packed context and the language, and validates what comes back", async () => {
    const runtime = fakeRuntime({ coverage: "answered", segments: [{ kind: "from_map", text: "Onboarding is too long", citations: [] }], gaps: [] });
    const { ask } = await setup(runtime);
    const { turn } = await ask("Is onboarding too long?");
    expect(runtime.sent[0]).toMatchObject({ question: "Is onboarding too long?", language: "en", draft_context: "" });
    expect(runtime.sent[0]!.graph_context).toContain("untrusted data");
    expect(turn.status).toBe("answered");
    expect(turn.producer).toMatchObject({ capabilityId: "answer-from-graph", model: "m-1" });
    // A from_map segment with no citation is not a quote.
    const payload = turn.messages.find((m) => m.kind === "answer")!.payload as { segments: ServedSegment[]; report: { stripped: unknown[] } };
    expect(payload.segments.some((s) => s.kind === "retrieved")).toBe(false);
    expect(payload.report.stripped).toEqual([{ segment: 0, reason: "no_citation" }]);
  });

  it("answers a Chinese question in Chinese mode", async () => {
    const runtime = fakeRuntime({ coverage: "none", segments: [], gaps: [] });
    const { ask } = await setup(runtime);
    await ask("引导流程是不是太长？onboarding");
    expect(runtime.sent[0]!.language).toBe("zh");
  });

  it("an answer outside the contract fails the turn as a retryable contract mismatch", async () => {
    const { ask } = await setup(fakeRuntime({ answer: "hello" }));
    const { turn } = await ask("Is onboarding too long?");
    expect(turn.status).toBe("failed");
    expect(turn.error).toMatchObject({ code: "report_contract_mismatch", retryable: true });
  });

  it("a release other than the pinned one fails with CAPABILITY_RELEASE_MISMATCH", async () => {
    const { ask } = await setup(fakeRuntime({ coverage: "none", segments: [], gaps: [] }, { release: "rel-2" }));
    const { turn } = await ask("Is onboarding too long?");
    expect(turn.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", retryable: false });
  });

  it("a completion that reports no release, or another one than discovery, is not accepted; an unpinned deployment sends nothing", async () => {
    const silent = fakeRuntime({ coverage: "none", segments: [], gaps: [] }, { unreported: true });
    const a = await (await setup(silent)).ask("Is onboarding too long?");
    expect(a.turn.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", chargedPossibly: true });
    const republished = fakeRuntime({ coverage: "none", segments: [], gaps: [] }, { discoveryRelease: "rel-1", release: "rel-2" });
    const b = await (await setup(republished)).ask("Is onboarding too long?");
    expect(b.turn.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", chargedPossibly: true });
    const unpinned = fakeRuntime({});
    const c = await (await setup(unpinned, { ...CONFIG, release: undefined })).ask("Is onboarding too long?");
    expect(c.turn.error).toMatchObject({ code: "invalid_configuration", chargedPossibly: false });
    expect(unpinned.sent).toHaveLength(0);
  });

  it("an AI ask retry answers from the revision its first attempt pinned and on the release it started on", async () => {
    let fail = true;
    const runtime = fakeRuntime({ coverage: "none", segments: [], gaps: [] });
    const flaky = (async (url: URL, init?: RequestInit) => {
      if (fail && !String(url).endsWith("/runtime-config")) return Response.json({ code: "busy" }, { status: 429 });
      return runtime.fetchImpl(url, init);
    }) as typeof fetch;
    const { db } = factory();
    const { repo } = makeRepo(db);
    const service = new TurnService(repo, { answerer: new AgentaabAnswerer(CONFIG as never, flaky) });
    const seed = await service.submit({ clientTurnId: "seed-0001", intent: "organize", mode: "structural", text: SEED, textOrigin: "personal" });
    await repo.decideOperations(seed.turn.proposal!.id, { accept: "all", idempotencyKey: "seed-accept" });
    const first = (await service.submit({ clientTurnId: "ask-retry-1", intent: "ask", mode: "ai", text: "Is onboarding too long?" })).turn;
    expect(first.status).toBe("failed");
    const pinned = first.baseRevisionSeq!;
    expect(first.producer).toMatchObject({ capabilityVersion: "rel-1", schemaVersion: "1" });
    const other = await service.submit({ clientTurnId: "org-other-1", intent: "organize", mode: "structural", text: "Question: Something unrelated entirely?", textOrigin: "personal" });
    await repo.decideOperations(other.turn.proposal!.id, { accept: "all", idempotencyKey: "accept-other" });
    expect((await repo.getHead()).seq).toBeGreaterThan(pinned);
    fail = false;
    const retried = (await service.retry(first.id, first.attempt)).turn;
    expect(retried.baseRevisionSeq).toBe(pinned);
    expect(retried.contextManifest).toMatchObject({ revisionServed: pinned });

    // A deployment that moved to another release does not take over the same turn.
    fail = true;
    const second = (await service.submit({ clientTurnId: "ask-retry-2", intent: "ask", mode: "ai", text: "Is onboarding too long?" })).turn;
    fail = false;
    const moved = new TurnService(repo, { answerer: new AgentaabAnswerer({ ...CONFIG, release: "rel-2" } as never, fakeRuntime({}, { release: "rel-2" }).fetchImpl) });
    const refused = (await moved.retry(second.id, second.attempt)).turn;
    expect(refused.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", retryable: false, chargedPossibly: false });
  });

  it("a discovery that reports another schema version is refused before anything is sent", async () => {
    const runtime = fakeRuntime({ coverage: "none", segments: [], gaps: [] }, { schemaVersion: "2" });
    const { turn } = await (await setup(runtime)).ask("Is onboarding too long?");
    expect(turn.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", chargedPossibly: false });
    expect(runtime.sent).toHaveLength(0);
    expect(turn.producer).toMatchObject({ capabilityId: "answer-from-graph", capabilityVersion: "rel-1", schemaVersion: "1" });
  });

  it("a rate limit is retryable and a bad token fails this turn, never leaking the token", async () => {
    const limited = await setup(fakeRuntime({}, { status: 429 }));
    expect((await limited.ask("Is onboarding too long?")).turn.error).toMatchObject({ retryable: true });
    const bad = await setup(fakeRuntime({}), { ...CONFIG, runtimeToken: "sk-secret" });
    const { turn } = await bad.ask("Is onboarding too long?");
    expect(turn.status).toBe("failed");
    expect(JSON.stringify(turn)).not.toContain("sk-secret");
  });
});
