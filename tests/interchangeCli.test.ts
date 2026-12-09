import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { main } from "../scripts/egf";
import { FileSqliteDatabase } from "../scripts/lib/nodeSqliteDb";
import { seedGraphF } from "./fixtures/graphF";
import { readdirSync } from "node:fs";

let dir: string;
let dbPath: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "egf-cli-"));
  dbPath = join(dir, "local.sqlite");
  const raw = new DatabaseSync(dbPath);
  const migrations = join(import.meta.dirname, "..", "migrations");
  for (const file of readdirSync(migrations).sort()) raw.exec(readFileSync(join(migrations, file), "utf8"));
  raw.close();
  const db = new FileSqliteDatabase(dbPath);
  await seedGraphF(new SqlGraphRepository(db));
  db.close();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("egf CLI", () => {
  it("exports a deterministic snapshot from a local SQLite file and validates it", async () => {
    const a = join(dir, "a.egf.json");
    const b = join(dir, "b.egf.json");
    expect(await main(["export", "snapshot", "--db", dbPath, "--deterministic", "--layout", "-o", a])).toBe(0);
    expect(await main(["export", "snapshot", "--db", dbPath, "--deterministic", "--layout", "-o", b])).toBe(0);
    expect(readFileSync(a, "utf8")).toBe(readFileSync(b, "utf8"));
    expect(await main(["validate", a])).toBe(0);
  });

  it("validate exits 1 for an invalid artifact and 2 for bad usage", async () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ nope");
    expect(await main(["validate", bad])).toBe(1);
    expect(await main(["validate", join(dir, "missing.json")])).toBe(2);
    expect(await main(["export", "snapshot"])).toBe(2);
    expect(await main(["bogus"])).toBe(2);
  });

  it("lists the published schemas", async () => {
    expect(await main(["schemas"])).toBe(0);
  });
});
