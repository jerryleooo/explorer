import { digestOf } from "./digest";
import { platformCases, platformTrials } from "./platformExport";
import type { Report } from "./runner";
import type { LoadedSuite } from "./suite";

type Trials = ReturnType<typeof platformTrials>;
interface PlatformContract {
  parseEvalCaseV1(input: unknown): { key: string };
  aggregateEvalTrialsV1(trials: Trials): unknown;
  evaluateRegressionGateV1(input: {
    suiteDigest: string;
    policy: unknown;
    baseline: { runId: string; releaseId: string; summary: unknown; trials: Trials };
    candidate: { runId: string; releaseId: string; summary: unknown; trials: Trials };
  }): unknown;
  defaultEvalGatePolicyV1(): unknown;
}

/** Smoke check against the local platform contract. It neither registers a suite remotely nor substitutes a gate. */
export async function checkPlatform(contract: URL, suite: LoadedSuite, baseline: Report, candidate: Report) {
  // Import the caller's explicitly supplied checkout using Node, not the Explorer bundler.
  const platform = await import(/* @vite-ignore */ contract.href) as PlatformContract;
  const cases = platformCases(suite).map(platform.parseEvalCaseV1);
  // Exercise opaque registration without authoring or exposing a held-out body.
  const opaque = platform.parseEvalCaseV1({
    key: "h-0123456789abcdef",
    name: "h-0123456789abcdef",
    description: "",
    input: { suite: suite.suite.id, suiteVersion: suite.suite.version, caseDigest: digestOf("opaque-registration-probe") },
    expected: {},
    tags: [],
  });
  const makeRun = (report: Report) => {
    const trials = platformTrials(report);
    return { runId: report.run_id, releaseId: report.agent_id, summary: platform.aggregateEvalTrialsV1(trials), trials };
  };
  const baselineRun = makeRun(baseline);
  const candidateRun = makeRun(candidate);
  const gate = platform.evaluateRegressionGateV1({
    suiteDigest: `sha256:${digestOf(suite.suite)}`,
    policy: platform.defaultEvalGatePolicyV1(),
    baseline: baselineRun,
    candidate: candidateRun,
  });
  return { registeredKeysParsed: cases.length, opaqueKeyParsed: opaque.key, baseline: baselineRun.summary, candidate: candidateRun.summary, gate };
}
