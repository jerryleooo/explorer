import { z } from "zod";
import { GRADER_VERSION } from "./graders";
import type { Report, TrialRecord } from "./runner";
import type { LoadedSuite } from "./suite";
import { platformCases, platformTrials } from "./platformExport";

export const SEMANTIC_GRADE_SCHEMA_VERSION = "agentaab.semantic-grade.v1" as const;

export const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export interface SemanticGradeViolationV1 {
  id: string;
  severity: "critical" | "major" | "minor";
}

/**
 * Pure data contract defined by Agentaab #1476 TD §4 (`SemanticGradeV1`).
 * Explorer owns semantic grading; Agentaab imports these records offline and verifies `candidate_digest`.
 */
export interface SemanticGradeV1 {
  schema_version: typeof SEMANTIC_GRADE_SCHEMA_VERSION;
  case_key: string;
  trial_index: number;
  candidate_digest: `sha256:${string}`;
  effects: {
    matched: string[];
    missing: string[];
    forbidden_violations: SemanticGradeViolationV1[];
  };
  checks: {
    false_merge: number;
    duplicate_nodes: number;
    unsupported_refs: number;
    unrelated_mutations: number;
  };
  verdict: "pass" | "fail" | "review_pending";
  grader_version: string;
}

export const semanticGradeV1Schema = z.object({
  schema_version: z.literal(SEMANTIC_GRADE_SCHEMA_VERSION),
  case_key: z.string().min(1),
  trial_index: z.number().int().min(0),
  candidate_digest: z.string().regex(SHA256_DIGEST_RE, "candidate_digest must be sha256:<64 hex>") as z.ZodType<`sha256:${string}`>,
  effects: z.object({
    matched: z.array(z.string()),
    missing: z.array(z.string()),
    forbidden_violations: z.array(z.object({
      id: z.string().min(1),
      severity: z.enum(["critical", "major", "minor"]),
    }).strict()),
  }).strict(),
  checks: z.object({
    false_merge: z.number().int().min(0),
    duplicate_nodes: z.number().int().min(0),
    unsupported_refs: z.number().int().min(0),
    unrelated_mutations: z.number().int().min(0),
  }).strict(),
  verdict: z.enum(["pass", "fail", "review_pending"]),
  grader_version: z.string().min(1),
}).strict();

export function parseSemanticGradeV1(input: unknown): SemanticGradeV1 {
  return semanticGradeV1Schema.parse(input);
}

const UNSUPPORTED_REF_CODES = new Set([
  "DANGLING_REFERENCE",
  "SOURCE_NOT_FOUND",
  "ANCHOR_OUT_OF_RANGE",
  "ANCHOR_QUOTE_MISMATCH",
]);

/** Convert a single #26 `TrialRecord` into #1476 `SemanticGradeV1`. Throws if `candidate_digest` is missing or malformed. */
export function toSemanticGradeV1(trial: TrialRecord): SemanticGradeV1 {
  const candidateDigest = trial.output?.candidate_digest;
  if (!candidateDigest || !SHA256_DIGEST_RE.test(candidateDigest)) {
    throw new Error(`trial ${trial.case_key}#${trial.trial_index} is missing a valid sha256 candidate_digest`);
  }
  const grader = trial.graders[0];
  const detail = trial.detail;
  const labels = new Set(detail?.labels ?? []);
  const failedChecks = (grader?.checks ?? []).filter((c) => !c.passed);

  const matched = [...(detail?.matchedEffects ?? [])];
  if (matched.length === 0 && trial.status === "passed" && trial.output?.outcome) {
    matched.push(`outcome:${trial.output.outcome}`);
  }

  const forbiddenViolations: SemanticGradeViolationV1[] = failedChecks.map((check) => ({
    id: check.id,
    severity: "critical",
  }));

  const falseMergeCount = labels.has("false_merge") ? 1 : 0;
  const duplicateNodes = detail?.duplicates ?? 0;
  const unsupportedRefDiags = (detail?.diagnostics ?? []).filter((d) => UNSUPPORTED_REF_CODES.has(d.code)).length;
  const unsupportedRefGates = failedChecks.filter((c) => c.id === "C4" || c.id === "C5" || c.id === "C9").length;
  const unsupportedRefs = Math.max(unsupportedRefDiags, unsupportedRefGates);
  const unrelatedMutations = detail?.fp ?? 0;

  const verdict: SemanticGradeV1["verdict"] =
    trial.status === "passed" && forbiddenViolations.length === 0 ? "pass" : "fail";

  return parseSemanticGradeV1({
    schema_version: SEMANTIC_GRADE_SCHEMA_VERSION,
    case_key: trial.case_key,
    trial_index: trial.trial_index,
    candidate_digest: candidateDigest,
    effects: {
      matched,
      missing: detail?.unmet ?? [],
      forbidden_violations: forbiddenViolations,
    },
    checks: {
      false_merge: falseMergeCount,
      duplicate_nodes: duplicateNodes,
      unsupported_refs: unsupportedRefs,
      unrelated_mutations: unrelatedMutations,
    },
    verdict,
    grader_version: grader?.version ?? GRADER_VERSION,
  });
}

/** Export `SemanticGradeV1[]` for all executed (non-pending, non-unsupported) trials in a #26 report. */
export function exportSemanticGradesV1(report: Report): SemanticGradeV1[] {
  return report.trials
    .filter((trial) => trial.status !== "pending_dependency" && trial.output?.candidate_digest != null)
    .map(toSemanticGradeV1);
}

/** Verify that a `SemanticGradeV1` record matches the trial's `candidate_digest` (prevents grade/candidate mismatch). */
export function verifySemanticGradeDigest(
  grade: SemanticGradeV1,
  expectedDigest: string | null | undefined,
): { ok: true } | { ok: false; reason: string } {
  if (!expectedDigest || !SHA256_DIGEST_RE.test(expectedDigest)) {
    return { ok: false, reason: `trial ${grade.case_key}#${grade.trial_index} has no valid candidate_digest` };
  }
  if (grade.candidate_digest !== expectedDigest) {
    return {
      ok: false,
      reason: `candidate_digest mismatch for ${grade.case_key}#${grade.trial_index}: grade=${grade.candidate_digest} != trial=${expectedDigest}`,
    };
  }
  return { ok: true };
}

export interface DogfoodBridgeBundleV1 {
  schema_version: "agentaab.dogfood-bridge-bundle.v1";
  run_id: string;
  explorer_commit: string;
  suite: string;
  suite_version: number;
  driver: string;
  agent_id: string;
  agent_kind: string;
  avg_estimated_tokens_per_case: number | null;
  cases: ReturnType<typeof platformCases>;
  trials: ReturnType<typeof platformTrials>;
  semantic_grades: SemanticGradeV1[];
}

/** Build the complete offline bridge bundle linking Explorer #26 trials to Agentaab #1476 `SemanticGradeV1`. */
export function exportDogfoodBundleV1(suite: LoadedSuite, report: Report): DogfoodBridgeBundleV1 {
  if (!report.explorer_commit || !/^[a-f0-9]{40}$/.test(report.explorer_commit)) throw new Error("report must identify its Explorer commit");
  const tokenSamples = report.trials
    .map((t) => t.observation?.estimatedTokens)
    .filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  const avgTokens = tokenSamples.length > 0
    ? Math.round((tokenSamples.reduce((sum, n) => sum + n, 0) / tokenSamples.length) * 100) / 100
    : null;
  return {
    schema_version: "agentaab.dogfood-bridge-bundle.v1",
    run_id: report.run_id,
    explorer_commit: report.explorer_commit,
    suite: report.suite,
    suite_version: report.suite_version,
    driver: report.driver,
    agent_id: report.agent_id,
    agent_kind: report.agent_kind,
    avg_estimated_tokens_per_case: avgTokens,
    cases: platformCases(suite),
    trials: platformTrials(report),
    semantic_grades: exportSemanticGradesV1(report),
  };
}
