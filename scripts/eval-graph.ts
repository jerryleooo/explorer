/**
 * `pnpm eval:graph` — local runner for the graph-agent evaluation environment (#26, slice 1).
 * Deterministic and offline: scripted agents only, local databases only, no network, no paid model calls.
 */
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { SCRIPTED_AGENTS, findAgent } from "../src/evalEnv/agents";
import { caseJsonSchema } from "../src/evalEnv/caseSchema";
import { DRIVERS, type DriverName } from "../src/evalEnv/drivers";
import { buildManifest, lintSuite } from "../src/evalEnv/lint";
import { buildReport, rehearseGate, renderMarkdown, runSuite, writeReport, type Report } from "../src/evalEnv/runner";
import { DEFAULT_SUITE_ROOT, loadSuite } from "../src/evalEnv/suite";
import { legacyAgent, replayAgent } from "../src/evalEnv/replay";
import { platformCases, platformTrials } from "../src/evalEnv/platformExport";
import { exportDogfoodBundleV1 } from "../src/evalEnv/semanticGrade";
import { runValidatorSet } from "../src/evalEnv/validatorSet";

const RUNS_DIR = resolve("eval-runs");

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function parseSeeds(spec: string | undefined): number[] {
  if (!spec) return [1];
  const range = /^(\d+)\.\.(\d+)$/.exec(spec);
  if (range) return Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) => Number(range[1]) + i);
  return spec.split(",").map((s) => Number(s));
}

const USAGE = `usage: pnpm eval:graph <command>
  lint
  validator [--driver node|node-file|d1shim|local-d1]
  run --agent scripted:<name>|replay:<file>|legacy:<file> --suite dev [--driver node|node-file|d1shim|local-d1] [--seeds 1..N] [--concurrency N] [--case <id>]
  export <report.json>
  export-semantic <report.json> [--out <file>]
  platform-check --agentaab <checkout> <baseline.json> <candidate.json>
  gate --rehearse <report.json | run-id>
  manifest [--write]        regenerate suite.json from the case files
  schema [--write]          regenerate schema/case.v1.json from src/evalEnv/caseSchema.ts
  --clean                   remove scratch databases
Live evaluation and held-out release runs require the pending approvals in docs/eval-graph-agent.md.`;

export async function main(args: string[]): Promise<number> {
  const [command] = args;
  if (!command || command === "--help") {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  if (command === "--clean") {
    let n = 0;
    for (const name of readdirSync(tmpdir())) {
      if (name.startsWith("explorer-eval-")) {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
        n += 1;
      }
    }
    console.log(`removed ${n} scratch directories`);
    return 0;
  }
  if (command === "lint") {
    const { errors, warnings } = await lintSuite();
    for (const w of warnings) console.log(`warn  ${w}`);
    for (const e of errors) console.log(`error ${e}`);
    console.log(errors.length === 0 ? `lint ok (${loadSuite().cases.length} cases)` : `lint failed: ${errors.length} error(s)`);
    return errors.length === 0 ? 0 : 1;
  }
  if (command === "manifest") {
    const manifest = buildManifest(loadSuite());
    if (args.includes("--write")) writeFileSync(join(DEFAULT_SUITE_ROOT, "suite.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    else console.log(JSON.stringify(manifest, null, 2));
    return 0;
  }
  if (command === "schema") {
    const text = `${JSON.stringify(caseJsonSchema(), null, 2)}\n`;
    if (args.includes("--write")) writeFileSync(join(DEFAULT_SUITE_ROOT, "schema", "case.v1.json"), text);
    else console.log(text);
    return 0;
  }
  if (command === "validator") {
    const driver = (flag(args, "--driver") ?? "node") as DriverName;
    if (!DRIVERS.includes(driver)) return fail(`unknown driver ${driver}`);
    const outcomes = await runValidatorSet(loadSuite(), driver);
    for (const o of outcomes) console.log(`${o.status.padEnd(7)} ${o.id}${o.status === "passed" ? "" : ` — ${o.detail}`}`);
    return outcomes.some((o) => o.status === "failed") ? 1 : 0;
  }
  if (command === "export") {
    if (!args[1]) return fail("export requires a report.json path");
    const report = JSON.parse(readFileSync(resolve(args[1]), "utf8")) as Report;
    console.log(JSON.stringify({ cases: platformCases(loadSuite()), trials: platformTrials(report) }, null, 2));
    return 0;
  }
  if (command === "export-semantic") {
    if (!args[1]) return fail("export-semantic requires a report.json path");
    const report = JSON.parse(readFileSync(resolve(args[1]), "utf8")) as Report;
    const bundle = exportDogfoodBundleV1(loadSuite(), report);
    const json = `${JSON.stringify(bundle, null, 2)}\n`;
    const outPath = flag(args, "--out");
    if (outPath) {
      writeFileSync(resolve(outPath), json);
      console.log(`exported ${bundle.semantic_grades.length} semantic grades to ${resolve(outPath)}`);
    } else {
      console.log(json);
    }
    return 0;
  }
  if (command === "platform-check") {
    const checkout = flag(args, "--agentaab");
    if (!checkout || args.length !== 5 || args[1] !== "--agentaab") return fail("platform-check --agentaab <checkout> <baseline.json> <candidate.json>");
    const paths = args.slice(3);
    const [baseline, candidate] = paths.map((path) => JSON.parse(readFileSync(resolve(path), "utf8")) as Report);
    if (!baseline || !candidate) return fail("both reports are required");
    const { checkPlatform } = await import("../src/evalEnv/platformCheck");
    const result = await checkPlatform(pathToFileURL(resolve(checkout, "product/contracts/eval-suite-v1.ts")), loadSuite(), baseline, candidate);
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (command === "gate") {
    const target = flag(args, "--rehearse");
    if (!target) return fail("gate requires --rehearse <report.json|run-id>: the official gate is agentaab's (never run here)");
    const path = target.endsWith(".json") ? resolve(target) : join(RUNS_DIR, target, "report.json");
    const report = JSON.parse(readFileSync(path, "utf8")) as Report;
    const result = rehearseGate(report);
    console.log(`REHEARSAL (not the release decision): ${result.pass ? "pass" : "fail"} — ${result.case_count} cases${result.reasons.length ? `; ${result.reasons.join("; ")}` : ""}`);
    return result.pass ? 0 : 1;
  }
  if (command === "run") {
    const suiteName = flag(args, "--suite") ?? "dev";
    if (suiteName !== "dev") return fail(`--suite ${suiteName} is unavailable until the P3 held-out environment is approved and configured`);
    const agentId = flag(args, "--agent");
    if (!agentId) return fail("run requires --agent scripted:<name>, replay:<file> or legacy:<file>");
    const colon = agentId.indexOf(":");
    const kind = agentId.slice(0, colon);
    const agent = kind === "legacy" || kind === "replay"
      ? (kind === "legacy" ? legacyAgent : replayAgent)(JSON.parse(readFileSync(resolve(agentId.slice(colon + 1)), "utf8")))
      : findAgent(agentId);
    if (!agent) return fail(`unknown agent ${agentId}; available: ${SCRIPTED_AGENTS.map((a) => a.id).join(", ")} (live is gated and closed)`);
    const driver = (flag(args, "--driver") ?? "node") as DriverName;
    if (!DRIVERS.includes(driver)) return fail(`unknown driver ${driver}`);
    const seeds = parseSeeds(flag(args, "--seeds"));
    const only = flag(args, "--case");
    const suite = loadSuite();
    const trials = await runSuite({ suite, agent, driver, seeds, concurrency: Number(flag(args, "--concurrency") ?? 1), caseIds: only ? [only] : undefined });
    const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${agent.id.replace(/[^a-z0-9]+/gi, "-")}-${driver}`;
    const report = buildReport({ runId, suite, agent, driver, seeds, trials });
    const out = writeReport(RUNS_DIR, report);
    console.log(renderMarkdown(report));
    console.log(`report: ${out.json}`);
    const bad = report.summary.failed + report.summary.error;
    return bad === 0 ? 0 : 1;
  }
  return fail(`unknown command ${command}\n${USAGE}`);
}

function fail(message: string): number {
  console.error(message);
  return 2;
}
