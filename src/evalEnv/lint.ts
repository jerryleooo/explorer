import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { caseJsonSchema, suiteSchema, type SuiteV1 } from "./caseSchema";
import { SuiteLoadError, loadSuite, type LoadedCase, type LoadedSuite } from "./suite";
import { GraphAgentEnv } from "./env";
import { MAX_ASSIGNMENTS } from "./score";
import { findAgent } from "./agents";
import { pendingReason, runTrial } from "./runner";
import { unresolvedRefs } from "./refs";
import { loadValidatorEntries } from "./validatorSet";

/** agentaab `SAFE_KEY` (spec §7.1). */
export const SAFE_KEY = /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/;
export const MAX_SLOTS = 7;

export interface LintResult {
  errors: string[];
  warnings: string[];
}

/**
 * Timing and shape rules on the *raw* case JSON, so a fixture is rejected with a specific reason even where the schema
 * would only say "invalid" (spec §4.3 *Event order (v1, fixed)*).
 */
export function lintRawCase(raw: unknown): string[] {
  const errors: string[] = [];
  const c = raw as {
    id?: string;
    initial?: { history?: Array<{ label: string }>; acceptedRevisionLabel?: string };
    interleave?: Array<{ afterEvent?: string }>;
    provenance?: { reviewedBy?: string[] };
    partition?: string;
  };
  const labels = ["seed", ...(c.initial?.history ?? []).map((h) => h.label)];
  const last = labels[labels.length - 1];
  if (c.initial?.acceptedRevisionLabel !== last) {
    errors.push(`${c.id}: acceptedRevisionLabel must be the last history label (${last}); a fixture that pins a non-head revision is rejected in v1 (explicit base needs #16 Phase C)`);
  }
  for (const step of c.interleave ?? []) {
    if (step.afterEvent !== "candidate_returned") errors.push(`${c.id}: interleave must run after candidate_returned (v1 timing); "${step.afterEvent}" would move head while the agent runs`);
  }
  if (!c.provenance?.reviewedBy || c.provenance.reviewedBy.length === 0) errors.push(`${c.id}: provenance.reviewedBy is required`);
  return errors;
}

export function buildManifest(suite: LoadedSuite): SuiteV1 {
  const cases = [...suite.cases]
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map((c) => {
      const reason = pendingReason(c);
      const isDev = c.case.partition === "dev";
      return {
        key: c.key,
        ...(isDev ? { id: c.case.id } : {}),
        partition: c.case.partition,
        digest: c.digest,
        ...(c.case.interleave && c.case.interleave.length > 0 ? { pending: "pending_dependency" as const, pendingReason: reason ?? undefined } : {}),
      };
    });
  return { schema: "explorer-graph-agent-suite/v1", id: "explorer-graph-agent/v1", version: suite.suite.version, graderVersion: suite.suite.graderVersion, cases };
}

function slotsAndRefs(c: LoadedCase, errors: string[]): void {
  const e = c.case.expected;
  const groups = e.alternatives && e.alternatives.length > 0 ? e.alternatives : [[]];
  for (const g of groups) {
    const specs = [...e.required, ...g, ...(e.permitted ?? [])];
    const slots = specs.filter((s) => s.effect === "node_added").map((s) => (s as { slot: string }).slot);
    if (new Set(slots).size !== slots.length) errors.push(`${c.case.id}: duplicate slot names in one evaluation group`);
    if (slots.length > MAX_SLOTS) errors.push(`${c.case.id}: ${slots.length} slots could exceed ${MAX_ASSIGNMENTS} assignments`);
    const declared = new Set(slots);
    for (const s of specs) {
      const used = s.effect === "edge_added" ? [s.from, s.to] : s.effect === "source_attached" ? [s.node] : [];
      for (const u of used) if (u.startsWith("$") && !declared.has(u.slice(1))) errors.push(`${c.case.id}: slot ${u} is used but not declared by a node_added spec`);
    }
  }
}

export async function lintSuite(root?: string): Promise<LintResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  let suite: LoadedSuite;
  try {
    suite = loadSuite(root);
  } catch (error) {
    return { errors: [error instanceof SuiteLoadError ? error.message : String(error)], warnings };
  }
  // Raw timing rules first (they carry the specific reason)
  for (const file of readdirSync(join(suite.root, "cases")).filter((f) => f.endsWith(".json"))) {
    errors.push(...lintRawCase(JSON.parse(readFileSync(join(suite.root, "cases", file), "utf8"))));
  }
  const keys = new Set<string>();
  for (const c of suite.cases) {
    const id = c.case.id;
    if (/-v\d+$/.test(id) || id.startsWith("h-")) errors.push(`${id}: id may not end in -v<digits> or start with h-`);
    if (c.case.partition === "dev" && !SAFE_KEY.test(c.key)) errors.push(`${id}: key ${c.key} violates SAFE_KEY`);
    if (c.key.length > 120) errors.push(`${id}: key longer than 120 characters`);
    if (keys.has(c.key)) errors.push(`${id}: duplicate key ${c.key}`);
    keys.add(c.key);
    if (c.case.provenance.license === "synthetic-cc0" && c.case.partition === "heldout") errors.push(`${id}: held-out bodies must not be committed`);
    slotsAndRefs(c, errors);
    const sourceRefs = new Set(c.case.sources.map((s) => s.ref));
    for (const r of c.case.task.inputSourceRefs) if (!sourceRefs.has(r)) errors.push(`${id}: task source ${r} is not a declared source`);
    if (c.case.sources.find((s) => s.ref === c.case.task.inputSourceRefs[0])?.role === "existing") errors.push(`${id}: the primary task source cannot be an existing source`);
    const inputRefs = new Set(c.case.task.inputSourceRefs);
    for (const src of c.case.sources) {
      const role = src.role ?? "task";
      if ((role === "task") !== inputRefs.has(src.ref)) errors.push(`${id}: source ${src.ref} has role ${role} but ${inputRefs.has(src.ref) ? "is" : "is not"} in task.inputSourceRefs`);
    }
    if (!c.golden) warnings.push(`${id}: no golden candidate (scripted oracle unavailable)`);
    // Fresh reset: every fixture ref used anywhere must resolve
    const env = await GraphAgentEnv.reset({ loaded: c, seed: 1, driver: "node" });
    try {
      const where = { expected: c.case.expected, history: c.case.initial.history, interleave: c.case.interleave, task: c.case.task, golden: c.golden?.oracle, goldenAlt: c.golden?.oracleAlt };
      const missing = unresolvedRefs(where, env.refs);
      if (missing.length > 0) errors.push(`${id}: unresolved fixture refs ${missing.join(", ")}`);
    } finally {
      await env.close();
    }
    const reason = pendingReason(c);
    if (reason) warnings.push(`${id}: pending (${reason})`);
    else if (c.golden) {
      for (const name of c.golden.oracleAlt ? ["scripted:oracle", "scripted:oracle-alt"] : ["scripted:oracle"]) {
        const r = await runTrial({ loaded: c, agent: findAgent(name)!, seed: 1, trialIndex: 0, driver: "node" });
        if (r.status === "failed" || r.status === "error") errors.push(`${id}: ${name} does not pass its own case (${r.status}: ${r.graders[0]?.rationale ?? r.error ?? "?"}; ${(r.detail?.unmet ?? []).join("; ")})`);
      }
      const record = await runTrial({ loaded: c, agent: findAgent("scripted:oracle")!, seed: 1, trialIndex: 0, driver: "node" });
      if (record.detail && record.detail.ambiguousBest > 1) errors.push(`${id}: slot assignment is ambiguous (${record.detail.ambiguousBest} content-distinct assignments tie); add distinguishing constraints`);
      if (record.detail && record.detail.assignmentsTried > MAX_ASSIGNMENTS) errors.push(`${id}: more than ${MAX_ASSIGNMENTS} slot assignments`);
    }
  }
  // suite.json must match the loaded cases (digests, keys, partitions) and contain no held-out bodies.
  const manifest = buildManifest(suite);
  const parsed = suiteSchema.safeParse(JSON.parse(readFileSync(join(suite.root, "suite.json"), "utf8")));
  if (parsed.success) {
    if (JSON.stringify(parsed.data.cases) !== JSON.stringify(manifest.cases)) errors.push("suite.json is out of date: run `pnpm eval:graph manifest --write`");
    if (parsed.data.graderVersion !== manifest.graderVersion) errors.push("suite.json graderVersion differs");
  }
  if (suite.cases.length < 20) errors.push(`suite has ${suite.cases.length} cases; at least 20 are required (AC2)`);
  // schema drift
  const schemaPath = join(suite.root, "schema", "case.v1.json");
  try {
    if (JSON.stringify(JSON.parse(readFileSync(schemaPath, "utf8"))) !== JSON.stringify(caseJsonSchema())) errors.push("schema/case.v1.json drifted from src/evalEnv/caseSchema.ts: run `pnpm eval:graph schema --write`");
  } catch {
    errors.push("schema/case.v1.json is missing");
  }
  for (const entry of loadValidatorEntries(suite.root)) if (!suite.cases.some((c) => c.case.id === entry.case)) errors.push(`validator entry ${entry.id} refers to unknown case ${entry.case}`);
  return { errors, warnings };
}
