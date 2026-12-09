#!/usr/bin/env node
/**
 * Starts `vite dev` (dev entry, local identity) on a fresh, throw-away local D1 for the browser E2E.
 * The state directory is created under the OS temp dir, migrated with the repo's migrations and removed on exit.
 * Usage: node scripts/e2e-server.mjs [port]
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = process.argv[2] || "5201";
const state = mkdtempSync(join(tmpdir(), "explorer-e2e-"));
const env = { ...process.env, EXPLORER_PERSIST: state };

const migrate = spawnSync("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "-c", "wrangler.dev.jsonc", "--persist-to", state], {
  stdio: ["ignore", "ignore", "inherit"],
  env,
});
if (migrate.status !== 0) {
  rmSync(state, { recursive: true, force: true });
  process.exit(migrate.status ?? 1);
}

const vite = spawn("pnpm", ["exec", "vite", "dev", "--port", port, "--strictPort", "--host", "localhost"], { stdio: "inherit", env });
const stop = () => {
  vite.kill("SIGTERM");
  rmSync(state, { recursive: true, force: true });
};
process.on("SIGINT", () => {
  stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  stop();
  process.exit(0);
});
vite.on("exit", (code) => {
  rmSync(state, { recursive: true, force: true });
  process.exit(code ?? 0);
});
