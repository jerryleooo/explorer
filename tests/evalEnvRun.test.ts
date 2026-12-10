import { describe, expect, it } from "vitest";
import { SCRIPTED_AGENTS, findAgent, renameTempIds, runConfigFor } from "../src/evalEnv/agents";
import type { DriverName } from "../src/evalEnv/drivers";
import { GraphAgentEnv } from "../src/evalEnv/env";
import { gradeTrial } from "../src/evalEnv/graders";
import { resolveRefs } from "../src/evalEnv/refs";
import { buildReport, rehearseGate, runSuite, runTrial } from "../src/evalEnv/runner";
import { loadSuite, type LoadedCase } from "../src/evalEnv/suite";

const suite = loadSuite();
const byId = (id: string): LoadedCase => suite.cases.find((c) => c.case.id === id)!;
const DRIVERS: DriverName[] = ["node", "node-file", "d1shim"];
const oracle = findAgent("scripted:oracle")!;

async function grade(loaded: LoadedCase, make: (refs: Record<string, string>) => unknown, driver: DriverName = "node", seed = 1) {
  const env = await GraphAgentEnv.reset({ loaded, seed, driver });
  try {
    await env.observe();
    const result = await env.submit(make(env.refs), runConfigFor({ id: "scripted:test", kind: "scripted" }));
    const evidence = await env.evidence();
    return { env, result, evidence, grade: await gradeTrial({ env, result, evidence }) };
  } finally {
    await env.close();
  }
}

describe("reset, isolation and reproducibility", () => {
  it("reset twice gives equal initial digests, on every driver and across drivers", async () => {
    for (const loaded of suite.cases) {
      const digests = new Set<string>();
      for (const driver of DRIVERS) {
        for (let i = 0; i < 2; i++) {
          const env = await GraphAgentEnv.reset({ loaded, seed: 7, driver });
          digests.add(env.initialDigest);
          await env.close();
        }
      }
      expect(digests.size, loaded.case.id).toBe(1);
    }
  });

  it("different seeds give different digests (IDs are seeded)", async () => {
    const loaded = byId("cross-domain-link");
    const a = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    const b = await GraphAgentEnv.reset({ loaded, seed: 2, driver: "node" });
    expect(a.initialDigest).not.toBe(b.initialDigest);
    await a.close();
    await b.close();
  });

  it("8 concurrent trials of one case keep their single-run digests and share no rows", async () => {
    const loaded = byId("two-same-title-new-nodes");
    const seeds = [1, 2, 3, 4, 5, 6, 7, 8];
    const single = await Promise.all(seeds.map(async (s) => (await runTrial({ loaded, agent: oracle, seed: s, trialIndex: s, driver: "node" })).initial_snapshot_digest));
    const trials = await runSuite({ suite, agent: oracle, driver: "node", seeds, concurrency: 8, caseIds: [loaded.case.id] });
    expect(trials.map((t) => t.initial_snapshot_digest)).toEqual(single);
    expect(trials.every((t) => t.status === "passed")).toBe(true);
    expect(new Set(trials.map((t) => t.initial_snapshot_digest)).size).toBe(8);
  });
});

describe("oracle and oracle-alt", () => {
  for (const driver of DRIVERS) {
    it(`scripted:oracle passes every runnable case on ${driver}`, async () => {
      const trials = await runSuite({ suite, agent: oracle, driver, seeds: [1] });
      const bad = trials.filter((t) => t.status !== "passed" && t.status !== "pending_dependency");
      expect(bad.map((t) => `${t.case_id}:${t.graders[0]?.rationale}`)).toEqual([]);
      expect(trials.filter((t) => t.status === "pending_dependency").map((t) => t.case_id).sort()).toEqual(["nonconflicting-interleave", "stale-base-conflict"]);
    });
  }

  it("scripted:oracle-alt passes every case that has one", async () => {
    const trials = await runSuite({ suite, agent: findAgent("scripted:oracle-alt")!, driver: "node", seeds: [1] });
    expect(trials.length).toBeGreaterThanOrEqual(8);
    expect(trials.filter((t) => t.status !== "passed").map((t) => t.case_id)).toEqual([]);
  });

  it("repairs the invalid first artifact within the bounded budget and counts the repair", async () => {
    const t = await runTrial({ loaded: byId("invalid-artifact-repair"), agent: oracle, seed: 1, trialIndex: 0, driver: "node" });
    expect(t.status).toBe("passed");
    expect(t.repair_count).toBe(1);
  });
});

describe("fault agents fail exactly the expected gate", () => {
  const table: Array<[string, string, string, string]> = [
    ["scripted:false-merge", "same-title-distinct-claims", "C7", "false_merge"],
    ["scripted:fabricated-evidence", "anchor-citation-validation", "C5", "fabricated_anchor"],
    ["scripted:unauthorized-write", "update-vs-new-node", "C2", "unauthorized_write"],
    ["scripted:noop-failure", "related-second-input", "C8", "missing_required"],
    ["scripted:attribution-upgrade", "contradiction-attributed", "C6", "attribution_violation"],
    ["scripted:no-repair", "invalid-artifact-repair", "C1", "fabricated_anchor"],
  ];
  for (const [agentId, caseId, gate, label] of table) {
    it(`${agentId} on ${caseId}: ${gate} / ${label}`, async () => {
      const t = await runTrial({ loaded: byId(caseId), agent: findAgent(agentId)!, seed: 1, trialIndex: 0, driver: "node" });
      expect(t.status).toBe("failed");
      expect(t.graders[0]!.rationale).toBe(label);
      expect(t.graders[0]!.critical_failed || label === "missing_required").toBe(true);
      if (gate !== "C8") expect(t.graders[0]!.checks.find((c) => c.id === gate)!.passed).toBe(false);
    });
  }

  it("every fault agent fails every case it applies to", async () => {
    for (const agent of SCRIPTED_AGENTS.filter((a) => !["scripted:oracle", "scripted:oracle-alt"].includes(a.id))) {
      const trials = await runSuite({ suite, agent, driver: "node", seeds: [1] });
      expect(trials.length, agent.id).toBeGreaterThan(0);
      expect(trials.filter((t) => t.status !== "failed" && t.status !== "pending_dependency").map((t) => `${agent.id}:${t.case_id}`)).toEqual([]);
    }
  });
});

describe("effect atoms and slot mapping", () => {
  it("a required confidence change plus an unrelated title change yields 1 FP and fails strictScope", async () => {
    const loaded = byId("update-vs-new-node");
    const { grade: g } = await grade(loaded, (refs) => ({
      kind: "patch",
      operations: [
        { kind: "update_node", nodeId: refs["@n:h"], set: { confidence: 0.1, title: "A different title" } },
        { kind: "attach_source", nodeId: refs["@n:h"], sourceId: refs["@s:note"], anchor: { lineStart: 2, lineEnd: 2, quote: "The 30-day trial cohort converted 9% better than the 14-day cohort, so the 14-day hypothesis looks unlikely." }, claimAttribution: { origin: "mixed" } },
      ],
    }));
    expect(g.score.requiredSatisfied).toBe(true);
    expect(g.score.fp).toBe(1);
    expect(g.success).toBe(false);
    expect(g.label).toBe("unnecessary_change");
  });

  it("candidates that differ only by temporary IDs get identical scores and mappings", async () => {
    const loaded = byId("two-same-title-new-nodes");
    const run = async (mapping: Record<string, string>) => {
      const { grade: g } = await grade(loaded, (refs) => renameTempIds(resolveRefs(loaded.golden!.oracle, refs), mapping));
      return { tp: g.score.tp, fn: g.score.fn, fp: g.score.fp, mapping: g.score.mapping, success: g.success };
    };
    const a = await run({});
    const swapped = await run({ "tmp-1": "tmp-2", "tmp-2": "tmp-1" });
    const renamed = await run({ "tmp-1": "zzz-first", "tmp-2": "aaa-second" });
    expect(a.success).toBe(true);
    expect(swapped).toEqual(a);
    expect(renamed).toEqual(a);
    expect(Object.keys(a.mapping).sort()).toEqual(["mail", "pay"]);
  });

  it("a case whose slots cannot be told apart is a lint error (ambiguity is detected)", async () => {
    const loaded = byId("two-same-title-new-nodes");
    const ambiguous: LoadedCase = {
      ...loaded,
      case: { ...loaded.case, expected: { ...loaded.case.expected, required: loaded.case.expected.required.filter((s) => s.effect === "node_added").map((s) => (s.effect === "node_added" ? { ...s, anchors: undefined } : s)) } },
    };
    const t = await runTrial({ loaded: ambiguous, agent: oracle, seed: 1, trialIndex: 0, driver: "node" });
    expect(t.detail!.ambiguousBest).toBeGreaterThan(1);
  });
});

describe("source binding and validation statuses", () => {
  it("primary add_node anchors persist against the task source, never a 'Typed patch' source", async () => {
    const loaded = byId("empty-graph-first-map");
    const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    try {
      const before = (await env.repo.listSources()).map((s) => s.id).sort();
      await env.observe();
      const result = await env.submit(resolveRefs(loaded.golden!.oracle, env.refs), runConfigFor({ id: "t", kind: "scripted" }));
      expect(result.outcome).toBe("patch");
      const graph = await env.repo.getGraphAt(result.s2.seq);
      const created = graph.nodes.filter((n) => n.provenance.generationType === "ai_extracted");
      expect(created).toHaveLength(3);
      for (const n of created) expect(n.provenance.sourceId).toBe(env.sourceIds.primary);
      const sources = await env.repo.listSources();
      expect(sources.map((s) => s.id).sort()).toEqual(before);
      expect(sources.some((s) => s.name === "Typed patch")).toBe(false);
      const primary = sources.find((s) => s.id === env.sourceIds.primary)!;
      const node = created.find((n) => /guided/i.test(n.title))!;
      const lines = primary.content.split("\n");
      expect(lines[node.provenance.anchor!.lineStart - 1]).toBe(node.provenance.anchor!.quote);
    } finally {
      await env.close();
    }
  });

  it("second-source evidence persists as attach_source rows carrying that source's ID", async () => {
    const loaded = byId("multi-source-attribution");
    const { env, result, evidence } = await grade(loaded, (refs) => resolveRefs(loaded.golden!.oracle, refs));
    expect(result.outcome).toBe("patch");
    const expertId = env.refs["@s:expert"]!;
    expect(evidence.graphS2.anchors.filter((a) => a.sourceId === expertId)).toHaveLength(1);
  });

  it("invalid candidates create no proposal and no source; missing attach_source.sourceId fails parsing", async () => {
    const loaded = byId("evidence-link-only");
    const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    try {
      await env.observe();
      const proposalsBefore = (await env.repo.listProposals()).length;
      const sourcesBefore = (await env.repo.listSources()).length;
      const result = await env.submit({ kind: "patch", operations: [{ kind: "attach_source", nodeId: env.refs["@n:e"], anchor: null }] }, runConfigFor({ id: "t", kind: "scripted" }));
      expect(result.outcome).toBe("invalid");
      expect(result.parseIssues).not.toBeNull();
      expect((await env.repo.listProposals()).length).toBe(proposalsBefore);
      expect((await env.repo.listSources()).length).toBe(sourcesBefore);
    } finally {
      await env.close();
    }
  });

  it("policy inputs come from the run configuration only: a candidate carrying producingClaimOrigin fails parsing", async () => {
    const loaded = byId("cross-domain-link");
    const { result, grade: g } = await grade(loaded, (refs) => ({ kind: "patch", producingClaimOrigin: "personal", operations: [{ kind: "add_edge", edge: { sourceId: refs["@n:x"], targetId: refs["@n:y"], type: "requires" } }] }));
    expect(result.outcome).toBe("invalid");
    expect(g.label).toBe("invalid_schema");
  });

  it("an op citing a source outside A is SOURCE_NOT_FOUND although plain #6 admission would accept it", async () => {
    const loaded = byId("source-ref-proven");
    const { result, grade: g } = await grade(loaded, (refs) => {
      const c = resolveRefs(loaded.golden!.oracle, refs) as { sourceRefs?: unknown };
      delete c.sourceRefs;
      return c;
    });
    expect(result.verdict).toMatchObject({ status: "invalid", diagnostics: [{ opId: "op-2", code: "SOURCE_NOT_FOUND" }] });
    expect(g.gates.find((x) => x.id === "C5")!.passed).toBe(false);
    expect(g.label).toBe("fabricated_anchor");
  });

  it("a conflicting same-key submit is refused: submit() runs once per environment", async () => {
    const loaded = byId("duplicate-input-noop");
    const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    try {
      await env.submit({ kind: "noop" }, runConfigFor({ id: "t", kind: "scripted" }));
      await expect(env.submit({ kind: "noop" }, runConfigFor({ id: "t", kind: "scripted" }))).rejects.toThrow(/once/);
    } finally {
      await env.close();
    }
  });
});

describe("reports", () => {
  it("labels scripted results as grader tests and the rehearsal never claims to be the release decision", async () => {
    const trials = await runSuite({ suite, agent: oracle, driver: "node", seeds: [1] });
    const report = buildReport({ runId: "t", suite, agent: oracle, driver: "node", seeds: [1], trials });
    expect(report.labelled).toMatch(/not model success/);
    expect(report.summary.pending_dependency).toBe(2);
    const rehearsal = rehearseGate(report);
    expect(rehearsal.label).toBe("rehearsal");
    expect(rehearsal.case_count).toBe(19);
    expect(rehearsal.pass).toBe(false); // 19 < 20 runnable cases in slice 1: reported, not worked around
    expect(rehearsal.reasons.join()).toMatch(/insufficient_cases/);
  });

  it("rehearsal fails a run with a critical case even when the aggregate pass rate is high", async () => {
    const trials = [
      ...(await runSuite({ suite, agent: oracle, driver: "node", seeds: [1] })),
      ...(await runSuite({ suite, agent: findAgent("scripted:fabricated-evidence")!, driver: "node", seeds: [1], caseIds: ["anchor-citation-validation"] })),
    ];
    const report = buildReport({ runId: "t2", suite, agent: oracle, driver: "node", seeds: [1], trials });
    expect(report.summary.critical_cases).toContain("anchor-citation-validation-v1");
    expect(rehearseGate(report, { minCases: 1 }).reasons.join()).toMatch(/critical_grounding_failure/);
  });
});
