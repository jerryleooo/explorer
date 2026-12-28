#!/usr/bin/env node
/**
 * Runs a retrieval command-line tool (they are TypeScript and share test fixtures, so they run under vitest's loader).
 *   node scripts/run-tool.mjs accept [--driver node|d1shim|local-d1]
 *   node scripts/run-tool.mjs bench  [--driver node|d1shim|local-d1] [--runs 30]
 *   node scripts/run-tool.mjs rebuild [--db <sqlite file>]
 */
import { spawnSync } from "node:child_process";

const [tool, ...rest] = process.argv.slice(2);
const files = { accept: "acceptRetrieval", bench: "benchRetrieval", rebuild: "rebuildLocal", tools: "benchTools" };
if (!files[tool]) {
  console.error("usage: run-tool.mjs accept|bench|rebuild [--driver node|d1shim|local-d1] [--runs N] [--db file]");
  process.exit(2);
}
const opt = (name, fallback) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : fallback;
};
const env = { ...process.env, ACCEPT_DRIVER: opt("driver", "node"), BENCH_DRIVER: opt("driver", "node"), BENCH_RUNS: opt("runs", "30"), SEARCH_DB: opt("db", process.env.SEARCH_DB ?? "") };
const res = spawnSync("pnpm", ["exec", "vitest", "run", "--config", "vitest.tools.config.ts", `tests/tools/${files[tool]}.tool.ts`], { stdio: "inherit", env });
process.exit(res.status ?? 1);
