import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { builtFixture } from "../fixtures/retrievalDb";
import { hashTables, type Driver, type Reply } from "./driver";

const root = process.cwd();
const quote = (sqlite: DatabaseSync, table: string, cols: string[]): string[] => {
  const rows = sqlite.prepare(`SELECT ${cols.map((c) => `quote("${c}") AS "${c}"`).join(", ")} FROM "${table}" ORDER BY rowid`).all() as Array<Record<string, string>>;
  const out: string[] = [];
  for (let i = 0; i < rows.length; i += 25) {
    const chunk = rows.slice(i, i + 25).map((r) => `(${cols.map((c) => r[c]).join(", ")})`);
    out.push(`INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES ${chunk.join(", ")};`);
  }
  return out;
};

/** Data-only SQL dump of a migrated SQLite file, parents first. */
export function dumpData(file: string): string {
  const sqlite = new DatabaseSync(file, { readOnly: true });
  const tables = (sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`).all() as Array<{ name: string }>).map((t) => t.name);
  const lines = ["PRAGMA defer_foreign_keys = on;"];
  for (const t of tables) {
    const cols = (sqlite.prepare(`PRAGMA table_info("${t}")`).all() as Array<{ name: string }>).map((c) => c.name);
    lines.push(...quote(sqlite, t, cols));
  }
  sqlite.close();
  return lines.join("\n");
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
 * seeds the fixture by executing a data dump against the local D1, and talks to it over HTTP.
 * Uses the dev-only entry (`worker/dev.ts`, fixed local identity) so the harness never needs an Access token.
 */
export async function localD1Driver(): Promise<Driver> {
  // A smaller large-source keeps every statement of the dump under D1's statement-size limit; S1-S4 do not use it.
  const { file, fixture } = await builtFixture({ largeSourceChars: 20_000 });
  const state = join(root, ".wrangler", `accept-retrieval-${process.pid}`);
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state, { recursive: true });
  const config = join(state, "wrangler.accept.jsonc");
  // The dev-only entry of wrangler.dev.jsonc (worker/dev.ts, fixed local identity) and its D1 binding, minus the static-assets block (this harness only calls /api).
  writeFileSync(config, JSON.stringify({ name: "explorer-accept", main: join(root, "worker", "dev.ts"), compatibility_date: "2026-10-20", d1_databases: [{ binding: "DB", database_name: "explorer", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: join(root, "migrations") }] }));
  const persist = join(state, "persist");
  const migrate = wrangler(["d1", "migrations", "apply", "DB", "--local", "--config", config, "--persist-to", persist]);
  if (migrate.status !== 0) throw new Error(`local migrations failed:\n${migrate.stdout}\n${migrate.stderr}`);
  const dump = join(state, "seed.sql");
  writeFileSync(dump, dumpData(file));
  const seed = wrangler(["d1", "execute", "DB", "--local", "--config", config, "--persist-to", persist, "--file", dump]);
  if (seed.status !== 0) throw new Error(`seeding failed:\n${seed.stdout.slice(-2000)}\n${seed.stderr.slice(-2000)}`);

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
