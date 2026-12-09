import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { builtFixture } from "../fixtures/retrievalDb";
import { hashTables, type Driver, type Reply } from "./driver";

const root = process.cwd();
/** Copies every row of the built fixture into the freshly migrated local D1 file (bound values, so no statement-size limit). */
function seedLocalFile(target: string, fixtureFile: string): void {
  const sqlite = new DatabaseSync(target);
  sqlite.exec("PRAGMA foreign_keys = OFF");
  sqlite.exec(`ATTACH DATABASE '${fixtureFile.replace(/'/g, "''")}' AS fx`);
  const tables = (sqlite.prepare(`SELECT name FROM fx.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`).all() as Array<{ name: string }>).map((t) => t.name);
  sqlite.exec("BEGIN");
  for (const t of tables) sqlite.exec(`INSERT INTO main."${t}" SELECT * FROM fx."${t}"`);
  sqlite.exec("COMMIT");
  sqlite.close();
}

const wrangler = (args: string[], cwd = root) => spawnSync("pnpm", ["exec", "wrangler", ...args], { cwd, encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } });

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

/**
 * Starts `wrangler dev` (local mode, fresh state, no Cloudflare account or resources) on the repository's own entry,
 * seeds the fixture by copying its rows into the local D1 file, and talks to it over HTTP.
 * Uses the dev-only entry (`worker/dev.ts`, fixed local identity) so the harness never needs an Access token.
 */
export async function localD1Driver(): Promise<Driver> {
  const { file, fixture } = await builtFixture();
  const state = join(root, ".wrangler", `accept-retrieval-${process.pid}`);
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state, { recursive: true });
  const config = join(state, "wrangler.accept.jsonc");
  // The dev-only entry of wrangler.dev.jsonc (worker/dev.ts, fixed local identity) and its D1 binding, minus the static-assets block (this harness only calls /api).
  writeFileSync(config, JSON.stringify({ name: "explorer-accept", main: join(root, "worker", "dev.ts"), compatibility_date: "2026-10-20", d1_databases: [{ binding: "DB", database_name: "explorer", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: join(root, "migrations") }] }));
  const persist = join(state, "persist");
  const migrate = wrangler(["d1", "migrations", "apply", "DB", "--local", "--config", config, "--persist-to", persist]);
  if (migrate.status !== 0) throw new Error(`local migrations failed:\n${migrate.stdout}\n${migrate.stderr}`);
  // The harness's own throwaway local state: write the migrated D1 file directly, before the dev server opens it.
  const dir = join(persist, "v3", "d1", "miniflare-D1DatabaseObject");
  const localFile = join(dir, readdirSync(dir).find((f) => f.endsWith(".sqlite"))!);
  seedLocalFile(localFile, file);

  const port = await freePort();
  const server: ChildProcess = spawn("pnpm", ["exec", "wrangler", "dev", "--local", "--config", config, "--persist-to", persist, "--port", String(port), "--ip", "127.0.0.1"], { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  let serverLog = "";
  server.stdout?.on("data", (d) => (serverLog += d));
  server.stderr?.on("data", (d) => (serverLog += d));
  const base = `http://127.0.0.1:${port}/api`;
  const started = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${base}/revisions/head`);
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() - started > 120_000 || server.exitCode !== null) throw new Error(`wrangler dev did not start:\n${serverLog.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 500));
  }

  const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    const res = await fetch(`${base}${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const sqliteFile = () => {
    const dir = join(persist, "v3", "d1", "miniflare-D1DatabaseObject");
    return join(dir, readdirSync(dir).find((f) => f.endsWith(".sqlite"))!);
  };
  return {
    name: "local-d1",
    authMode: "dev-entry",
    fixture,
    post: (op, body) => call("POST", `/graph/${op}`, body),
    async postWithBarrier(op, body, edit) {
      // No barrier over HTTP: the commit is issued just before the request (§13.3 S2).
      await edit();
      return { reply: await call("POST", `/graph/${op}`, body), barrier: "before-request" };
    },
    patchNode: (id, patch) => call("PATCH", `/nodes/${id}`, patch),
    head: async () => ((await call("GET", "/revisions/head")).body as { seq: number }).seq,
    tableHash: async () => {
      const sqlite = new DatabaseSync(sqliteFile(), { readOnly: true });
      try {
        return hashTables(sqlite);
      } finally {
        sqlite.close();
      }
    },
    takeStatementLog: () => [],
    async close() {
      server.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 500));
      rmSync(state, { recursive: true, force: true });
    },
  };
}
