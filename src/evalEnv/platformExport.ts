import type { LoadedSuite } from "./suite";
import type { Report } from "./runner";

/** Registration metadata for the shared Eval Suite v1. Expectations and grading remain in Explorer. */
export function platformCases(suite: LoadedSuite) {
  const dev = new Map(suite.cases.map(({ key, case: fixture }) => [key, fixture.tags]));
  return suite.suite.cases.map((entry) => ({
    key: entry.key,
    name: entry.key,
    description: "",
    input: { suite: suite.suite.id, suiteVersion: suite.suite.version, caseDigest: entry.digest },
    expected: {},
    tags: entry.partition === "dev" ? dev.get(entry.key) ?? [] : [],
  }));
}

/** Native EvalTrialResultV1 rows. Local notes, raw refs and pending cases stay in Explorer's report. */
export function platformTrials(report: Report) {
  return report.trials.flatMap((trial) => {
    if (trial.status === "pending_dependency") return [];
    return [{
      case_key: trial.case_key,
      trial_index: trial.trial_index,
      status: trial.status,
      output: trial.output ? {
        outcome: trial.output.outcome,
        candidate_digest: trial.output.candidate_digest,
        ...(trial.partition === "dev" ? { atoms: trial.output.atoms } : {}),
        environment_digest: trial.environment_digest,
        initial_snapshot_digest: trial.initial_snapshot_digest,
        revision_digests: trial.output.revision_digests,
      } : {},
      graders: trial.graders.map((grader) => ({
        ...grader,
        checks: grader.checks.map((gate) => ({
          invariant_id: gate.id,
          check: "output_contract" as const,
          severity: "critical" as const,
          passed: gate.passed,
          code: gate.passed ? "ok" as const : "output_contract_violation" as const,
          detail: gate.id,
        })),
      })),
      metrics: trial.metrics,
      trace_id: trial.trace_id,
      error: trial.error,
    }];
  });
}
