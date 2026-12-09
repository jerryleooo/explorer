import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface App {
  url: string;
  stop: () => Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** A real `vite dev` server over a freshly migrated, throwaway local D1. */
export async function startApp(): Promise<App> {
  const state = mkdtempSync(join(tmpdir(), "explorer-e2e-"));
  const env = { ...process.env, CI: "1", EXPLORER_PERSIST_DIR: state };
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", state], { env, stdio: "pipe" });
  const port = await freePort();
  const url = `http://localhost:${port}`;
  const child = spawn("npx", ["vite", "dev", "--port", String(port), "--strictPort"], { env, detached: true, stdio: "pipe" });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  const stop = async () => {
    const exited = new Promise((resolve) => (child.exitCode === null ? child.once("exit", resolve) : resolve(null)));
    if (child.exitCode === null) process.kill(-child.pid!, "SIGTERM");
    await exited;
    rmSync(state, { recursive: true, force: true });
  };
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${url}/api/graph`)).ok) return { url, stop };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await stop();
  throw new Error(`dev server did not start:\n${log}`);
}
