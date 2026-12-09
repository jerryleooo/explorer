import { copyFileSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureRetrievalReady } from "../../src/retrieval/searchIndex";
import { NodeSqliteDatabase } from "../nodeSqlite";
import { buildRetrievalFixture, WORKSPACE, OTHER_WORKSPACE, type RetrievalFixture, type RetrievalFixtureOptions } from "./retrievalFixture";

export interface BuiltFixture {
  file: string;
  fixture: RetrievalFixture;
}

const cache = new Map<string, Promise<BuiltFixture>>();

/** Builds the synthetic graph once per process into a SQLite file (index ready); tests open private copies. */
export function builtFixture(options: RetrievalFixtureOptions = {}): Promise<BuiltFixture> {
  const key = JSON.stringify(options);
  let hit = cache.get(key);
  if (!hit) {
    hit = (async () => {
      const dir = mkdtempSync(join(tmpdir(), "explorer-retrieval-"));
      const file = join(dir, "fixture.sqlite");
      const sqlite = new DatabaseSync(file);
      sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE");
      const migrations = join(import.meta.dirname, "..", "..", "migrations");
      for (const f of readdirSync(migrations).sort()) sqlite.exec(readFileSync(join(migrations, f), "utf8"));
      const db = new NodeSqliteDatabase(sqlite);
      const fixture = await buildRetrievalFixture(db, options);
      for (const ws of [WORKSPACE, OTHER_WORKSPACE]) await ensureRetrievalReady(db, ws, { maxSteps: Infinity });
      sqlite.close();
      return { file, fixture };
    })();
    cache.set(key, hit);
  }
  return hit;
}

/** A private, writable copy of the built fixture. */
export async function openFixtureCopy(options: RetrievalFixtureOptions = {}): Promise<{ db: NodeSqliteDatabase; fixture: RetrievalFixture }> {
  const built = await builtFixture(options);
  const dir = mkdtempSync(join(tmpdir(), "explorer-retrieval-copy-"));
  const file = join(dir, "copy.sqlite");
  copyFileSync(built.file, file);
  const sqlite = new DatabaseSync(file);
  sqlite.exec("PRAGMA foreign_keys = ON");
  return { db: new NodeSqliteDatabase(sqlite), fixture: built.fixture };
}
