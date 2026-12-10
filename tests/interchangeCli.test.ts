import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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

  it("exports a deterministic archive as a ZIP and as a directory, and validates both", async () => {
    const zipA = join(dir, "a.egf.zip");
    const zipB = join(dir, "b.egf.zip");
    const folder = join(dir, "archive-dir");
    expect(await main(["export", "archive", "--db", dbPath, "--deterministic", "-o", zipA])).toBe(0);
    // The first export wrote the baseline and namespace; from here on the same data gives the same bytes.
    expect(await main(["export", "archive", "--db", dbPath, "--deterministic", "-o", zipB])).toBe(0);
    expect(readFileSync(zipA).equals(readFileSync(zipB))).toBe(true);
    expect(await main(["export", "archive", "--db", dbPath, "--deterministic", "-o", folder])).toBe(0);
    expect(await main(["validate", zipA])).toBe(0);
    expect(await main(["validate", folder])).toBe(0);
    expect(readdirSync(folder).sort()).toEqual(["audit", "conversations", "graph", "history", "manifest.json", "proposals", "sources", "state", "view"]);
    // Refuses to write into a directory that already has content.
    expect(await main(["export", "archive", "--db", dbPath, "-o", folder])).toBe(1);
    expect(await main(["export", "archive", "--db", dbPath])).toBe(2);
  });

  it("validates a directory archive strictly: edits, extra files and symlinks are reported", async () => {
    const folder = join(dir, "strict");
    await main(["export", "archive", "--db", dbPath, "--deterministic", "-o", folder]);
    const nodes = join(folder, "graph", "nodes.jsonl");
    writeFileSync(nodes, `${readFileSync(nodes, "utf8")}\n`);
    expect(await main(["validate", folder, "--json"])).toBe(1);
    expect(vi.mocked(console.log).mock.calls.at(-1)![0]).toContain("DIGEST_MISMATCH");
    const clean = join(dir, "strict2");
    await main(["export", "archive", "--db", dbPath, "--deterministic", "-o", clean]);
    writeFileSync(join(clean, "extra.txt"), "x");
    expect(await main(["validate", clean, "--json"])).toBe(1);
    expect(vi.mocked(console.log).mock.calls.at(-1)![0]).toContain("UNEXPECTED_ENTRY");
    const linked = join(dir, "strict3");
    await main(["export", "archive", "--db", dbPath, "--deterministic", "-o", linked]);
    symlinkSync("/etc/hosts", join(linked, "graph", "evil.jsonl"));
    expect(await main(["validate", linked, "--json"])).toBe(1);
    expect(vi.mocked(console.log).mock.calls.at(-1)![0]).toContain("UNSAFE_PATH");
  });

  it("restores an archive into a fresh migrated database, replays the key, and cleans up expired jobs", async () => {
    const archive = join(dir, "source.egf.zip");
    expect(await main(["export", "archive", "--db", dbPath, "--deterministic", "-o", archive])).toBe(0);
    const fresh = join(dir, "fresh.sqlite");
    const raw = new DatabaseSync(fresh);
    const migrations = join(import.meta.dirname, "..", "migrations");
    for (const file of readdirSync(migrations).sort()) raw.exec(readFileSync(join(migrations, file), "utf8"));
    raw.close();

    // Without the confirmation it is a usage error and nothing is written.
    expect(await main(["restore", archive, "--db", fresh])).toBe(2);
    const args = ["restore", archive, "--db", fresh, "--confirm", "restore-into-empty-workspace", "--idempotency-key", "cli-1"];
    expect(await main(args)).toBe(0);
    expect(await main(args)).toBe(0); // replay
    const check = new FileSqliteDatabase(fresh);
    expect(await check.first(`SELECT COUNT(*) AS n FROM interchange_jobs`)).toEqual({ n: 1 });
    check.close();

    // Re-exporting the restored database gives the archive back.
    const again = join(dir, "again.egf.zip");
    expect(await main(["export", "archive", "--db", fresh, "--deterministic", "-o", again])).toBe(0);
    expect(readFileSync(again).equals(readFileSync(archive))).toBe(true);
    // Into the database it came from, restore is refused (the workspace has data).
    expect(await main(["restore", archive, "--db", dbPath, "--confirm", "restore-into-empty-workspace"])).toBe(1);
    expect(await main(["cleanup", "--db", fresh])).toBe(0);
    expect(await main(["cleanup"])).toBe(2);
  });
});
