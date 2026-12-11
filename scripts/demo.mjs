#!/usr/bin/env node
// `pnpm demo` (#29 §3.3): a sample workspace on its own local database, with a persistent "not your data" banner.
//   pnpm demo            start (and seed on first run); data persists between runs
//   pnpm demo --reset    throw the sample database away and start again
// Env: DEMO_PORT (default 5199), DEMO_STATE_DIR (default node_modules/.tmp/demo-d1; must be inside node_modules/.tmp, and a marked demo directory or empty). Local only: no network, no AI, no account.
import { spawn, spawnSync } from "node:child_process";
import { prepareDemoDir, recordDemoDatabase } from "./demoState.mjs";
import { seedDemo, waitForDemo } from "./demoSeed.mjs";

const port = Number(process.env.DEMO_PORT ?? 5199);
const base = `http://localhost:${port}`;

// The state directory must be a marked, demo-owned subdirectory of node_modules/.tmp; --reset never deletes anything else.
let state;
try {
  state = prepareDemoDir(process.env.DEMO_STATE_DIR ?? "node_modules/.tmp/demo-d1", { reset: process.argv.includes("--reset") || process.env.DEMO_RESET === "1" });
} catch (e) {
  console.error(String(e instanceof Error ? e.message : e));
  process.exit(2);
}

const migrate = spawnSync("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "-c", "wrangler.demo.jsonc", "--persist-to", state], { stdio: "inherit" });
if (migrate.status !== 0) process.exit(migrate.status ?? 1);
try {
  recordDemoDatabase(state);
} catch (e) {
  console.error(String(e instanceof Error ? e.message : e));
  process.exit(2);
}

const server = spawn("pnpm", ["exec", "vite", "dev", "--port", String(port), "--strictPort", "--host", "localhost"], {
  stdio: "inherit",
  env: { ...process.env, EXPLORER_DEMO: "1", EXPLORER_PERSIST_DIR: state },
});
const stop = () => server.kill("SIGTERM");
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
server.on("exit", (code) => process.exit(code ?? 0));

try {
  await waitForDemo(base);
  const result = await seedDemo(base);
  console.log(`\nDEMO_READY Sample workspace ${result === "seeded" ? "seeded" : "already seeded (kept; use --reset to start over)"} → ${base}`);
  console.log("This is a sample, not your data. It lives in", state, "and is never merged into another workspace.");
} catch (e) {
  console.error(String(e instanceof Error ? e.message : e));
  stop();
  process.exitCode = 1;
}
