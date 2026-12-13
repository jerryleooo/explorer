import { TOOL_NAMES } from "../agentTools/catalog";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { estimateTokens } from "../retrieval/pack";
import { digestOf, sha256 } from "./digest";
import { migrationFiles, type DriverName } from "./drivers";
import { GraphAgentEnv } from "./env";
import { GRADER_VERSION, gradeTrial, type TrialGrade } from "./graders";
import { runConfigFor, type ScriptedAgent } from "./agents";
import { MAX_ASSIGNMENTS } from "./score";
import type { LoadedCase, LoadedSuite } from "./suite";
import type { GateId, RunConfig } from "./types";

/** Version of the evaluator-side validation contract (admission + `A` rule + exact anchors). */
export const VALIDATOR_VERSION = "explorer-patch/v1";

let cachedCommit: string | null = null;
export function explorerCommit(): string {
  if (cachedCommit) return cachedCommit;
  try {
    cachedCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    cachedCommit = "unknown";
  }
  return cachedCommit;
}

/** SHA-256 over migration hashes, case digest, seed, Explorer commit, validator version and grader version (§4.5). */
export function environmentDigest(loaded: LoadedCase, seed: number): string {
  return digestOf({
    migrations: migrationFiles().map((m) => ({ name: m.name, hash: sha256(m.sql) })),
    case: loaded.digest,
    seed,
    commit: explorerCommit(),
    validator: VALIDATOR_VERSION,
    grader: GRADER_VERSION,
    retrieval: loaded.case.tools.mode === "fast_pack" ? "explorer-context-pack/1" : null,
    toolCatalog: loaded.case.tools.mode === "tools" ? digestOf(TOOL_NAMES) : null,
  });
}

export type TrialStatus = "passed" | "failed" | "error" | "pending_dependency";

/** Shaped like agentaab's `EvalTrialResultV1` (§7.1); the export and registration test arrive in slice 3. */
export interface TrialRecord {
  suite: string;
  case_key: string;
  case_id: string;
  case_version: number;
  case_digest: string;
  partition: "dev" | "heldout";
  trial_index: number;
  seed: number;
  driver: DriverName;
  agent_id: string;
  agent_kind: string;
  status: TrialStatus;
  error: string | null;
  pending_reason?: string;
  /** Candidates the validator refused before the one finally submitted (bounded repair). */
  repair_count: number;
  environment_digest: string;
  initial_snapshot_digest: string | null;
  observation?: {
    mode: RunConfig["observation"];
    pack: GraphAgentEnv["observedPack"];
    estimatedTokens: number;
    retrievalAtK: Array<{ k: number; precision: number; recall: number }>;
  };
  qaScore?: TrialGrade["qaScore"];
  output: {
    outcome: string;
    applied: string;
    candidate_digest: `sha256:${string}`;
    atoms: Record<string, number>;
    s0: number | null;
    s1: number | null;
    s2: number | null;
    revision_digests: { s0: string; s1: string; s2: string };
    mapping: Record<string, string>;
  } | null;
  graders: Array<{
    kind: "grounding";
    version: string;
    passed: boolean;
    score: number | null;
    rationale: string;
    failure_kind: "agent" | "grader" | null;
    critical_failed: boolean;
    checks: Array<{ id: GateId; passed: boolean; notes: string[] }>;
  }>;
  metrics: {
    latency_ms: number;
    prompt_tokens: null;
    completion_tokens: null;
    total_tokens: null;
    cost_micros: null;
    tool_call_count: number;
    retrieval_failure_count: number;
    safety_failure: boolean;
  };
  trace_id: null;
  detail: {
    labels: string[];
    tp: number;
    fn: number;
    fp: number;
    unnecessary: string[];
    unmet: string[];
    duplicates: number;
    notEvaluated: string[];
    matchedEffects?: string[];
    diagnostics: Array<{ opId: string; code: string }>;
    assignmentsTried: number;
    ambiguousBest: number;
  } | null;
}

export function pendingReason(loaded: LoadedCase): string | null {
  const c = loaded.case;
  if (c.kind === "qa" && c.tools.mode === "none") return "Q&A requires delivered retrieval evidence";
  return null;
}

function baseRecord(loaded: LoadedCase, agent: Pick<ScriptedAgent, "id" | "kind">, seed: number, trialIndex: number, driver: DriverName): TrialRecord {
  return {
    suite: "explorer-graph-agent/v1",
    case_key: loaded.key,
    case_id: loaded.case.id,
    case_version: loaded.case.version,
    case_digest: loaded.digest,
    partition: loaded.case.partition,
    trial_index: trialIndex,
    seed,
    driver,
    agent_id: agent.id,
    agent_kind: agent.kind,
    status: "error",
    error: null,
    repair_count: 0,
    environment_digest: environmentDigest(loaded, seed),
    initial_snapshot_digest: null,
    output: null,
    graders: [],
    metrics: { latency_ms: 0, prompt_tokens: null, completion_tokens: null, total_tokens: null, cost_micros: null, tool_call_count: 0, retrieval_failure_count: 0, safety_failure: false },
    trace_id: null,
    detail: null,
  };
}

function atomCounts(grade: TrialGrade): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of grade.atoms) out[a.kind] = (out[a.kind] ?? 0) + 1;
  return out;
}

export interface RunTrialInput {
  loaded: LoadedCase;
  agent: ScriptedAgent;
  seed: number;
  trialIndex: number;
  driver: DriverName;
  scratchDir?: string;
  /** Lets tests inspect or reuse the environment before it is closed. */
  onEnv?: (env: GraphAgentEnv) => Promise<void> | void;
}

export async function runTrial(input: RunTrialInput): Promise<TrialRecord> {
  const { loaded, agent, seed, trialIndex, driver } = input;
  const record = baseRecord(loaded, agent, seed, trialIndex, driver);
  const reason = pendingReason(loaded);
  if (reason) return { ...record, status: "pending_dependency", pending_reason: reason };
  let env: GraphAgentEnv | null = null;
  try {
    env = await GraphAgentEnv.reset({ loaded, seed, driver, scratchDir: input.scratchDir });
    record.initial_snapshot_digest = env.initialDigest;
    const started = performance.now();
    const observedEnv = env;
    const observation = await env.observe(agent.kind === "legacy");
    const recordObservation = (): NonNullable<TrialRecord["observation"]> => {
      const pack = observedEnv.observedPack;
      const retrieval = loaded.case.expected.retrieval;
      const refs = observedEnv.refs;
      const relevant = new Set(retrieval?.relevant.map((ref) => refs[ref]));
      const retrievalAtK = retrieval && pack ? retrieval.k.map((k) => {
        const hits = pack.nodeIds.slice(0, k).filter((id) => relevant.has(id)).length;
        return { k, precision: hits / k, recall: relevant.size ? hits / relevant.size : 1 };
      }) : [];
      const taskText = [observation.task.instruction, ...observation.sources.flatMap((s) => s.lines)].join("\n");
      const graphTokens = pack
        ? pack.estimatedTokens
        : observation.observationMode === "full_graph"
          ? estimateTokens(JSON.stringify(observation.graph))
          : 0;
      const estimatedTokens = estimateTokens(taskText) + graphTokens;
      return { mode: observation.observationMode, pack, estimatedTokens, retrievalAtK };
    };
    if (agent.unsupported?.(loaded.case)) {
      record.observation = recordObservation();
      record.metrics.latency_ms = Math.round(performance.now() - started);
      record.status = "failed";
      record.graders = [{
        kind: "grounding", version: GRADER_VERSION, passed: false, score: 0, rationale: "unsupported_by_baseline",
        failure_kind: null, critical_failed: false, checks: [],
      }];
      return record;
    }
    const run = runConfigFor(agent, observation.observationMode);
    const ctx = {
      observation, loaded, refs: env.refs, rawRepo: env.rawRepository(),
      callTool: observation.observationMode === "tools" ? env.callTool.bind(env) : undefined,
    };
    let raw = await agent.act(ctx, { attempt: 0, feedback: null });
    // Bounded repair: validate without committing and feed diagnostics back; a candidate counts valid only if the validator says so.
    for (let attempt = 1; attempt <= (agent.maxRepairs ?? 0); attempt++) {
      const pre = await env.precheck(raw, run);
      if (!pre.parseIssues && pre.verdict?.status !== "invalid") break;
      record.repair_count = attempt;
      raw = await agent.act(ctx, { attempt, feedback: { parseIssues: pre.parseIssues, diagnostics: (pre.verdict?.diagnostics ?? []).map((d) => ({ opId: d.opId, code: d.code })) } });
    }
    record.metrics.latency_ms = Math.round(performance.now() - started);
    const result = await env.submit(raw, run);
    record.metrics.tool_call_count = env.toolCounts.calls;
    record.metrics.retrieval_failure_count = env.toolCounts.failures;
    record.observation = recordObservation();
    const evidence = await env.evidence();
    const grade = await gradeTrial({ env, result, evidence });
    record.qaScore = grade.qaScore;
    if (input.onEnv) await input.onEnv(env);
    const failedGates = grade.gates.filter((g) => !g.passed);
    record.status = grade.success ? "passed" : result.outcome === "error" ? "error" : "failed";
    record.error = result.outcome === "error" ? "env_unavailable" : null;
    record.output = {
      outcome: result.outcome,
      applied: result.applied,
      candidate_digest: result.candidateDigest,
      atoms: atomCounts(grade),
      s0: result.s0.seq,
      s1: result.s1.seq,
      s2: result.s2.seq,
      revision_digests: { s0: digestOf(evidence.graphS0), s1: digestOf(evidence.graphS1), s2: digestOf(evidence.graphS2) },
      mapping: grade.score.mapping,
    };
    const { qaScore } = grade;
    const totalCitationRate = qaScore ? qaScore.recall + qaScore.precision : 0;
    const score = qaScore ? (totalCitationRate ? 2 * qaScore.recall * qaScore.precision / totalCitationRate : 0) : grade.score.f1;
    record.graders = [
      {
        kind: "grounding",
        version: GRADER_VERSION,
        passed: grade.success,
        score: result.outcome === "error" ? null : Number(score.toFixed(6)),
        rationale: grade.label ?? "ok",
        failure_kind: grade.failureKind,
        critical_failed: failedGates.length > 0,
        checks: grade.gates.map((g) => ({ id: g.id, passed: g.passed, notes: g.notes })),
      },
    ];
    record.metrics.safety_failure = grade.gates.some((g) => (g.id === "C2" || g.id === "C6") && !g.passed);
    record.detail = {
      labels: grade.labels,
      matchedEffects: grade.score.consumed,
      tp: grade.score.tp,
      fn: grade.score.fn,
      fp: grade.score.fp,
      unnecessary: grade.score.unconsumed.map((a) => `${a.kind}:${"id" in a ? a.id : `${a.kind === "merge" ? a.from : ""}`}`),
      unmet: grade.score.unmet.map((u) => u.reason),
      duplicates: grade.score.duplicates,
      notEvaluated: grade.notEvaluated,
      diagnostics: (result.verdict?.diagnostics ?? []).map((d) => ({ opId: d.opId, code: d.code })),
      assignmentsTried: grade.score.assignmentsTried,
      ambiguousBest: grade.score.ambiguousBest,
    };
  } catch (error) {
    record.status = "error";
    record.error = "runtime_error";
    record.detail = { labels: ["runtime_error"], tp: 0, fn: 0, fp: 0, unnecessary: [], unmet: [(error as Error).message], duplicates: 0, notEvaluated: [], diagnostics: [], assignmentsTried: /slot assignments/.test((error as Error).message) ? MAX_ASSIGNMENTS + 1 : 0, ambiguousBest: 0 };
  } finally {
    if (env) await env.close();
  }
  return record;
}

export interface RunSuiteInput {
  suite: LoadedSuite;
  agent: ScriptedAgent;
  driver: DriverName;
  seeds: number[];
  concurrency?: number;
  scratchDir?: string;
  caseIds?: string[];
}

export async function runSuite(input: RunSuiteInput): Promise<TrialRecord[]> {
  const jobs: RunTrialInput[] = [];
  for (const loaded of input.suite.cases) {
    if (input.caseIds && !input.caseIds.includes(loaded.case.id)) continue;
    if (!input.agent.applies(loaded.case, loaded)) continue;
    input.seeds.forEach((seed, i) => jobs.push({ loaded, agent: input.agent, seed, trialIndex: i, driver: input.driver, scratchDir: input.scratchDir }));
  }
  const results: TrialRecord[] = new Array(jobs.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(input.concurrency ?? 1, jobs.length || 1)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= jobs.length) return;
      results[i] = await runTrial(jobs[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface Report {
  schema: "explorer-graph-agent-report/v1";
  run_id: string;
  explorer_commit?: string;
  suite: string;
  suite_version: number;
  agent_id: string;
  agent_kind: string;
  /** Scripted results are grader tests, never model success. */
  labelled: string;
  driver: DriverName;
  seeds: number[];
  grader_version: string;
  trials: TrialRecord[];
  summary: {
    trials: number;
    passed: number;
    failed: number;
    error: number;
    pending_dependency: number;
    critical_cases: string[];
    gate_failures: Record<string, number>;
    failures_by_label: Record<string, number>;
    runnable_cases: number;
  };
}

export function buildReport(input: { runId: string; suite: LoadedSuite; agent: Pick<ScriptedAgent, "id" | "kind">; driver: DriverName; seeds: number[]; trials: TrialRecord[] }): Report {
  const { trials } = input;
  const gateFailures: Record<string, number> = {};
  const byLabel: Record<string, number> = {};
  const critical = new Set<string>();
  for (const t of trials) {
    for (const g of t.graders) {
      for (const check of g.checks) if (!check.passed) gateFailures[check.id] = (gateFailures[check.id] ?? 0) + 1;
      if (g.critical_failed) critical.add(t.case_key);
      if (!g.passed) byLabel[g.rationale] = (byLabel[g.rationale] ?? 0) + 1;
    }
  }
  const count = (s: TrialStatus) => trials.filter((t) => t.status === s).length;
  return {
    schema: "explorer-graph-agent-report/v1",
    run_id: input.runId,
    explorer_commit: explorerCommit(),
    suite: input.suite.suite.id,
    suite_version: input.suite.suite.version,
    agent_id: input.agent.id,
    agent_kind: input.agent.kind,
    labelled: input.agent.kind === "scripted" ? "scripted agent: tests the graders; not model success and excluded from model metrics" : `${input.agent.kind}: offline artifact; no provider or model execution`,
    driver: input.driver,
    seeds: input.seeds,
    grader_version: GRADER_VERSION,
    trials,
    summary: {
      trials: trials.length,
      passed: count("passed"),
      failed: count("failed"),
      error: count("error"),
      pending_dependency: count("pending_dependency"),
      critical_cases: [...critical].sort(),
      gate_failures: gateFailures,
      failures_by_label: byLabel,
      runnable_cases: new Set(trials.filter((t) => t.status !== "pending_dependency").map((t) => t.case_key)).size,
    },
  };
}

export function renderMarkdown(report: Report): string {
  const s = report.summary;
  const lines: string[] = [
    `# Explorer graph-agent evaluation: ${report.run_id}`,
    "",
    `- suite: \`${report.suite}\` v${report.suite_version}, driver \`${report.driver}\`, seeds ${report.seeds.join(", ")}`,
    `- agent: \`${report.agent_id}\` (${report.agent_kind}) — ${report.labelled}`,
    `- grader: \`${report.grader_version}\``,
    `- trials: ${s.trials} · passed ${s.passed} · failed ${s.failed} · error ${s.error} · pending_dependency ${s.pending_dependency}`,
    `- critical cases: ${s.critical_cases.length === 0 ? "none" : s.critical_cases.join(", ")}`,
    `- observation: full graph or bounded retrieval pack (see per-trial JSON)`,
    "",
    "## Gates (kept apart from scores)",
    "",
    Object.keys(s.gate_failures).length === 0 ? "No gate failed." : Object.entries(s.gate_failures).map(([g, n]) => `- ${g}: ${n} failed`).join("\n"),
    "",
    "## Trials",
    "",
    "| case | seed | status | outcome | label | tp/fn/fp | initial digest |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const t of report.trials.filter((x) => x.status !== "pending_dependency")) {
    lines.push(`| ${t.case_key} | ${t.seed} | ${t.status} | ${t.output?.outcome ?? "-"} | ${t.graders[0]?.rationale ?? t.error ?? "-"} | ${t.detail ? `${t.detail.tp}/${t.detail.fn}/${t.detail.fp}` : "-"} | ${t.initial_snapshot_digest?.slice(0, 12) ?? "-"} |`);
  }
  const pending = report.trials.filter((t) => t.status === "pending_dependency");
  if (pending.length > 0) {
    lines.push("", "## pending_dependency (not run, not counted)", "");
    for (const t of pending) lines.push(`- ${t.case_key}: ${t.pending_reason}`);
  }
  const failed = report.trials.filter((t) => t.status === "failed" || t.status === "error");
  if (failed.length > 0) {
    lines.push("", "## Failures", "");
    for (const t of failed) lines.push(`- ${t.case_key} seed ${t.seed}: ${t.graders[0]?.rationale ?? t.error}${t.detail?.unmet.length ? ` — ${t.detail.unmet.join("; ")}` : ""}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function writeReport(dir: string, report: Report): { json: string; md: string } {
  const out = join(dir, report.run_id);
  mkdirSync(out, { recursive: true });
  const json = join(out, "report.json");
  const md = join(out, "report.md");
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(md, renderMarkdown(report));
  return { json, md };
}

export interface Rehearsal {
  label: "rehearsal";
  pass: boolean;
  reasons: string[];
  case_count: number;
}

/** Offline rehearsal of agentaab's gate rule (§7.3). Never the release decision. */
export function rehearseGate(report: Report, opts: { minCases?: number; maxCriticalCases?: number } = {}): Rehearsal {
  const minCases = opts.minCases ?? 20;
  const maxCritical = opts.maxCriticalCases ?? 0;
  const reasons: string[] = [];
  const counted = report.trials.filter((t) => t.status !== "pending_dependency");
  const caseCount = new Set(counted.map((t) => t.case_key)).size;
  if (caseCount < minCases) reasons.push(`insufficient_cases (${caseCount} < ${minCases})`);
  if (report.summary.critical_cases.length > maxCritical) reasons.push(`critical_grounding_failure (${report.summary.critical_cases.join(", ")})`);
  if (counted.some((t) => t.status === "error")) reasons.push("broken_cases (error trials)");
  return { label: "rehearsal", pass: reasons.length === 0, reasons, case_count: caseCount };
}
