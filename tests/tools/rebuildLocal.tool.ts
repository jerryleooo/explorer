import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { ensureRetrievalReady } from "../../src/retrieval/searchIndex";
import { NodeSqliteDatabase } from "../nodeSqlite";

/**
 * `pnpm search:rebuild:local [--db <sqlite file>]` — loops `ensureRetrievalReady` with no step limit until the index is
 * ready, independent of any request budget (§14.1). Operates on the local wrangler D1 file only; never a remote database.
 */
function localD1File(): string {
  const explicit = process.env.SEARCH_DB;
  if (explicit) return explicit;
  const dir = join(process.cwd(), ".wrangler", "state", "v3", "d1", "miniflare-D1DatabaseObject");
  if (!existsSync(dir)) throw new Error(`no local D1 state at ${dir}; run \`pnpm db:migrate:local\` first or pass --db <file>`);
  const files = readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
  if (files.length !== 1) throw new Error(`expected one local D1 file in ${dir}, found ${files.length}; pass --db <file>`);
  return join(dir, files[0]!);
}

it("rebuilds the local search index", async () => {
  const file = localD1File();
  const sqlite = new DatabaseSync(file);
  sqlite.exec("PRAGMA foreign_keys = ON");
  const db = new NodeSqliteDatabase(sqlite);
  const workspaces = (await db.all<{ workspace_id: string }>(`SELECT DISTINCT workspace_id FROM graph_revisions`)).map((r) => r.workspace_id);
  if (workspaces.length === 0) workspaces.push("default");
  for (const ws of workspaces) {
    const started = Date.now();
    const result = await ensureRetrievalReady(db, ws, { maxSteps: Infinity });
    console.log(`search index for "${ws}": ${result.status} after ${result.steps} steps through seq ${result.indexedThroughSeq} (${Date.now() - started} ms) in ${file}`);
    if (result.status !== "ready") throw new Error(`index for ${ws} is ${result.status}`);
  }
  sqlite.close();
});
