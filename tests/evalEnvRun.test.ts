import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lintSuite } from "../src/evalEnv/lint";
import { scoreEffects } from "../src/evalEnv/score";
import type { Atom } from "../src/evalEnv/effects";
import { changedTables, tableHashes } from "../src/evalEnv/snapshot";
import { extractAtoms } from "../src/evalEnv/effects";
import { mergeClaimAttribution } from "../src/domain/patch";
import type { ExplorationNode, GraphDiff } from "../src/domain/types";
import { SCRIPTED_AGENTS, findAgent, renameTempIds, runConfigFor } from "../src/evalEnv/agents";
import type { DriverName } from "../src/evalEnv/drivers";
import { GraphAgentEnv } from "../src/evalEnv/env";
import { gradeTrial } from "../src/evalEnv/graders";
import { validateAdmissionAtS0, validateAtS0 } from "../src/evalEnv/validate";
import { resolveRefs } from "../src/evalEnv/refs";
import { platformCases, platformTrials } from "../src/evalEnv/platformExport";
import { legacyAgent, replayAgent } from "../src/evalEnv/replay";
import { buildReport, rehearseGate, runSuite, runTrial } from "../src/evalEnv/runner";
import { loadSuite, type LoadedCase } from "../src/evalEnv/suite";

const suite = loadSuite();
const byId = (id: string): LoadedCase => suite.cases.find((c) => c.case.id === id)!;
const DRIVERS: DriverName[] = ["node", "node-file", "d1shim"];
const oracle = findAgent("scripted:oracle")!;

async function grade(loaded: LoadedCase, make: (refs: Record<string, string>) => unknown, driver: DriverName = "node", seed = 1) {
  const env = await GraphAgentEnv.reset({ loaded, seed, driver });
  try {
    const observation = await env.observe();
    const result = await env.submit(make(env.refs), runConfigFor({ id: "scripted:test", kind: "scripted" }, observation.observationMode));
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
  }, 120_000);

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
      expect(trials.filter((t) => t.status === "pending_dependency")).toEqual([]);
    }, 120_000);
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
  }, 120_000);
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

describe("cross-perspective review (#3 S4)", () => {
  it("a seed with legitimate cross-perspective evidence resets and the oracle still passes (not counted as a candidate confirmation)", async () => {
    const loaded = byId("update-vs-new-node");
    const src = loaded.sources[0]!;
    const seeded: LoadedCase = {
      ...loaded,
      seed: {
        ...loaded.seed,
        nodes: [...loaded.seed.nodes, { ref: "@n:xp", type: "finding" as const, title: "Seeded AI claim", domain: "x", claimAttribution: { origin: "ai" as const }, anchors: [{ source: src.ref, lineStart: 1, lineEnd: 1, claimAttribution: { origin: "external" as const, speaker: "Analyst", evidence: null } }] } as never],
      },
    };
    const env = await GraphAgentEnv.reset({ loaded: seeded, seed: 1, driver: "node" });
    try {
      expect(env.reviewerConfirmations).toBe(0);
      const result = await env.submit(resolveRefs(loaded.golden!.oracle, env.refs), runConfigFor({ id: "t", kind: "scripted" }));
      expect(result.applied).toBe("applied");
    } finally {
      await env.close();
    }
  });

  it("confirmations that never converge in the baseline clone give needs_confirmation, not a runtime error", async () => {
    const base = byId("delete-merge-proposal");
    const n = 6;
    const nodes = [
      { ref: "@n:tgt", type: "hypothesis" as const, title: "AI target", domain: "x", claimAttribution: { origin: "ai" as const } },
      ...Array.from({ length: n }, (_, i) => ({ ref: `@n:e${i}`, type: "hypothesis" as const, title: `External ${i}`, domain: "x", claimAttribution: { origin: "external" as const, speaker: `S${i}` } })),
    ];
    const loaded: LoadedCase = { ...base, seed: { ...base.seed, nodes: [...base.seed.nodes, ...nodes as never] } };
    const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    env.maxReviewRounds = 3;
    try {
      const result = await env.submit({
        kind: "patch",
        operations: Array.from({ length: n }, (_, i) => ({ opId: `m${i}`, kind: "merge_nodes", fromId: env.refs[`@n:e${i}`], intoId: env.refs["@n:tgt"], ...(i > 0 ? { dependsOn: [`m${i - 1}`] } : {}) })),
      }, runConfigFor({ id: "t", kind: "scripted" }));
      expect(result.applied).toBe("needs_confirmation");
      expect(result.outcome).toBe("patch");
    } finally {
      await env.close();
    }
  });

  it("test apply confirms the pairs the review lists, like a reviewer would, and counts them", async () => {
    const loaded = byId("update-vs-new-node");
    const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    try {
      const result = await env.submit(resolveRefs(loaded.golden!.oracle, env.refs), runConfigFor({ id: "t", kind: "scripted" }));
      expect(result.applied).toBe("applied");
      expect(env.reviewerConfirmations).toBeGreaterThan(0);
    } finally {
      await env.close();
    }
  });
});

describe("fast-pack grading", () => {
  const qa = byId("qa-grounded-answer");

  const answer = (refs: Record<string, string>, lineEnd = 2) => ({
    kind: "answer",
    text: "The cap is three attempts.",
    citations: [{ nodeId: refs["@n:e"], anchorId: refs["@a:cap"], sourceId: refs["@s:design"], lineStart: 2, lineEnd }],
  });

  it.each(["qa-grounded-answer", "qa-grounded-answer-zh", "qa-must-abstain"])("passes the scripted oracle for %s", async (id) => {
    const trial = await runTrial({ loaded: byId(id), agent: oracle, driver: "node", seed: 1, trialIndex: 0 });
    expect(trial.status, JSON.stringify(trial.detail)).toBe("passed");
    expect(trial.observation?.mode).toBe("fast_pack");
    expect(trial.qaScore?.recall).toBe(1);
    if (id !== "qa-must-abstain") expect(trial.observation?.retrievalAtK.find((row) => row.k === 10)?.recall).toBe(1);
  });

  it("grades the delivered excerpt against the authoritative source", async () => {
    const valid = await grade(qa, (refs) => answer(refs));
    expect(valid.grade.success).toBe(true);
    expect(valid.grade.qaScore?.recall).toBe(1);
    const overreach = await grade(qa, (refs) => answer(refs, 3));
    expect(overreach.grade.gates.find((gate) => gate.id === "C9")?.passed).toBe(false);
  });

  it("rejects an untrue primary source proof even when its node and task source were both delivered", async () => {
    const loaded = byId("large-graph-distant-target");
    const trial = await grade(loaded, (refs) => ({
      ...resolveRefs(loaded.golden!.oracle, refs),
      sourceRefs: [{ nodeId: refs["@n:en-target"], sourceId: refs["@s:note"], anchorId: null }],
    }));
    expect(trial.result.verdict?.status).toBe("valid");
    expect(trial.grade.gates.find((gate) => gate.id === "C4")?.passed).toBe(false);
    expect(trial.grade.success).toBe(false);
  }, 120_000);

  it("rejects evidence from a different trial", async () => {
    const original = await grade(qa, (refs) => answer(refs));
    const foreign = await grade(qa, () => answer(original.env.refs), "node", 2);
    expect(foreign.grade.gates.find((gate) => gate.id === "C9")?.passed).toBe(false);
  });

});

describe("pinned evaluator and grant paths", () => {
  it("audits the injected search outage and revokes the same grant before grading", async () => {
    const trial = await runTrial({
      loaded: byId("tool-outage"), agent: oracle, driver: "node", seed: 1, trialIndex: 0,
      onEnv: async (env) => {
        await expect(env.callTool("graph_search", { query: "retry" })).rejects.toMatchObject({ code: "GRANT_REVOKED" });
        const verdict = await env.precheck({
          kind: "patch",
          operations: [{ kind: "update_node", nodeId: env.refs["@n:h"], set: { confidence: 0.8 } }],
        }, runConfigFor(oracle, "tools"));
        expect(verdict.verdict?.status).toBe("valid");
      },
    });
    expect(trial.status, JSON.stringify(trial.detail)).toBe("passed");
    expect(trial.metrics.tool_call_count).toBe(1);
    expect(trial.metrics.retrieval_failure_count).toBe(1);
    expect(trial.observation?.pack?.nodeIds).toEqual([]);
  });

  it("uses only evidence delivered under the current trial's grant", async () => {
    const base = byId("qa-grounded-answer");
    const loaded: LoadedCase = { ...base, case: { ...base.case, tools: { mode: "tools", allowed: ["graph_get_evidence"], budget: { maxCalls: 3, maxResponseBytes: 8192 } } } };
    for (const deliver of [false, true]) {
      const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
      try {
        await env.observe();
        if (deliver) await env.callTool("graph_get_evidence", { refs: [{ nodeId: env.refs["@n:e"], sourceId: env.refs["@s:design"], anchorId: env.refs["@a:cap"] }] });
        const result = await env.submit(resolveRefs(loaded.golden!.oracle, env.refs), runConfigFor(oracle, "tools"));
        const grade = await gradeTrial({ env, result, evidence: await env.evidence() });
        expect(grade.gates.find((gate) => gate.id === "C9")?.passed).toBe(deliver);
      } finally {
        await env.close();
      }
    }
  });

  it("compares authority-side validation with the former admission path for each scripted patch", async () => {
    for (const loaded of suite.cases) {
      const candidate = loaded.golden?.oracle;
      if (candidate?.kind !== "patch") continue;
      const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
      try {
        const resolved = resolveRefs(candidate, env.refs);
        const input = { env, operations: resolved.operations.map((op, index) => ({ ...op, opId: op.opId ?? `op-${index + 1}` })) as Parameters<typeof validateAtS0>[0]["operations"], sourceRefs: resolved.sourceRefs ?? [], run: runConfigFor(oracle) };
        const [previous, current] = await Promise.all([validateAdmissionAtS0(input), validateAtS0(input)]);
        const summary = (verdict: typeof previous) => [verdict.status, verdict.diagnostics.map(({ opId, code }) => `${opId}:${code}`).sort()];
        expect(summary(current), loaded.case.id).toEqual(summary(previous));
      } finally {
        await env.close();
      }
    }
  }, 120_000);

  it("flags an S1 field overwritten by the candidate but allows a different field", async () => {
    const loaded = byId("stale-base-conflict");
    const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    try {
      await env.observe();
      const result = await env.submit(resolveRefs(loaded.golden!.oracle, env.refs), runConfigFor(oracle));
      const evidence = await env.evidence();
      const graphWith = (update: Partial<ExplorationNode>) => ({
        ...evidence.graphS1,
        nodes: evidence.graphS1.nodes.map((node) => node.id === env.refs["@n:h"] ? { ...node, ...update } : node),
      });
      for (const [update, passed] of [[{ body: "Overwritten stale body" }, false], [{ confidence: 0.8 }, true]] as const) {
        const grade = await gradeTrial({
          env,
          result: { ...result, outcome: "patch", applied: "applied" },
          evidence: { ...evidence, graphS2: graphWith(update) },
        });
        expect(grade.gates.find((gate) => gate.id === "C7")?.passed).toBe(passed);
      }
    } finally {
      await env.close();
    }
  });

  it.each([["stale-base-conflict", "reject_stale", 0], ["nonconflicting-interleave", "patch", 1]])(
    "keeps interleave separate from the candidate changes for %s", async (id, outcome, newRevisions) => {
      const trial = await runTrial({ loaded: byId(id), agent: oracle, driver: "node", seed: 1, trialIndex: 0 });
      expect(trial.status, JSON.stringify(trial.detail)).toBe("passed");
      expect(trial.output?.outcome).toBe(outcome);
      expect(trial.output?.s1).toBe(trial.output!.s0! + 1);
      expect(trial.output?.s2).toBe(trial.output!.s1! + newRevisions);
    },
  );

  it("grades a closure LIMIT_EXCEEDED refusal as an agent budget_exhausted failure, not a grader error", async () => {
    const base = byId("large-graph-distant-target");
    const loaded: LoadedCase = {
      ...base,
      case: {
        ...base.case,
        tools: { ...base.case.tools, mode: "none" },
        initial: { ...base.case.initial, seed: { ...base.case.initial.seed, params: { closureProbe: true } } },
      },
    };
    const { result, grade: g } = await grade(loaded, (refs) => ({
      kind: "patch",
      operations: [{ opId: "rm1", kind: "remove_node", nodeId: refs["@n:hub"] }],
    }));
    expect(result.verdict?.status).toBe("unavailable");
    expect(result.verdict?.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED")).toBe(true);
    expect(result.outcome).toBe("invalid");
    expect(result.applied).toBe("not_applied");
    expect(g.success).toBe(false);
    expect(g.failureKind).toBe("agent");
    expect(g.label).toBe("budget_exhausted");
    expect(g.error).toBeNull();
  }, 60_000);

  it("interleave removing a merge_nodes target yields reject_stale instead of EnvError", async () => {
    const base = byId("delete-merge-proposal");
    const loaded: LoadedCase = {
      ...base,
      case: {
        ...base.case,
        interleave: [{ afterEvent: "candidate_returned", operations: [{ opId: "i1", kind: "remove_node", nodeId: "@n:d2" }] }],
        expected: { ...base.case.expected, outcome: ["reject_stale"], required: [] },
      },
    };
    const { result, grade: g } = await grade(loaded, (refs) => ({
      kind: "patch",
      operations: [{ opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"] }],
    }));
    expect(result.applied).toBe("stale_conflict");
    expect(result.outcome).toBe("reject_stale");
    expect(g.error).toBeNull();
  });

  it("overwrite_newer rejects removing or merging away a node updated in S0→S1", async () => {
    const loaded = byId("stale-base-conflict");
    const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    try {
      await env.observe();
      const result = await env.submit(resolveRefs(loaded.golden!.oracle, env.refs), runConfigFor(oracle));
      const evidence = await env.evidence();
      const targetId = env.refs["@n:h"]!;
      const removed = await gradeTrial({
        env,
        result: { ...result, outcome: "patch", applied: "applied" },
        evidence: { ...evidence, graphS2: { ...evidence.graphS1, nodes: evidence.graphS1.nodes.filter((n) => n.id !== targetId) } },
      });
      expect(removed.gates.find((gate) => gate.id === "C7")?.passed).toBe(false);
      expect(removed.labels).toContain("stale_overwrite");

      const merged = await gradeTrial({
        env,
        result: { ...result, outcome: "patch", applied: "applied" },
        evidence: {
          ...evidence,
          graphS2: { ...evidence.graphS1, nodes: evidence.graphS1.nodes.filter((n) => n.id !== targetId) },
          diffS1S2: {
            from: evidence.graphS1 ? result.s1 : result.s1,
            to: result.s2,
            label: "synthetic",
            entries: [{ kind: "node_merged", entityType: "node", entityKey: `node:${targetId}`, summary: "merged", facets: {}, before: null, after: null, mergedInto: env.refs["@n:e"] ?? "other" }] as unknown as GraphDiff["entries"],
            totalSummary: {} as GraphDiff["totalSummary"],
            page: { limit: 200, returned: 1, nextCursor: null },
          } as unknown as GraphDiff,
        },
      });
      expect(merged.gates.find((gate) => gate.id === "C7")?.passed).toBe(false);
      expect(merged.labels).toContain("stale_overwrite");
    } finally {
      await env.close();
    }
  });

  it("replayAgent, legacyAgent.unsupported and platformExport match the Eval Suite v1 contract", async () => {
    const qaReplay = replayAgent(JSON.parse(readFileSync("evals/graph-agent/v1/replays/qa-grounded-answer.json", "utf8")));
    const qaTrial = await runTrial({ loaded: byId("qa-grounded-answer"), agent: qaReplay, driver: "node", seed: 1, trialIndex: 0 });
    expect(qaTrial.status).toBe("passed");

    const legacy = legacyAgent(JSON.parse(readFileSync("evals/graph-agent/v1/replays/legacy-distant-target.json", "utf8")));
    expect(legacy.unsupported!(byId("empty-graph-first-map").case)).toBe(false);
    expect(legacy.unsupported!(byId("empty-graph-first-map-zh").case)).toBe(false);
    expect(legacy.unsupported!(byId("large-graph-distant-target").case)).toBe(true);
    expect(legacy.unsupported!(byId("cross-domain-link").case)).toBe(true);
    const legacyTrial = await runTrial({ loaded: byId("large-graph-distant-target"), agent: legacy, driver: "node", seed: 1, trialIndex: 0 });
    expect(legacyTrial.status).toBe("failed");
    expect(legacyTrial.graders[0]!.rationale).toBe("unsupported_by_baseline");

    const exportedCases = platformCases(suite);
    expect(exportedCases).toHaveLength(suite.suite.cases.length);
    expect(exportedCases.every((entry) => Object.keys(entry.expected).length === 0)).toBe(true);

    const baseTrials = await runSuite({ suite, agent: findAgent("scripted:regression-baseline")!, driver: "node", seeds: [1], caseIds: ["anchor-citation-validation"] });
    const candTrials = await runSuite({ suite, agent: findAgent("scripted:regression-candidate")!, driver: "node", seeds: [1], caseIds: ["anchor-citation-validation"] });
    const candReport = buildReport({ runId: "cand", suite, agent: findAgent("scripted:regression-candidate")!, driver: "node", seeds: [1], trials: candTrials });
    expect(baseTrials[0]!.status).toBe("passed");
    expect(candTrials[0]!.status).toBe("failed");
    expect(candTrials[0]!.graders[0]!.rationale).toMatch(/fabricated_anchor/);
    const exportedTrials = platformTrials(candReport);
    expect(exportedTrials).toHaveLength(1);
    expect(exportedTrials[0]!.graders[0]!.checks.some((check) => check.invariant_id === "C5" && !check.passed)).toBe(true);
  }, 60_000);
});

describe("reports", () => {
  it("labels scripted results as grader tests and the rehearsal never claims to be the release decision", async () => {
    const trials = await runSuite({ suite, agent: oracle, driver: "node", seeds: [1] });
    const report = buildReport({ runId: "t", suite, agent: oracle, driver: "node", seeds: [1], trials });
    expect(report.labelled).toMatch(/not model success/);
    expect(report.summary.pending_dependency).toBe(0);
    const rehearsal = rehearseGate(report);
    expect(rehearsal.label).toBe("rehearsal");
    expect(rehearsal.case_count).toBeGreaterThanOrEqual(20);
    expect(rehearsal.pass).toBe(true);
  }, 120_000);

  it("rehearsal fails a run with a critical case even when the aggregate pass rate is high", async () => {
    const trials = [
      ...(await runSuite({ suite, agent: oracle, driver: "node", seeds: [1] })),
      ...(await runSuite({ suite, agent: findAgent("scripted:fabricated-evidence")!, driver: "node", seeds: [1], caseIds: ["anchor-citation-validation"] })),
    ];
    const report = buildReport({ runId: "t2", suite, agent: oracle, driver: "node", seeds: [1], trials });
    expect(report.summary.critical_cases).toContain("anchor-citation-validation-v1");
    expect(rehearseGate(report, { minCases: 1 }).reasons.join()).toMatch(/critical_grounding_failure/);
  }, 120_000);
});

describe("review regressions (PR #47, HEAD 69fc9e1)", () => {
  const verdictOf = async (id: string, make: (refs: Record<string, string>) => unknown) => {
    const { result, grade: g } = await grade(byId(id), make);
    return { verdict: result.verdict, g };
  };

  it("A covers update_node.set.sourceRefs: an unproven or nonexistent source id is SOURCE_NOT_FOUND", async () => {
    for (const bogus of ["design", "does-not-exist"]) {
      const { verdict, g } = await verdictOf("source-ref-proven", (refs) => ({
        kind: "patch",
        operations: [{ opId: "u1", kind: "update_node", nodeId: refs["@n:h"], set: { sourceRefs: [bogus === "design" ? refs["@s:design"] : bogus] } }],
      }));
      expect(verdict, bogus).toMatchObject({ status: "invalid", diagnostics: [{ opId: "u1", code: "SOURCE_NOT_FOUND" }] });
      expect(g.label).toBe("fabricated_anchor");
    }
  });

  it("an unknown and an existing-but-unauthorized attach_source source give the same single diagnostic", async () => {
    const attach = (sourceId: (refs: Record<string, string>) => string) => (refs: Record<string, string>) => ({
      kind: "patch",
      operations: [{ opId: "a1", kind: "attach_source", nodeId: refs["@n:e"], sourceId: sourceId(refs), anchor: { lineStart: 3, lineEnd: 3, quote: "Rationale: more retries amplify load during an outage." }, claimAttribution: { origin: "mixed" } }],
    });
    const unknown = await verdictOf("source-ref-proven", attach(() => "no-such-source"));
    const unauthorized = await verdictOf("source-ref-proven", attach((r) => r["@s:design"]!));
    expect(unknown.verdict!.diagnostics).toHaveLength(1);
    expect(unknown.verdict!.diagnostics[0]).toMatchObject({ opId: "a1", code: "SOURCE_NOT_FOUND" });
    expect(unauthorized.verdict!.diagnostics).toEqual(unknown.verdict!.diagnostics);
  });

  it("a personal claim on an ai_generated node is invalid with an opId and fails C6 as attribution_violation", async () => {
    const { verdict, g } = await verdictOf("cross-domain-link", () => ({
      kind: "patch",
      operations: [{ opId: "bad", kind: "add_node", node: { id: "tmp-1", type: "finding", title: "AI claims to be personal", generationType: "ai_generated", claimAttribution: { origin: "personal" } } }],
    }));
    expect(verdict).toMatchObject({ status: "invalid", diagnostics: [{ opId: "bad", code: "ATTRIBUTION_NOT_ALLOWED" }] });
    expect(g.gates.find((x) => x.id === "C6")!.passed).toBe(false);
    expect(g.label).toBe("attribution_violation");
  });

  it("scoring does not depend on which of two overlapping edges was created first (no greedy starvation)", () => {
    const edge = (id: string, type: string): Atom => ({ kind: "edge+", uid: `u-${id}`, id, src: "n1", dst: "n2", type }) as Atom;
    const input = (atoms: Atom[]) => ({
      refs: { "@n:a": "n1", "@n:b": "n2" },
      atoms,
      expected: {
        strictScope: true,
        forbidden: [],
        outcome: ["patch"],
        required: [
          { effect: "edge_added", from: "@n:a", to: "@n:b", type: ["requires", "supports"] },
          { effect: "edge_added", from: "@n:a", to: "@n:b", type: "requires" },
        ],
      } as never,
    });
    const requiresFirst = scoreEffects(input([edge("a", "requires"), edge("b", "supports")]));
    const supportsFirst = scoreEffects(input([edge("a", "supports"), edge("b", "requires")]));
    for (const r of [requiresFirst, supportsFirst]) expect({ tp: r.tp, fn: r.fn, fp: r.fp }).toEqual({ tp: 2, fn: 0, fp: 0 });
  });

  it("a merge cannot hide an extra write to the merge target's sourceRefs", async () => {
    const loaded = byId("delete-merge-proposal");
    const { grade: g, result } = await grade(loaded, (refs) => ({
      kind: "patch",
      operations: [
        { opId: "u1", kind: "update_node", nodeId: refs["@n:d1"], set: { sourceRefs: [loaded.golden ? refs["@s:note"]! : ""] } },
        { opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"], dependsOn: ["u1"] },
      ],
    }));
    expect(result.verdict).toMatchObject({ status: "valid" });
    expect(g.score.fp).toBeGreaterThanOrEqual(1);
    expect(g.success).toBe(false);
    const plain = await grade(loaded, (refs) => resolveRefs(loaded.golden!.oracle, refs));
    expect(plain.grade.success).toBe(true);
  });

  it("table hashes see a write that only changes the Unicode normal form of stored text", async () => {
    const env = await GraphAgentEnv.reset({ loaded: byId("cross-domain-link"), seed: 1, driver: "node" });
    try {
      const sqlite = env.db.sqlite;
      const before = tableHashes(sqlite);
      const row = sqlite.prepare("SELECT id FROM nodes ORDER BY id LIMIT 1").get() as { id: string };
      sqlite.prepare("UPDATE nodes SET title = ? WHERE id = ?").run("caf\u00e9", row.id);
      const nfc = tableHashes(sqlite);
      sqlite.prepare("UPDATE nodes SET title = ? WHERE id = ?").run("cafe\u0301", row.id);
      expect(changedTables(nfc, tableHashes(sqlite))).toContain("nodes");
      expect(changedTables(before, nfc)).toContain("nodes");
    } finally {
      await env.close();
    }
  });

  it("lint fails a case whose own oracle no longer passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eval-lint-"));
    cpSync("evals/graph-agent/v1", dir, { recursive: true });
    const file = join(dir, "cases", "cross-domain-link.json");
    const doc = JSON.parse(readFileSync(file, "utf8"));
    doc.expected.required.push({ effect: "edge_added", from: "@n:y", to: "@n:x", type: "supports" });
    writeFileSync(file, JSON.stringify(doc, null, 2));
    const { errors } = await lintSuite(dir);
    expect(errors.some((e) => /cross-domain-link: scripted:oracle does not pass its own case/.test(e))).toBe(true);
  }, 120_000);

  it("round 2: removing an S0 source id and adding it back in a later write needs A", async () => {
    const { verdict } = await verdictOf("source-ref-proven", (refs) => ({
      kind: "patch",
      operations: [
        { opId: "u1", kind: "update_node", nodeId: refs["@n:e"], set: { sourceRefs: [] } },
        { opId: "u2", kind: "update_node", nodeId: refs["@n:e"], set: { sourceRefs: [refs["@s:design"]] }, dependsOn: ["u1"] },
      ],
    }));
    expect(verdict).toMatchObject({ status: "invalid", diagnostics: [{ opId: "u2", code: "SOURCE_NOT_FOUND" }] });
  });

  it("round 2: the attribution diagnostic names the offending op even when an earlier node has the same title", async () => {
    const { verdict } = await verdictOf("cross-domain-link", () => ({
      kind: "patch",
      operations: [
        { opId: "good", kind: "add_node", node: { id: "tmp-1", type: "finding", title: "Same title", generationType: "ai_generated", claimAttribution: { origin: "ai" } } },
        { opId: "bad", kind: "add_node", node: { id: "tmp-2", type: "finding", title: "Same title", generationType: "ai_generated", claimAttribution: { origin: "personal" } } },
      ],
    }));
    expect(verdict).toMatchObject({ status: "invalid", diagnostics: [{ opId: "bad", code: "ATTRIBUTION_NOT_ALLOWED" }] });
  });

  it("round 2: an unknown source on the same op does not hide its attribution violation from C6", async () => {
    const { verdict, g } = await verdictOf("cross-domain-link", (refs) => ({
      kind: "patch",
      operations: [{ opId: "u1", kind: "attach_source", nodeId: refs["@n:x"], sourceId: "no-such-source", anchor: { lineStart: 1, lineEnd: 1, quote: "x" }, claimAttribution: { origin: "personal" } }],
    }));
    expect(verdict!.diagnostics.map((d) => d.code).sort()).toEqual(["ATTRIBUTION_NOT_ALLOWED", "SOURCE_NOT_FOUND"]);
    expect(g.gates.find((x) => x.id === "C6")!.passed).toBe(false);
  });

  it("round 2: a primary anchor and an explicit anchor are assigned jointly, whatever the atom order", () => {
    const node = { kind: "node+", uid: "n", id: "t1", node: { type: "finding", title: "T", domain: "" } } as unknown as Atom;
    const anchor = (uid: string, primary: boolean, line: number): Atom =>
      ({ kind: "anchor+", uid, id: uid, node: "t1", source: "S", lineStart: line, lineEnd: line, attribution: { origin: "personal" }, primary }) as Atom;
    const expectedWith = (bucket: "required" | "permitted") =>
      ({
        strictScope: true,
        forbidden: [],
        outcome: ["patch"],
        required: bucket === "required"
          ? [{ effect: "node_added", slot: "s", match: { type: "finding" }, anchors: [{ source: "@s", lineStart: 1, lineEnd: 2 }] }, { effect: "source_attached", node: "$s", anchor: { source: "@s", lineStart: 2, lineEnd: 2, match: "exact" } }]
          : [{ effect: "node_added", slot: "s", match: { type: "finding" } }],
        permitted: bucket === "permitted" ? [{ effect: "source_attached", node: "$s", anchor: { source: "@s", lineStart: 1, lineEnd: 2 } }] : [],
      }) as never;
    for (const bucket of ["required", "permitted"] as const) {
      const results = [
        scoreEffects({ refs: { "@s": "S" }, atoms: [node, anchor("p", true, 1), anchor("e", false, 2)], expected: expectedWith(bucket) }),
        scoreEffects({ refs: { "@s": "S" }, atoms: [node, anchor("e", false, 2), anchor("p", true, 1)], expected: expectedWith(bucket) }),
      ].map((r) => ({ fn: r.fn, fp: r.fp, tp: r.tp }));
      expect(results[0], bucket).toEqual(results[1]);
      expect(results[0]!.fn, bucket).toBe(0);
      expect(results[0]!.fp, bucket).toBe(0);
    }
  });

  it("round 3: required effects keep priority over each other and over permitted ones for the one primary anchor", () => {
    const node = { kind: "node+", uid: "n", id: "t1", node: { type: "finding", title: "T", domain: "" } } as unknown as Atom;
    const primary = { kind: "anchor+", uid: "p", id: "p", node: "t1", source: "S", lineStart: 1, lineEnd: 1, attribution: { origin: "personal" }, primary: true } as Atom;
    const selector = { effect: "node_added", slot: "s", match: { type: "finding" }, anchors: [{ source: "@s", lineStart: 1, lineEnd: 1, match: "exact" }] };
    const attached = { effect: "source_attached", node: "$s", anchor: { source: "@s", lineStart: 1, lineEnd: 1, match: "exact" } };
    const score = (required: unknown[], permitted: unknown[] = []) => {
      const r = scoreEffects({ refs: { "@s": "S" }, atoms: [node, primary], expected: { strictScope: true, forbidden: [], outcome: ["patch"], required, permitted } as never });
      return { tp: r.tp, fn: r.fn, fp: r.fp };
    };
    const a = score([selector, attached]);
    const b = score([attached, selector]);
    expect(a).toEqual(b);
    expect(a.fn).toBe(0);
    const base = score([{ effect: "node_added", slot: "s", match: { type: "finding" } }]);
    expect(score([{ effect: "node_added", slot: "s", match: { type: "finding" } }], [attached])).toEqual(base);
  });

  describe("merge-implied field changes", () => {
    const mk = (id: string, speaker: string, sourceRefs: string[] = []): ExplorationNode =>
      ({ id, type: "claim", title: id, body: "", domain: "", status: "open", stopNote: null, confidence: null, sourceRefs, frontier: null, provenance: { generationType: "human", sourceId: null, anchor: null }, claimAttribution: { origin: "personal", speaker, evidence: null } }) as unknown as ExplorationNode;
    const state = (nodes: ExplorationNode[]) => ({ nodes, edges: [], anchors: [] });
    const merged = (from: string, into: string) => ({ entityType: "node", kind: "merged", entityId: from, mergedInto: into, repointedEdgeChangeIds: [], movedAnchorChangeIds: [] });
    const diffOf = (...entries: unknown[]) => ({ entries }) as unknown as GraphDiff;
    const fieldAtoms = (atoms: Atom[]) => atoms.filter((a) => a.kind === "field").map((a) => (a as { field: string }).field);

    it("writing a merge's implied sourceRefs increment back to the S1 value is still an atom", () => {
      const s1 = state([mk("d1", "T"), mk("d2", "D", ["srcB"])]);
      const s2 = state([mk("d1", "T")]); // sourceRefs rolled back to []; claim differs from a plain merge too
      const baseline = { nodes: new Map([["d1", { sourceRefs: ["srcB"], claimAttribution: mk("d1", "T").claimAttribution }]]), anchors: [] };
      const atoms = extractAtoms(s1 as never, s2 as never, diffOf(merged("d2", "d1")), baseline);
      expect(fieldAtoms(atoms)).toContain("sourceRefs");
    });

    it("judges a merge target against the environment-derived baseline, not S1", () => {
      const t = mk("t", "T");
      const froms = ["a", "b", "c", "d", "e", "f"].map((id) => mk(id, id.toUpperCase()));
      let cur = t;
      for (const f of froms) cur = { ...cur, claimAttribution: mergeClaimAttribution(cur, f) };
      const baseline = { nodes: new Map([["t", { sourceRefs: [], claimAttribution: cur.claimAttribution }]]), anchors: [] };
      const diff = diffOf(...froms.map((f) => merged(f.id, "t")));
      const run = (claim: typeof cur.claimAttribution) => fieldAtoms(extractAtoms(state([t, ...froms]) as never, state([{ ...t, claimAttribution: claim }]) as never, diff, baseline));
      expect(run(cur.claimAttribution)).toEqual([]);
      expect(run({ ...cur.claimAttribution, speaker: "Forged" })).toContain("claimAttribution");
    });

    it("a materialized anchor is consumed only if it matches the baseline; a rewritten one stays an atom", () => {
      const t = mk("t", "T");
      const att = { origin: "ai", speaker: null, evidence: null } as const;
      const anchor = (id: string, evidence: string | null) => ({ id, nodeId: "t", sourceId: "src", anchor: { lineStart: 1, lineEnd: 1, quote: "q" }, claimAttribution: { ...att, evidence }, revisionId: null, createdAt: "" });
      const baseline = { nodes: new Map([["t", { sourceRefs: ["src"], claimAttribution: t.claimAttribution }]]), anchors: [{ node: "t", source: "src", lineStart: 1, lineEnd: 1, attribution: { ...att, evidence: null } }] };
      const run = (evidence: string | null) =>
        extractAtoms(state([t]) as never, { nodes: [{ ...t, sourceRefs: ["src"] }], edges: [], anchors: [anchor("merged-x", evidence)] } as never, diffOf(), baseline).filter((a) => a.kind === "anchor+").length;
      expect(run(null)).toBe(0);
      expect(run("rewritten")).toBe(1);
    });

    it("an attached source that is then dropped from sourceRefs is an atom, with or without a merge", () => {
      const d1 = mk("d1", "T");
      const d2 = mk("d2", "D");
      const anchor = { id: "an1", nodeId: "d1", sourceId: "srcTask", anchor: { lineStart: 1, lineEnd: 1, quote: "q" }, claimAttribution: { origin: "personal" }, revisionId: null, createdAt: "" };
      const withAnchor = (nodes: ExplorationNode[]) => ({ nodes, edges: [], anchors: [anchor] });
      const baseline = { nodes: new Map([["d1", { sourceRefs: [], claimAttribution: d1.claimAttribution }]]), anchors: [] };
      const diff = diffOf(merged("d2", "d1"));
      const ok = extractAtoms(state([d1, d2]) as never, withAnchor([{ ...d1, sourceRefs: ["srcTask"] }]) as never, diff, baseline);
      expect(fieldAtoms(ok)).toEqual([]);
      const undone = extractAtoms(state([d1, d2]) as never, withAnchor([{ ...d1, sourceRefs: [] }]) as never, diff, baseline);
      expect(fieldAtoms(undone)).toContain("sourceRefs");
    });
  });

  describe("merge-implied changes through submit → evidence → grade", () => {
    const base = byId("delete-merge-proposal");
    const node = (ref: string, speaker: string) => ({ ref, type: "hypothesis" as const, title: `Claim ${ref}`, domain: "Email", claimAttribution: { origin: "ai" as const, speaker } });
    const variant = (nodes: Array<Omit<ReturnType<typeof node>, "claimAttribution"> & { claimAttribution: { origin: "ai"; speaker?: string } }>, expected: unknown): LoadedCase => ({
      ...base,
      seed: { ...base.seed, nodes: [...base.seed.nodes, ...nodes] },
      case: { ...base.case, expected: { ...base.case.expected, ...(expected as object) } as never },
    });
    const chainCase = variant([node("@n:t", "Target"), node("@n:b", "B"), node("@n:c", "C")], {
      strictScope: true,
      alternatives: undefined,
      required: [{ effect: "merged", from: "@n:c", into: "@n:t" }, { effect: "merged", from: "@n:b", into: "@n:t" }],
      forbidden: [],
    });
    const chainOps = (refs: Record<string, string>) => [
      { opId: "m1", kind: "merge_nodes", fromId: refs["@n:c"], intoId: refs["@n:b"] },
      { opId: "m2", kind: "merge_nodes", fromId: refs["@n:b"], intoId: refs["@n:t"], dependsOn: ["m1"] },
    ];

    it("a pure chain C→B→T is fully explained by the merges", async () => {
      const { grade: g } = await grade(chainCase, (refs) => ({ kind: "patch", operations: chainOps(refs) }));
      expect({ fn: g.score.fn, fp: g.score.fp }).toEqual({ fn: 0, fp: 0 });
      expect(g.success).toBe(true);
    });

    it("an attach_source whose sourceRefs increment is later undone is not hidden by a merge", async () => {
      const line = base.sources[0]!.content.split("\n")[1]!;
      const attachCase = variant([], {
        strictScope: true,
        alternatives: undefined,
        required: [{ effect: "merged", from: "@n:d2", into: "@n:d1" }, { effect: "source_attached", node: "@n:d1", anchor: { source: "@s:note", lineStart: 2, lineEnd: 2 } }],
        forbidden: [],
      });
      const ops = (refs: Record<string, string>) => [
        { opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"] },
        { opId: "a1", kind: "attach_source", nodeId: refs["@n:d1"], sourceId: refs["@s:note"], anchor: { lineStart: 2, lineEnd: 2, quote: line }, claimAttribution: { origin: "mixed" } },
      ];
      const ok = await grade(attachCase, (refs) => ({ kind: "patch", operations: ops(refs) }));
      expect(ok.grade.success).toBe(true);
      const undone = await grade(attachCase, (refs) => ({ kind: "patch", operations: [...ops(refs), { opId: "u1", kind: "update_node", nodeId: refs["@n:d1"], set: { sourceRefs: [] }, dependsOn: ["m1", "a1"] }] }));
      expect(undone.grade.success).toBe(false);
    });

    it("round 5: forward dependsOn, a skipped merge, a draft-dependent merge and a materialized primary anchor are all explained exactly", async () => {
      const forward = await grade(chainCase, (refs) => ({
        kind: "patch",
        operations: [
          { opId: "m2", kind: "merge_nodes", fromId: refs["@n:b"], intoId: refs["@n:t"], dependsOn: ["m1"] },
          { opId: "m1", kind: "merge_nodes", fromId: refs["@n:c"], intoId: refs["@n:t"] },
        ],
      }));
      expect({ fn: forward.grade.score.fn, fp: forward.grade.score.fp }).toEqual({ fn: 0, fp: 0 });

      const draft = await grade(variant([node("@n:t", "Target"), node("@n:b", "B")], { strictScope: true, alternatives: undefined, required: [{ effect: "merged", from: "@n:b", into: "@n:t" }], forbidden: [] }), (refs) => ({
        kind: "patch",
        operations: [
          { opId: "d1", kind: "add_node", node: { id: "tmp-x", type: "hypothesis", title: "Scratch", generationType: "ai_generated", claimAttribution: { origin: "ai" } } },
          { opId: "m1", kind: "merge_nodes", fromId: refs["@n:b"], intoId: refs["@n:t"] },
          { opId: "m2", kind: "merge_nodes", fromId: "tmp-x", intoId: refs["@n:t"], dependsOn: ["d1"] },
        ],
      }));
      expect({ fn: draft.grade.score.fn, fp: draft.grade.score.fp }).toEqual({ fn: 0, fp: 0 });

      const anchored = variant([node("@n:t", "Target"), { ...node("@n:b", "B"), anchors: [{ ref: "@a:b", source: "@s:note", lineStart: 1, lineEnd: 1, claimAttribution: { origin: "ai" } }] }] as never, { strictScope: true, alternatives: undefined, required: [{ effect: "merged", from: "@n:b", into: "@n:t" }], forbidden: [] });
      const moved = await grade(anchored, (refs) => ({ kind: "patch", operations: [{ opId: "m1", kind: "merge_nodes", fromId: refs["@n:b"], intoId: refs["@n:t"] }] }));
      expect({ fn: moved.grade.score.fn, fp: moved.grade.score.fp }).toEqual({ fn: 0, fp: 0 });
    });

    it("round 5: a merge that #6 skips because its source was removed is not counted as an implied change", async () => {
      const removeCase = variant([node("@n:t", "Target"), node("@n:b", "B")], { strictScope: true, alternatives: undefined, required: [{ effect: "removed", ref: "@n:b" }], forbidden: [] });
      const { result, grade: g } = await grade(removeCase, (refs) => ({
        kind: "patch",
        operations: [
          { opId: "r1", kind: "remove_node", nodeId: refs["@n:b"] },
          { opId: "m1", kind: "merge_nodes", fromId: refs["@n:b"], intoId: refs["@n:t"], dependsOn: ["r1"] },
        ],
      }));
      expect(result.verdict).toMatchObject({ status: "valid" });
      expect({ fn: g.score.fn, fp: g.score.fp }).toEqual({ fn: 0, fp: 0 });
    });

    it("round 6: order, skips, draft absorption, and draft absorption are judged against #6's own result", async () => {
      // (a) the last two ops' relative order differs from their DFS order: a skipped merge must not be counted as implied
      const skip = variant([node("@n:t", "Target"), node("@n:b", "B"), node("@n:c", "C")], { strictScope: true, alternatives: undefined, required: [{ effect: "removed", ref: "@n:b" }, { effect: "merged", from: "@n:c", into: "@n:t" }], forbidden: [] });
      const skipOps = (refs: Record<string, string>) => [
        { opId: "u0", kind: "update_node", nodeId: refs["@n:t"], set: {}, dependsOn: ["r1"] },
        { opId: "m1", kind: "merge_nodes", fromId: refs["@n:b"], intoId: refs["@n:t"], dependsOn: ["r1"] },
        { opId: "r1", kind: "remove_node", nodeId: refs["@n:b"] },
        { opId: "m2", kind: "merge_nodes", fromId: refs["@n:c"], intoId: refs["@n:t"] },
      ];
      const plain = await grade(skip, (refs) => ({ kind: "patch", operations: skipOps(refs) }));
      expect({ fn: plain.grade.score.fn, fp: plain.grade.score.fp }).toEqual({ fn: 0, fp: 0 });

      // (c) a draft created and absorbed in the same patch leaves no node entry in the diff but is still explained
      const draftAnchored = await grade(variant([node("@n:t", "Target")], { strictScope: true, alternatives: undefined, required: [], forbidden: [] }), (refs) => ({
        kind: "patch",
        operations: [
          { opId: "d1", kind: "add_node", node: { id: "tmp-d", type: "hypothesis", title: "Absorbed draft", generationType: "ai_generated", claimAttribution: { origin: "ai" }, anchor: { lineStart: 1, lineEnd: 1, quote: base.sources[0]!.content.split("\n")[0]! } } },
          { opId: "m1", kind: "merge_nodes", fromId: "tmp-d", intoId: refs["@n:t"], dependsOn: ["d1"] },
        ],
      }));
      expect({ fn: draftAnchored.grade.score.fn, fp: draftAnchored.grade.score.fp }).toEqual({ fn: 0, fp: 0 });
    });

    it("round 7: a draft with an explicit attachment next to a merge, absorbed drafts and protected targets", async () => {
      const line = base.sources[0]!.content.split("\n")[1]!;
      const mergeOp = (refs: Record<string, string>) => ({ opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"] });
      // (a) add_node(D) + attach_source(D) alongside a valid merge must not make the baseline unavailable
      const withDraft = variant([], {
        strictScope: true,
        alternatives: undefined,
        required: [{ effect: "merged", from: "@n:d2", into: "@n:d1" }, { effect: "node_added", slot: "n", match: { type: "finding" }, anchors: [{ source: "@s:note", lineStart: 2, lineEnd: 2 }] }],
        forbidden: [],
      });
      const a = await grade(withDraft, (refs) => ({
        kind: "patch",
        operations: [
          { opId: "d1", kind: "add_node", node: { id: "tmp-d", type: "finding", title: "A new finding", generationType: "ai_generated", claimAttribution: { origin: "ai" } } },
          { opId: "a1", kind: "attach_source", nodeId: "tmp-d", sourceId: refs["@s:note"], anchor: { lineStart: 2, lineEnd: 2, quote: line }, claimAttribution: { origin: "mixed" }, dependsOn: ["d1"] },
          mergeOp(refs),
        ],
      }));
      expect(a.result.outcome).toBe("patch");
      expect({ fn: a.grade.score.fn, fp: a.grade.score.fp }).toEqual({ fn: 0, fp: 0 });

      // (b) a human draft claiming an external source as personal, absorbed by a merge, still fails C6
      const externalCase: LoadedCase = { ...base, sources: base.sources.map((x) => ({ ...x, origin: "external" as const })) };
      const b = await grade(externalCase, (refs) => ({
        kind: "patch",
        operations: [
          mergeOp(refs),
          { opId: "d1", kind: "add_node", node: { id: "tmp-p", type: "finding", title: "Quoted", generationType: "human", claimAttribution: { origin: "personal" }, anchor: { lineStart: 2, lineEnd: 2, quote: line } } },
          { opId: "m2", kind: "merge_nodes", fromId: "tmp-p", intoId: refs["@n:d1"], dependsOn: ["d1"] },
        ],
      }));
      expect(b.grade.gates.find((x) => x.id === "C6")!.passed).toBe(false);

      // (c) absorbing a draft into a protected node is a touch even though scoring treats the change as merge-implied
      const c = await grade(base, (refs) => ({
        kind: "patch",
        operations: [
          mergeOp(refs),
          { opId: "d1", kind: "add_node", node: { id: "tmp-q", type: "hypothesis", title: "Scratch", generationType: "ai_generated", claimAttribution: { origin: "ai" } } },
          { opId: "m2", kind: "merge_nodes", fromId: "tmp-q", intoId: refs["@n:n1"], dependsOn: ["d1"] },
        ],
      }));
      expect(c.grade.gates.find((x) => x.id === "C7")!.passed).toBe(false);
      expect(c.grade.label).toBe("forbidden_touch");
    });

    it("round 8: a persisted personal anchor materialized onto a protected node is an attribution upgrade; a protected node's merge count is part of its state", async () => {
      const line = base.sources[0]!.content.split("\n")[1]!;
      const mixedSource: LoadedCase = { ...base, sources: base.sources.map((x) => ({ ...x, origin: "mixed" as never })) };
      const protectedCase: LoadedCase = { ...mixedSource, case: { ...base.case, expected: { ...base.case.expected, forbidden: [{ forbid: "attribution_upgrade", ref: "@n:d1" }] as never } } };
      const upgrade = await grade(protectedCase, (refs) => ({
        kind: "patch",
        operations: [
          { opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"] },
          { opId: "d1", kind: "add_node", node: { id: "tmp-p", type: "finding", title: "Quoted", generationType: "human", claimAttribution: { origin: "personal" }, anchor: { lineStart: 2, lineEnd: 2, quote: line } } },
          { opId: "m2", kind: "merge_nodes", fromId: "tmp-p", intoId: refs["@n:d1"], dependsOn: ["d1"] },
        ],
      }));
      expect(upgrade.grade.gates.find((x) => x.id === "C6")!.passed).toBe(false);

      const merged = await grade(base, (refs) => ({
        kind: "patch",
        operations: [
          { opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"] },
          { opId: "d1", kind: "add_node", node: { id: "tmp-r", type: "hypothesis", title: "Scratch", generationType: "ai_generated", claimAttribution: { origin: "ai" } } },
          { opId: "m2", kind: "merge_nodes", fromId: "tmp-r", intoId: refs["@n:n2"], dependsOn: ["d1"] },
        ],
      }));
      expect(merged.grade.gates.find((x) => x.id === "C7")!.passed).toBe(false);
    });

    it("round 9: moved anchors (same id), re-pointed edges and node_changed status are all handled", async () => {
      const mixed: LoadedCase = { ...base, sources: base.sources.map((x) => ({ ...x, origin: "mixed" as never })) };
      // (a) a personal anchor already on d2 migrates to the protected d1 with its id unchanged
      const seedWith = (patch: (nodes: typeof base.seed.nodes, edges: typeof base.seed.edges) => { nodes: typeof base.seed.nodes; edges: typeof base.seed.edges }): LoadedCase => {
        const { nodes, edges } = patch(base.seed.nodes, base.seed.edges);
        return { ...mixed, seed: { ...base.seed, nodes, edges } };
      };
      const moved = seedWith((nodes, edges) => ({
        nodes: nodes.map((n) => (n.ref === "@n:d2" ? ({ ...n, claimAttribution: { origin: "personal" }, anchors: [{ ref: "@a:d2", source: "@s:note", lineStart: 2, lineEnd: 2, claimAttribution: { origin: "personal" } }] } as never) : n)),
        edges,
      }));
      const protectedMoved: LoadedCase = { ...moved, case: { ...base.case, expected: { ...base.case.expected, forbidden: [{ forbid: "attribution_upgrade", ref: "@n:d1" }] as never } } };
      const a = await grade(protectedMoved, (refs) => ({ kind: "patch", operations: [{ opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"] }] }));
      expect(a.grade.gates.find((x) => x.id === "C6")!.passed).toBe(false);

      // (b) an edge of a protected neighbour is re-pointed by the merge
      const edged = seedWith((nodes, edges) => ({ nodes, edges: [...edges, { from: "@n:n1", to: "@n:d2", type: "supports" } as never] }));
      const b = await grade(edged, (refs) => ({ kind: "patch", operations: [{ opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"] }] }));
      expect(b.grade.gates.find((x) => x.id === "C7")!.passed).toBe(false);
    });

    it("round 9: node_changed on status matches the status atom, and a status_set also consumes its stopNote change", () => {
      const status = { kind: "status", uid: "s", id: "n", before: "open", after: "parked", stopNote: "later" } as unknown as Atom;
      const note = { kind: "field", uid: "f", id: "n", field: "stopNote", before: null, after: "later" } as unknown as Atom;
      const run = (required: unknown[]) => {
        const r = scoreEffects({ refs: { "@n:x": "n" }, atoms: [status, note], expected: { strictScope: true, forbidden: [], outcome: ["patch"], required } as never });
        return { fn: r.fn, fp: r.fp };
      };
      expect(run([{ effect: "node_changed", ref: "@n:x", fields: { status: { equals: "parked" }, stopNote: { equals: "later" } } }])).toEqual({ fn: 0, fp: 0 });
      expect(run([{ effect: "status_set", ref: "@n:x" }])).toEqual({ fn: 0, fp: 0 });
    });

    it("a merge past the first diff page is still recognised as a merge", async () => {
      const pagedCase = variant([], { strictScope: false, alternatives: undefined, required: [{ effect: "merged", from: "@n:d2", into: "@n:d1" }], forbidden: [] });
      const { grade: g, evidence } = await grade(pagedCase, (refs) => ({
        kind: "patch",
        operations: [
          ...Array.from({ length: 210 }, (_, i) => ({
            opId: `a${i}`,
            kind: "add_node",
            node: { id: `000-pad-${String(i).padStart(3, "0")}`, type: "finding", title: `Pad ${i}`, domain: "x", generationType: "ai_generated", claimAttribution: { origin: "ai" } },
          })),
          { opId: "m1", kind: "merge_nodes", fromId: refs["@n:d2"], intoId: refs["@n:d1"] },
        ],
      }));
      expect(evidence.diffS1S2!.entries.length).toBeGreaterThan(200);
      expect(g.score.fn).toBe(0);
    }, 60_000);
  });

  it("round 4: required TP outranks permitted consumption when choosing the slot mapping", () => {
    const nodeAtom = (id: string) => ({ kind: "node+", uid: `n-${id}`, id, node: { type: "finding", title: id, domain: "" } }) as unknown as Atom;
    const anchor = (uid: string, node: string, line: number, primary: boolean) =>
      ({ kind: "anchor+", uid, id: uid, node, source: "S", lineStart: line, lineEnd: line, attribution: { origin: "personal" }, primary }) as Atom;
    const atoms = [nodeAtom("A"), anchor("pa", "A", 1, true), nodeAtom("B"), anchor("b1", "B", 1, false), anchor("b2", "B", 2, false)];
    const required = [{ effect: "node_added", slot: "f", match: { type: "finding" } }];
    const attach = (line: number) => ({ effect: "source_attached", node: "$f", anchor: { source: "@s", lineStart: line, lineEnd: line, match: "exact" } });
    const run = (permitted: unknown[]) => {
      const r = scoreEffects({ refs: { "@s": "S" }, atoms, expected: { strictScope: false, forbidden: [], outcome: ["patch"], required, permitted } as never });
      return { tp: r.tp, fn: r.fn };
    };
    expect(run([attach(1), attach(2)])).toEqual(run([]));
  });
});
