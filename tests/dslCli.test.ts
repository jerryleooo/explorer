import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalize } from "../src/interchange/canonical";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { main } from "../scripts/egf";
import { FileSqliteDatabase } from "../scripts/lib/nodeSqliteDb";
import { seedGraphA } from "./fixtures/graphA";
import { seedGraphF, type GraphFSeed } from "./fixtures/graphF";

let dir: string;
let dbPath: string;
let seed: GraphFSeed;
let out: string[];
let err: string[];

function migrated(path: string) {
  const raw = new DatabaseSync(path);
  const migrations = join(import.meta.dirname, "..", "migrations");
  for (const file of readdirSync(migrations).sort()) raw.exec(readFileSync(join(migrations, file), "utf8"));
  raw.close();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "egdl-cli-"));
  dbPath = join(dir, "local.sqlite");
  migrated(dbPath);
  const db = new FileSqliteDatabase(dbPath);
  seed = await seedGraphF(new SqlGraphRepository(db));
  db.close();
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

describe("egf CLI — EGDL (#17)", () => {
  it("exports a snapshot as text, `dsl to-json` equals the JSON export (P1), and `fmt --check` is clean", async () => {
    const text = join(dir, "graph.egdl");
    const json = join(dir, "graph.egf.json");
    const back = join(dir, "back.egf.json");
    expect(await main(["export", "snapshot", "--db", dbPath, "--deterministic", "--layout", "--format", "egdl", "-o", text])).toBe(0);
    expect(await main(["export", "snapshot", "--db", dbPath, "--deterministic", "--layout", "-o", json])).toBe(0);
    expect(await main(["dsl", "to-json", text, "-o", back])).toBe(0);
    expect(canonicalize(JSON.parse(readFileSync(back, "utf8")))).toBe(canonicalize(JSON.parse(readFileSync(json, "utf8"))));
    expect(await main(["fmt", "--check", text])).toBe(0);
    expect(await main(["validate", text])).toBe(0);
    expect(out.join("\n")).toContain("unedited-export");
  });

  it("`dsl from-json` prints the same text as the export, and refuses an invalid artifact", async () => {
    const json = join(dir, "graph.egf.json");
    const text = join(dir, "graph.egdl");
    const viaFromJson = join(dir, "via.egdl");
    await main(["export", "snapshot", "--db", dbPath, "--deterministic", "-o", json]);
    await main(["export", "snapshot", "--db", dbPath, "--deterministic", "--format", "egdl", "-o", text]);
    expect(await main(["dsl", "from-json", json, "-o", viaFromJson])).toBe(0);
    expect(readFileSync(viaFromJson, "utf8")).toBe(readFileSync(text, "utf8"));
    const bad = join(dir, "bad.egf.json");
    writeFileSync(bad, '{"format":"explorer-graph"}');
    expect(await main(["dsl", "from-json", bad])).toBe(1);
    expect(await main(["dsl", "from-json", json, "--profile", "terse"])).toBe(2);
  });

  it("`fmt` rewrites an unformatted file in place and `--check` then passes; broken text exits 1 with line:column", async () => {
    const text = join(dir, "p.egdl");
    await main(["export", "snapshot", "--db", dbPath, "--deterministic", "--format", "egdl", "-o", text]);
    const messy = readFileSync(text, "utf8").replace("\n  status", "\n      status");
    writeFileSync(text, messy);
    expect(await main(["fmt", "--check", text])).toBe(1);
    expect(await main(["fmt", text])).toBe(0);
    expect(await main(["fmt", "--check", text])).toBe(0);
    writeFileSync(text, "egdl 1.0 graph\nnode n question\n");
    err.length = 0;
    expect(await main(["fmt", text])).toBe(1);
    expect(err.join("\n")).toMatch(/p\.egdl:2:\d+ /);
  });

  it("the committed fixtures are formatted", async () => {
    const dirPath = join(import.meta.dirname, "fixtures", "egdl");
    const files = readdirSync(dirPath).filter((f) => f.endsWith(".egdl")).map((f) => join(dirPath, f));
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(await main(["fmt", "--check", ...files])).toBe(0);
    for (const file of files) expect(await main(["validate", file]), file).toBe(0);
  });

  it("imports a text patch as ONE draft proposal with --dry-run writing nothing, then for real; locations on rejection", async () => {
    const jsonPath = join(dir, "graph.egf.json");
    await main(["export", "snapshot", "--db", dbPath, "--deterministic", "-o", jsonPath]);
    const snap = JSON.parse(readFileSync(jsonPath, "utf8"));
    const target = seed.ids.c as string; // fixed seeded node: UUID order of snapshot nodes is random
    expect(snap.nodes.find((n: { id: string; confidence?: unknown }) => n.id === target)?.confidence ?? null).toBeNull();
    const patch = join(dir, "patch.egdl");
    writeFileSync(
      patch,
      `egdl 1.0 patch profile=full\nnamespace ${snap.namespace}\ngenerator explorer "0.1.0" schema-level "0007"\nbase ${snap.revision.seq} ${snap.revision.revisionId}\n\nop a: update node ${target} set confidence 0.31 expect confidence null\n`,
    );
    const count = () => {
      const raw = new DatabaseSync(dbPath);
      const n = (raw.prepare("SELECT COUNT(*) AS n FROM proposals").get() as { n: number }).n;
      raw.close();
      return n;
    };
    const before = count();
    expect(await main(["import", patch, "--db", dbPath, "--dry-run"])).toBe(0);
    expect(count()).toBe(before);
    expect(await main(["import", patch, "--db", dbPath]), `${err.join("\n")}\n${out.join("\n")}`).toBe(0);
    expect(count()).toBe(before + 1);
    expect(out.join("\n")).toMatch(/proposal_created\s+proposal=/);

    const broken = join(dir, "broken.egdl");
    writeFileSync(broken, `egdl 1.0 patch profile=full\nnamespace x\nbase 0 r\nop a: remove node n\n  approved\n`);
    err.length = 0;
    expect(await main(["import", broken, "--db", dbPath])).toBe(1);
    expect(err.join("\n")).toMatch(/FORGED_APPROVAL .*broken\.egdl:5:3/);
    expect(count()).toBe(before + 1);
  });

  it("imports an exported graph document into another workspace as a reviewable draft", async () => {
    const text = join(dir, "graph.egdl");
    await main(["export", "snapshot", "--db", dbPath, "--deterministic", "--format", "egdl", "-o", text]);
    const other = join(dir, "other.sqlite");
    migrated(other);
    const db = new FileSqliteDatabase(other);
    await seedGraphA(new SqlGraphRepository(db));
    db.close();
    expect(await main(["import", text, "--db", other])).toBe(0);
    expect(out.join("\n")).toMatch(/proposal_created/);
  });

  it("readable profile: export, fmt, validate (with and without --db), dry-run and import of an edit", async () => {
    const text = join(dir, "readable.egdl");
    expect(await main(["export", "snapshot", "--db", dbPath, "--deterministic", "--format", "egdl", "--profile", "readable", "-o", text])).toBe(0);
    expect(readFileSync(text, "utf8").startsWith("egdl 1.0 graph profile=readable\n")).toBe(true);
    expect(await main(["fmt", "--check", text])).toBe(0);
    // without a workspace the syntax is valid but there is nothing to compile against
    out.length = 0;
    expect(await main(["validate", text])).toBe(0);
    expect(out.join("\n")).toContain("READABLE_NEEDS_WORKSPACE");
    expect(await main(["validate", text, "--db", dbPath])).toBe(0);
    // `dsl to-json` has no JSON form for a readable graph
    expect(await main(["dsl", "to-json", text])).toBe(1);
    // an edit: change a confidence
    const edited = join(dir, "edited.egdl");
    writeFileSync(edited, readFileSync(text, "utf8").replace("  confidence 0.6\n", "  confidence 0.9\n"));
    out.length = 0;
    expect(await main(["import", edited, "--db", dbPath, "--dry-run"])).toBe(0);
    expect(out.join("\n")).toContain("update_node");
    const proposals = () => {
      const raw = new DatabaseSync(dbPath);
      const n = (raw.prepare("SELECT COUNT(*) AS n FROM proposals").get() as { n: number }).n;
      raw.close();
      return n;
    };
    const before = proposals();
    // the dry run reports the would-be proposal's per-op state and the digest that identifies it
    const detail = JSON.parse(out.join("\n").slice(out.join("\n").indexOf("{"))).detail;
    expect(detail.ops.map((o: { state: string }) => o.state)).toEqual(["pending"]);
    expect(detail.previewDigest).toMatch(/^sha256:/);
    // a digest that is not the current preview writes nothing
    out.length = 0;
    expect(await main(["import", edited, "--db", dbPath, "--expected-preview-digest", "sha256:" + "0".repeat(64)])).toBe(1);
    expect(proposals()).toBe(before);
    out.length = 0;
    expect(await main(["import", edited, "--db", dbPath, "--expected-preview-digest", detail.previewDigest])).toBe(0);
    expect(proposals()).toBe(before + 1);
    // a readable patch from JSON
    const json = join(dir, "g.egf.json");
    await main(["export", "snapshot", "--db", dbPath, "--deterministic", "-o", json]);
    expect(await main(["dsl", "from-json", json, "--profile", "readable", "-o", join(dir, "from-json.egdl")])).toBe(0);
    expect(readFileSync(join(dir, "from-json.egdl"), "utf8")).toBe(readFileSync(text, "utf8"));
  });

  it("a rejected import (#6 admission) leaves a fresh database exactly as it was", async () => {
    const fresh = join(dir, "fresh.sqlite");
    migrated(fresh);
    const counts = () => {
      const raw = new DatabaseSync(fresh);
      const n = ["workspaces", "graph_revisions", "graph_cursors", "proposals", "interchange_jobs"].map((t) => (raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n).join(",");
      raw.close();
      return n;
    };
    const before = counts();
    const bad = join(dir, "blank.egdl");
    writeFileSync(bad, 'egdl 1.0 graph profile=readable\nnamespace 00000000-0000-4000-8000-000000000001\n\nnode n question "   "\n');
    expect(await main(["import", bad, "--db", fresh])).toBe(1);
    expect(counts()).toBe(before);
    const good = join(dir, "good.egdl");
    writeFileSync(good, 'egdl 1.0 graph profile=readable\nnamespace 00000000-0000-4000-8000-000000000001\n\nnode n question "Fine"\n');
    expect(await main(["import", good, "--db", fresh])).toBe(0);
    expect(counts()).not.toBe(before);
  });

  it("a rejected patch import does not mint the namespace of a workspace that has history but none", async () => {
    const count = () => {
      const raw = new DatabaseSync(dbPath);
      const n = (raw.prepare(`SELECT COUNT(*) AS n FROM workspaces`).get() as { n: number }).n;
      raw.close();
      return n;
    };
    expect(count()).toBe(0);
    const bad = join(dir, "bad-patch.egdl");
    writeFileSync(bad, 'egdl 1.0 patch profile=readable\nnamespace 00000000-0000-4000-8000-000000000003\nbase 0 unknown\n\nop a: add node $x question "   "\n');
    expect(await main(["import", bad, "--db", dbPath])).toBe(1);
    expect(count()).toBe(0);
  });

  it("a stale --expected-preview-digest writes nothing, on a fresh database and on one with history but no namespace", async () => {
    const fresh = join(dir, "fresh2.sqlite");
    migrated(fresh);
    const counts = (path: string) => {
      const raw = new DatabaseSync(path);
      const n = ["workspaces", "graph_revisions", "graph_cursors", "proposals", "interchange_jobs"].map((t) => (raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n).join(",");
      raw.close();
      return n;
    };
    const doc = join(dir, "first.egdl");
    writeFileSync(doc, 'egdl 1.0 graph profile=readable\nnamespace 00000000-0000-4000-8000-000000000004\n\nnode n question "Fine"\n');
    for (const path of [fresh, dbPath]) {
      const before = counts(path);
      expect(await main(["import", doc, "--db", path, "--expected-preview-digest", `sha256:${"0".repeat(64)}`])).toBe(1);
      expect(counts(path)).toBe(before);
    }
    // the digest of the dry run confirms the same import, and what is created is what was previewed
    out.length = 0;
    expect(await main(["import", doc, "--db", fresh, "--dry-run"])).toBe(0);
    const preview = JSON.parse(out.join("\n"));
    expect(preview.detail.previewDigest).toMatch(/^sha256:/);
    out.length = 0;
    expect(await main(["import", doc, "--db", fresh, "--expected-preview-digest", preview.detail.previewDigest])).toBe(0);
    expect(out.join("\n")).toContain(`digest=${preview.detail.artifactDigest}`);
  });
});
