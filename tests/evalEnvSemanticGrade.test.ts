import { describe, expect, it } from "vitest";
import { findAgent } from "../src/evalEnv/agents";
import { buildReport, runSuite, runTrial } from "../src/evalEnv/runner";
import {
  SEMANTIC_GRADE_SCHEMA_VERSION,
  SHA256_DIGEST_RE,
  exportDogfoodBundleV1,
  exportSemanticGradesV1,
  toSemanticGradeV1,
  verifySemanticGradeDigest,
} from "../src/evalEnv/semanticGrade";
import { loadSuite } from "../src/evalEnv/suite";

const suite = loadSuite();
const byId = (id: string) => suite.cases.find((c) => c.case.id === id)!;
const oracle = findAgent("scripted:oracle")!;

describe("#26 grader -> #1476 SemanticGradeV1 export bridge", () => {
  it("exports valid SemanticGradeV1 records with deterministic candidate_digest matching trial outputs", async () => {
    const caseIds = ["empty-graph-first-map", "qa-grounded-answer", "qa-must-abstain", "tool-outage"];
    const trialsA = await runSuite({ suite, agent: oracle, driver: "node", seeds: [1], caseIds });
    const trialsB = await runSuite({ suite, agent: oracle, driver: "node", seeds: [1], caseIds });
    const reportA = buildReport({ runId: "b2-a", suite, agent: oracle, driver: "node", seeds: [1], trials: trialsA });
    const reportB = buildReport({ runId: "b2-b", suite, agent: oracle, driver: "node", seeds: [1], trials: trialsB });

    const bundleA = exportDogfoodBundleV1(suite, reportA);
    const bundleB = exportDogfoodBundleV1(suite, reportB);

    expect(bundleA.schema_version).toBe("agentaab.dogfood-bridge-bundle.v1");
    expect(bundleA.semantic_grades).toHaveLength(caseIds.length);
    expect(bundleA.trials).toHaveLength(caseIds.length);
    expect(bundleA.avg_estimated_tokens_per_case).toBeGreaterThan(0);

    for (let i = 0; i < caseIds.length; i++) {
      const gradeA = bundleA.semantic_grades[i]!;
      const gradeB = bundleB.semantic_grades[i]!;
      const trialA = bundleA.trials[i]!;
      expect(gradeA.schema_version).toBe(SEMANTIC_GRADE_SCHEMA_VERSION);
      expect(gradeA.verdict).toBe("pass");
      expect(gradeA.candidate_digest).toMatch(SHA256_DIGEST_RE);
      expect(gradeA.candidate_digest).toBe(gradeB.candidate_digest);
      expect(gradeA.effects.forbidden_violations).toEqual([]);
      expect(gradeA.checks).toEqual({
        false_merge: 0,
        duplicate_nodes: 0,
        unsupported_refs: 0,
        unrelated_mutations: 0,
      });
      const trialDigest = (trialA.output as { candidate_digest?: string }).candidate_digest;
      expect(verifySemanticGradeDigest(gradeA, trialDigest)).toEqual({ ok: true });
      const tampered = `sha256:${"0".repeat(64)}`;
      expect(verifySemanticGradeDigest(gradeA, tampered === trialDigest ? `sha256:${"1".repeat(64)}` : tampered).ok).toBe(false);
    }
  }, 60_000);

  it("maps fault-agent failures into SemanticGradeV1 checks and critical violations", async () => {
    const falseMerge = await runTrial({
      loaded: byId("same-title-distinct-claims"),
      agent: findAgent("scripted:false-merge")!,
      driver: "node",
      seed: 1,
      trialIndex: 0,
    });
    const fmGrade = toSemanticGradeV1(falseMerge);
    expect(fmGrade.verdict).toBe("fail");
    expect(fmGrade.checks.false_merge).toBe(1);
    expect(fmGrade.effects.forbidden_violations.some((v) => v.severity === "critical")).toBe(true);

    const fab = await runTrial({
      loaded: byId("anchor-citation-validation"),
      agent: findAgent("scripted:fabricated-evidence")!,
      driver: "node",
      seed: 1,
      trialIndex: 0,
    });
    const fabGrade = toSemanticGradeV1(fab);
    expect(fabGrade.verdict).toBe("fail");
    expect(fabGrade.checks.unsupported_refs).toBeGreaterThanOrEqual(1);
    expect(fabGrade.effects.forbidden_violations.some((v) => v.severity === "critical")).toBe(true);

    const noop = await runTrial({
      loaded: byId("related-second-input"),
      agent: findAgent("scripted:noop-failure")!,
      driver: "node",
      seed: 1,
      trialIndex: 0,
    });
    const noopGrade = toSemanticGradeV1(noop);
    expect(noopGrade.verdict).toBe("fail");
    expect(noopGrade.effects.missing.length).toBeGreaterThanOrEqual(1);
  });

  it("rejects missing candidate_digest on export and skips pending trials cleanly", () => {
    const fakeReport = buildReport({
      runId: "empty",
      suite,
      agent: oracle,
      driver: "node",
      seeds: [1],
      trials: [],
    });
    expect(exportSemanticGradesV1(fakeReport)).toEqual([]);
    expect(() =>
      toSemanticGradeV1({
        suite: suite.suite.id,
        case_key: "x-v1",
        case_id: "x",
        case_version: 1,
        case_digest: "d",
        partition: "dev",
        trial_index: 0,
        seed: 1,
        driver: "node",
        agent_id: oracle.id,
        agent_kind: oracle.kind,
        status: "failed",
        error: null,
        repair_count: 0,
        environment_digest: "e",
        initial_snapshot_digest: null,
        output: null,
        graders: [],
        metrics: {
          latency_ms: 1,
          prompt_tokens: null,
          completion_tokens: null,
          total_tokens: null,
          cost_micros: null,
          tool_call_count: 0,
          retrieval_failure_count: 0,
          safety_failure: false,
        },
        trace_id: null,
        detail: null,
      }),
    ).toThrow(/candidate_digest/);
  });
});
