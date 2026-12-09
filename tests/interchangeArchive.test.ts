import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "fflate";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { EXCLUDED_TABLES, RECORD_SPECS, camel, recordToRow, rowToRecord, unmappedColumns } from "../src/interchange/archive/codec";
import { entryDigest, manifestDigestOf, recordContentDigest } from "../src/interchange/archive/manifest";
import { validateArchiveFiles } from "../src/interchange/archive/validate";
import { encodeZip, readZip, writeZip, type ArchiveFiles } from "../src/interchange/archive/zip";
import { canonicalize } from "../src/interchange/canonical";
import { API_LIMITS, CLI_LIMITS } from "../src/interchange/limits";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { completionFor, textPlan } from "./conversationHelpers";
import { seedGraphF } from "./fixtures/graphF";
import { buildZip } from "./fixtures/zipBuilder";
import { D1SqlDatabase } from "../src/storage/d1";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function setup() {
  const db = new NodeSqliteDatabase();
  const repo = new SqlGraphRepository(db);
  const seed = await seedGraphF(repo);
  // Two source rows with identical text but a different origin/name (legacy rows can look like this): identity stays
  // per row, the text is stored once.
  const stamp = "2026-12-01T00:00:00.000Z";
  for (const [id, kind, origin, name] of [["twin-a", "text", "personal", "twin-a.txt"], ["twin-b", "markdown", "external", "twin-b.md"]] as const) {
    db.db.prepare(`INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at) VALUES (?, 'default', ?, ?, ?, 'twin text\nline two', ?)`).run(id, kind, origin, name, stamp);
  }
  // One completed conversation turn: thread, turn, attempt, outcome, message, proposal link and a turn-owned proposal.
  const admitted = await repo.conversation.admitTurn(textPlan("c1", "Hypothesis: onboarding is too long"));
  const head = await repo.getHead();
  await repo.conversation.completeTurnWithProposal(completionFor(admitted.turn.id, 1, admitted.sources[0]!.id, head.seq, ["Onboarding is too long"]));
  const deps = { db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) };
  return { db, repo, seed, deps };
}

const jsonl = (files: ArchiveFiles, path: string): Array<Record<string, unknown>> =>
  dec.decode(files.get(path)!).split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** Re-seals an edited archive (entry digests, counts, content digest, manifest digest) so deeper checks are reached. */
async function reseal(files: ArchiveFiles): Promise<ArchiveFiles> {
  const manifest = JSON.parse(dec.decode(files.get("manifest.json")!));
  for (const entry of manifest.entries) {
    const bytes = files.get(entry.path)!;
    entry.bytes = bytes.byteLength;
    entry.sha256 = await entryDigest(bytes);
    entry.count = dec.decode(bytes).split("\n").filter(Boolean).length;
  }
  manifest.contentDigest = await recordContentDigest(manifest.entries);
  manifest.manifestDigest = await manifestDigestOf(manifest);
  const out = new Map(files);
  out.set("manifest.json", enc.encode(JSON.stringify(manifest, null, 2)));
  return out;
}

async function edited(files: ArchiveFiles, path: string, change: (lines: Array<Record<string, unknown>>) => Array<Record<string, unknown>>): Promise<ArchiveFiles> {
  const lines = change(jsonl(files, path));
  const { canonicalize } = await import("../src/interchange/canonical");
  const out = new Map(files);
  out.set(path, enc.encode(lines.map((l) => `${canonicalize(l)}\n`).join("")));
  return reseal(out);
}

const codes = (r: { diagnostics: Array<{ code: string }> }) => [...new Set(r.diagnostics.map((d) => d.code))].sort();

describe("workspace archive export", () => {
  it("exports every table of the registry, validates, and seals the manifest", async () => {
    const { deps } = await setup();
    const { files, manifest } = await exportArchiveFiles(deps, { deterministic: true });
    expect([...files.keys()].sort()).toEqual([...manifest.entries.map((e) => e.path), "manifest.json"].sort());
    expect(files.size).toBe(25); // 17 core (incl. manifest) + 6 conversations + 2 map-placements
    expect(manifest.features).toEqual(["conversations", "map-placements"]);
    expect(manifest.requires).toEqual(["conversations", "map-placements"]);
    expect(manifest.unavailable.map((u) => u.feature)).toEqual(["binary-attachments"]);
    expect(manifest.exclusions.map((e) => e.data)).toEqual(expect.arrayContaining(["proposal_creation_requests", "interchange_jobs", "map_layout_guards", "conversation_thread_locks"]));
    expect(manifest.generatedAt).toBeUndefined();
    expect(manifest.head.namespace).toBe(manifest.namespace);
    expect(manifest.counts.draftNodes).toBeGreaterThan(0);
    const check = await validateArchiveFiles(files);
    expect(check.diagnostics).toEqual([]);
    expect(check.valid).toBe(true);
    expect(check.level).toBe("structural");
    expect(check.deferred).toContain("history-replay");
    expect(check.counts).toEqual(manifest.counts);
  });

  it("carries drafts and open proposals, per-row sources with one content record per distinct text", async () => {
    const { deps } = await setup();
    const { files } = await exportArchiveFiles(deps, { deterministic: true });
    const nodes = jsonl(files, "graph/nodes.jsonl");
    expect(nodes.some((n) => n.proposalId !== null)).toBe(true);
    expect(nodes.some((n) => n.proposalId === null)).toBe(true);
    const sources = jsonl(files, "sources/sources.jsonl");
    const twins = sources.filter((s) => s.name === "twin-a.txt" || s.name === "twin-b.md");
    expect(twins).toHaveLength(2);
    expect(twins[0]!.contentDigest).toBe(twins[1]!.contentDigest);
    expect(twins.map((t) => t.origin).sort()).toEqual(["external", "personal"]);
    const contents = jsonl(files, "sources/contents.jsonl");
    expect(contents.filter((c) => c.content === "twin text\nline two")).toHaveLength(1);
    expect(contents.length).toBeLessThan(sources.length);
    expect(jsonl(files, "history/revisions.jsonl")[0]).toMatchObject({ seq: 0, kind: "baseline" });
  });

  it("is deterministic: same bytes for the entries, the manifest and the ZIP", async () => {
    const { deps } = await setup();
    const a = await exportArchiveFiles(deps, { deterministic: true });
    const b = await exportArchiveFiles(deps, { deterministic: true });
    for (const [path, bytes] of a.files) expect(dec.decode(b.files.get(path)!)).toBe(dec.decode(bytes));
    const zipA = writeZip(a.files);
    const zipB = writeZip(b.files);
    expect(Buffer.from(zipA).equals(Buffer.from(zipB))).toBe(true);
    const live = await exportArchiveFiles({ ...deps, now: () => new Date("2026-12-09T00:00:00.000Z") });
    expect(live.manifest.generatedAt).toBe("2026-12-09T00:00:00.000Z");
    expect(live.manifest.manifestDigest).toBe(a.manifest.manifestDigest);
    expect(live.manifest.contentDigest).toBe(a.manifest.contentDigest);
  });

  it("reads everything in one read transaction and writes nothing after the first export", async () => {
    const { db, deps } = await setup();
    await exportArchiveFiles(deps, { deterministic: true }); // first export may write the baseline and the namespace
    const tables = (await db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table'`)).map((t) => t.name);
    const fingerprint = async () => JSON.stringify(await Promise.all(tables.map(async (t) => [t, await db.all(`SELECT * FROM ${t}`)])));
    const before = await fingerprint();
    const calls = { snapshot: 0, tableReads: 0, writes: 0 };
    const spy = {
      all: (sql: string, params?: never) => {
        if (RECORD_SPECS.some((s) => new RegExp(`FROM ${s.table}\\b`).test(sql))) calls.tableReads++;
        return db.all(sql, params);
      },
      first: (sql: string, params?: never) => {
        if (RECORD_SPECS.some((s) => new RegExp(`FROM ${s.table}\\b`).test(sql))) calls.tableReads++;
        return db.first(sql, params);
      },
      batch: async (statements: never) => {
        calls.writes++;
        return db.batch(statements);
      },
      readSnapshot: (statements: never) => {
        calls.snapshot++;
        return db.readSnapshot(statements);
      },
    } as unknown as NodeSqliteDatabase;
    await exportArchiveFiles({ ...deps, db: spy, repo: new SqlGraphRepository(spy) }, { deterministic: true });
    expect(calls.snapshot).toBe(1);
    expect(calls.writes).toBe(0);
    // Archive tables are never read outside the snapshot (the head lookup of the repository reads the revisions table).
    expect(calls.tableReads).toBeLessThanOrEqual(3);
    expect(await fingerprint()).toBe(before);
  });

  it("refuses to export while a conversation turn is in flight", async () => {
    const { db, deps } = await setup();
    db.db.exec(`INSERT INTO conversation_threads (id, workspace_id, title, created_at, updated_at) VALUES ('t1', 'default', '', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')`);
    await expect(exportArchiveFiles(deps)).resolves.toBeDefined();
    db.db.exec(`INSERT INTO conversation_thread_locks (thread_id, turn_id, attempt, acquired_at) VALUES ('t1', 'u1', 1, '2026-12-09T00:00:00.000Z')`);
    await expect(exportArchiveFiles(deps)).rejects.toMatchObject({ code: "TURN_IN_PROGRESS" });
  });

  it("holds the export to its own validation and to the API limits", async () => {
    const { deps } = await setup();
    await expect(exportArchiveFiles({ ...deps, limits: { ...API_LIMITS, nodes: 2 } })).rejects.toMatchObject({ limit: "nodes", max: 2 });
    await expect(exportArchiveFiles({ ...deps, limits: { ...CLI_LIMITS, nodes: 2 } })).rejects.toMatchObject({ limit: "nodes" });
    // A stored value the format cannot express is refused, not exported.
    deps.db.db.exec(`PRAGMA foreign_keys = OFF`);
    deps.db.db.exec(`UPDATE nodes SET id = 'bad id with spaces' WHERE rowid = (SELECT min(rowid) FROM nodes)`);
    await expect(exportArchiveFiles(deps)).rejects.toMatchObject({ code: "ARCHIVE_NOT_REPRESENTABLE" });
  });
});

describe("archive codec (F6 coverage)", () => {
  it("accounts for every column of every table after all migrations", async () => {
    const { db } = await setup();
    const tables = (await db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)).map((t) => t.name);
    const unaccounted: string[] = [];
    for (const table of tables) {
      const columns = (await db.all<{ name: string }>(`PRAGMA table_info(${table})`)).map((c) => c.name);
      if (!RECORD_SPECS.some((s) => s.table === table) && !(table in EXCLUDED_TABLES)) unaccounted.push(`${table} (table)`);
      for (const column of unmappedColumns(table, columns)) if (RECORD_SPECS.some((s) => s.table === table)) unaccounted.push(`${table}.${column}`);
    }
    expect(unaccounted).toEqual([]);
    // The registry names nothing that does not exist.
    for (const spec of RECORD_SPECS) {
      const columns = new Set((await db.all<{ name: string }>(`PRAGMA table_info(${spec.table})`)).map((c) => c.name));
      for (const col of spec.columns) expect(columns.has(col.column), `${spec.table}.${col.column}`).toBe(true);
    }
  });

  it("declares every foreign key as a reference to the right record type and the right key column", async () => {
    const { db } = await setup();
    for (const spec of RECORD_SPECS) {
      const fks = await db.all<{ id: number; seq: number; from: string; table: string; to: string }>(`PRAGMA foreign_key_list(${spec.table})`);
      const byId = new Map<number, typeof fks>();
      for (const fk of fks) byId.set(fk.id, [...(byId.get(fk.id) ?? []), fk]);
      for (const group of byId.values()) {
        const label = `${spec.table}.${group.map((g) => g.from).join("+")} -> ${group[0]!.table}`;
        expect(group, `${label}: composite foreign keys need an explicit declaration`).toHaveLength(1);
        const fk = group[0]!;
        const col = spec.columns.find((c) => c.column === fk.from);
        expect(col?.ref, label).toBeTruthy();
        const target = RECORD_SPECS.find((s) => s.record === col!.ref);
        expect(target, `${label}: the referenced record type is not archived`).toBeTruthy();
        expect(target!.table, label).toBe(fk.table);
        expect(target!.key, `${label}: the referenced key must be the archive key of ${target!.record}`).toEqual([camel(fk.to)]);
      }
    }
  });

  it("maps rows to records and back without changing a stored value, including non-canonical JSON text", async () => {
    const { db } = await setup();
    // A JSON column that holds text the application would not write, and one that is not JSON at all.
    db.db.exec(`UPDATE edges SET metadata = '{ "b": 1,  "a": [1, 2] }' WHERE rowid = (SELECT min(rowid) FROM edges)`);
    db.db.exec(`UPDATE nodes SET source_refs = 'not json' WHERE rowid = (SELECT min(rowid) FROM nodes)`);
    // Compact JSON whose keys are not in canonical order: the wire form sorts keys, so the text must travel as a sidecar.
    db.db.exec(`UPDATE edges SET metadata = '{"z":1,"a":2}' WHERE rowid = (SELECT max(rowid) FROM edges)`);
    for (const spec of RECORD_SPECS) {
      const rows = await db.all<Record<string, unknown>>(`SELECT ${spec.columns.map((c) => c.column).join(", ")} FROM ${spec.table}`);
      for (const row of rows) {
        const record = rowToRecord(spec, row);
        const back = recordToRow(spec, JSON.parse(canonicalize(record))); // the production JSONL path, not JSON.stringify
        expect(back, `${spec.table}`).toEqual(row);
      }
    }
    const edge = rowToRecord(RECORD_SPECS.find((s) => s.record === "edge")!, (await db.all<Record<string, unknown>>(`SELECT * FROM edges WHERE metadata LIKE '%  %'`))[0]!);
    expect(edge.metadata).toEqual({ b: 1, a: [1, 2] });
    expect(edge.metadataText).toBe('{ "b": 1,  "a": [1, 2] }');
    const unsorted = rowToRecord(RECORD_SPECS.find((s) => s.record === "edge")!, (await db.all<Record<string, unknown>>(`SELECT * FROM edges WHERE metadata = '{"z":1,"a":2}'`))[0]!);
    expect(unsorted.metadataText).toBe('{"z":1,"a":2}');
    expect(camel("source_node_id")).toBe("sourceNodeId");
  });
});

describe("archive validation", () => {
  async function exported() {
    const { deps } = await setup();
    return (await exportArchiveFiles(deps, { deterministic: true })).files;
  }

  it("detects an altered entry, an unlisted entry and an undeclared feature set", async () => {
    const files = await exported();
    const tampered = new Map(files);
    tampered.set("graph/nodes.jsonl", enc.encode(`${dec.decode(files.get("graph/nodes.jsonl")!)} `));
    expect(codes(await validateArchiveFiles(tampered))).toContain("DIGEST_MISMATCH");

    const extra = new Map(files);
    extra.set("notes/readme.txt", enc.encode("hi"));
    expect(codes(await validateArchiveFiles(extra))).toContain("UNEXPECTED_ENTRY");

    // A file of an optional set whose feature the manifest does not declare.
    const manifest = JSON.parse(dec.decode(files.get("manifest.json")!));
    const undeclared = new Map(files);
    manifest.features = ["conversations"];
    manifest.requires = ["conversations"];
    manifest.manifestDigest = await manifestDigestOf(manifest);
    undeclared.set("manifest.json", enc.encode(JSON.stringify(manifest)));
    const result = await validateArchiveFiles(undeclared);
    expect(result.diagnostics.filter((d) => d.code === "UNEXPECTED_ENTRY").map((d) => d.path).sort()).toEqual(["view/layout-versions.jsonl", "view/placements.jsonl"]);

    const missing = new Map(files);
    missing.delete("audit/events.jsonl");
    expect(codes(await validateArchiveFiles(missing))).toContain("SCHEMA_INVALID");
  });

  it("detects a forged manifest digest, a forged head and an unsupported required feature", async () => {
    const files = await exported();
    const manifest = JSON.parse(dec.decode(files.get("manifest.json")!));
    const forged = new Map(files);
    forged.set("manifest.json", enc.encode(JSON.stringify({ ...manifest, namespace: "other-lineage", head: { ...manifest.head, namespace: "other-lineage" } })));
    expect(codes(await validateArchiveFiles(forged))).toContain("DIGEST_MISMATCH");

    const newer = new Map(files);
    newer.set("manifest.json", enc.encode(JSON.stringify({ ...manifest, requires: ["time-travel"] })));
    expect(codes(await validateArchiveFiles(newer))).toContain("UNSUPPORTED_REQUIRED_FEATURE");

    const future = new Map(files);
    future.set("manifest.json", enc.encode(JSON.stringify({ ...manifest, formatVersion: "2.0" })));
    expect(codes(await validateArchiveFiles(future))).toEqual(["UNSUPPORTED_VERSION"]);

    const wrongKind = new Map(files);
    wrongKind.set("manifest.json", enc.encode(JSON.stringify({ ...manifest, kind: "snapshot" })));
    expect(codes(await validateArchiveFiles(wrongKind))).toEqual(["SCHEMA_INVALID"]);
  });

  it("checks records: schema, enums, ID syntax, duplicates, order", async () => {
    const files = await exported();
    const badEnum = await edited(files, "graph/nodes.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, type: "banana" } : r)));
    expect(codes(await validateArchiveFiles(badEnum))).toContain("INVALID_ENUM");
    const badId = await edited(files, "graph/nodes.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, id: "has space" } : r)));
    expect(codes(await validateArchiveFiles(badId))).toContain("SCHEMA_INVALID");
    const unknownField = await edited(files, "graph/nodes.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, approvedByHuman: true, extra: 1 } : r)));
    expect(codes(await validateArchiveFiles(unknownField))).toContain("UNKNOWN_FIELD");
    const dup = await edited(files, "graph/nodes.jsonl", (l) => [l[0]!, l[0]!, ...l.slice(1)]);
    expect(codes(await validateArchiveFiles(dup))).toContain("DUPLICATE_ID");
    const unsorted = await edited(files, "graph/nodes.jsonl", (l) => [...l].reverse());
    expect(codes(await validateArchiveFiles(unsorted))).toContain("SCHEMA_INVALID");
    const result = await validateArchiveFiles(badEnum);
    expect(result.diagnostics.find((d) => d.code === "INVALID_ENUM")!.path).toMatch(/^graph\/nodes\.jsonl#1(\/|$)/);
  });

  it("checks that every reference resolves inside the archive, never against a database", async () => {
    const files = await exported();
    const danglingEdge = await edited(files, "graph/edges.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, targetNodeId: "no-such-node" } : r)));
    const edgeResult = await validateArchiveFiles(danglingEdge);
    expect(codes(edgeResult)).toEqual(["UNKNOWN_REFERENCE"]);
    expect(edgeResult.diagnostics[0]!.message).not.toContain("no-such-node");
    const danglingSource = await edited(files, "graph/nodes.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, sourceRefs: ["ghost-source"] } : r)));
    expect(codes(await validateArchiveFiles(danglingSource))).toEqual(["UNKNOWN_REFERENCE"]);
    const danglingOp = await edited(files, "proposals/operations.jsonl", (l) => l.map((r, i) => (i === l.length - 1 ? { ...r, proposalId: "zzz-ghost-proposal" } : r)));
    expect(codes(await validateArchiveFiles(danglingOp))).toEqual(["UNKNOWN_REFERENCE"]);
    const danglingRevision = await edited(files, "graph/anchors.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, revisionId: "ghost-revision" } : r)));
    expect(codes(await validateArchiveFiles(danglingRevision))).toEqual(["UNKNOWN_REFERENCE"]);
  });

  it("checks source texts: missing, forged and unreferenced content", async () => {
    const files = await exported();
    const missing = await edited(files, "sources/contents.jsonl", (l) => l.slice(1));
    expect(codes(await validateArchiveFiles(missing))).toContain("UNKNOWN_REFERENCE");
    const forged = await edited(files, "sources/contents.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, content: `${String(r.content)} changed` } : r)));
    expect(codes(await validateArchiveFiles(forged))).toContain("HASH_MISMATCH");
    const extraText = "unreferenced text";
    const { contentHashOf } = await import("../src/interchange/canonical");
    const digest = await contentHashOf(extraText);
    const unused = await edited(files, "sources/contents.jsonl", (l) => [...l, { contentDigest: digest, content: extraText }].sort((a, b) => (String(a.contentDigest) < String(b.contentDigest) ? -1 : 1)));
    expect(codes(await validateArchiveFiles(unused))).toContain("SCHEMA_INVALID");
  });

  it("checks the revision chain and the head", async () => {
    const files = await exported();
    const gap = await edited(files, "history/revisions.jsonl", (l) => l.filter((_, i) => i !== 1));
    expect(codes(await validateArchiveFiles(gap))).toContain("REVISION_CHAIN_BROKEN");
    const wrongParent = await edited(files, "history/revisions.jsonl", (l) => l.map((r, i) => (i === 1 ? { ...r, parentSeq: 0 === 0 ? 7 : 0 } : r)));
    expect(codes(await validateArchiveFiles(wrongParent))).toContain("REVISION_CHAIN_BROKEN");
    const oneRevision = await edited(files, "history/revisions.jsonl", (l) => l.slice(0, 1));
    expect(codes(await validateArchiveFiles(oneRevision))).toContain("REVISION_CHAIN_BROKEN");
  });

  it("bounds diagnostics and never echoes artifact content", async () => {
    const files = await exported();
    const many = await edited(files, "graph/nodes.jsonl", (l) => l.map((r) => ({ ...r, type: "banana" })));
    const result = await validateArchiveFiles(many, { limits: { ...API_LIMITS, diagnostics: 3 } });
    expect(result.diagnostics).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(result.total).toBeGreaterThan(3);
    const sensitive = await edited(files, "graph/nodes.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, title: "S".repeat(5000) } : r)));
    const out = JSON.stringify((await validateArchiveFiles(sensitive)).diagnostics);
    expect(out).not.toContain("S".repeat(200));
  });
});

describe("ZIP encoding and hostile archives", () => {
  async function zipped() {
    const { deps } = await setup();
    const { files } = await exportArchiveFiles(deps, { deterministic: true });
    return { files, zip: writeZip(files) };
  }

  it("round-trips the exact bytes of every entry and puts the manifest first", async () => {
    const { files, zip } = await zipped();
    const back = readZip(zip, API_LIMITS);
    expect(back.diagnostics).toEqual([]);
    expect([...back.files!.keys()].sort()).toEqual([...files.keys()].sort());
    for (const [path, bytes] of files) expect(Buffer.from(back.files!.get(path)!).equals(Buffer.from(bytes))).toBe(true);
    expect(new TextDecoder().decode(zip.subarray(30, 30 + "manifest.json".length))).toBe("manifest.json");
    expect((await validateArchiveFiles(back.files!)).valid).toBe(true);
  });

  const one = (name: string, data = "x", extra: Record<string, unknown> = {}) => buildZip([{ name, data: enc.encode(data), ...extra }]);
  const code = (result: ReturnType<typeof readZip>) => result.diagnostics.map((d) => d.code).sort();

  it.each([
    ["a traversal path", "../evil.txt"],
    ["a nested traversal", "graph/../../evil.txt"],
    ["an absolute path", "/etc/passwd"],
    ["a backslash path", "graph\\nodes.jsonl"],
    ["a drive letter", "C:evil.txt"],
    ["a NUL byte", "graph/nodes.jsonl\0.txt"],
    ["a directory entry", "graph/"],
    ["a dot segment", "./manifest.json"],
  ])("refuses %s", (_label, name) => {
    expect(code(readZip(one(name), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
  });

  it("refuses a name that is not in the layout and case-folded duplicates", () => {
    expect(code(readZip(one("graph/other.jsonl"), API_LIMITS))).toEqual(["UNEXPECTED_ENTRY"]);
    const dup = buildZip([
      { name: "manifest.json", data: enc.encode("{}") },
      { name: "MANIFEST.json", data: enc.encode("{}") },
    ]);
    expect(code(readZip(dup, API_LIMITS))).toEqual(["UNSAFE_PATH"]);
  });

  it("refuses links, devices, encryption, multi-disk, ZIP64 and unsupported methods", () => {
    expect(code(readZip(one("manifest.json", "{}", { madeBy: (3 << 8) | 20, external: (0o120777 << 16) >>> 0 }), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    expect(code(readZip(one("manifest.json", "{}", { madeBy: (3 << 8) | 20, external: (0o020666 << 16) >>> 0 }), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    expect(readZip(one("manifest.json", "{}", { madeBy: (3 << 8) | 20, external: (0o100644 << 16) >>> 0 }), API_LIMITS).diagnostics).toEqual([]);
    expect(code(readZip(one("manifest.json", "{}", { flags: 1 }), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    const zip = one("manifest.json", "{}");
    const multi = zip.slice();
    multi[multi.length - 22 + 4] = 1; // disk number
    expect(code(readZip(multi, API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    const zip64 = zip.slice();
    zip64.set([0xff, 0xff, 0xff, 0xff], zip64.length - 22 + 16); // central directory offset = ZIP64 marker
    expect(code(readZip(zip64, API_LIMITS))).toEqual(["LIMIT_EXCEEDED"]);
    expect(code(readZip(one("manifest.json", "{}", { method: 99 as never }), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
  });

  it("refuses trailing data, a comment, hidden data between entries and a lying local header", () => {
    const zip = one("manifest.json", "{}");
    expect(code(readZip(Uint8Array.from([...zip, 0, 0, 0]), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    expect(code(readZip(buildZip([{ name: "manifest.json", data: enc.encode("{}") }], { comment: enc.encode("hi") }), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    const hidden = buildZip([
      { name: "manifest.json", data: enc.encode("{}"), gapAfter: enc.encode("HIDDEN PAYLOAD") },
      { name: "audit/events.jsonl", data: enc.encode("") },
    ]);
    expect(code(readZip(hidden, API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    expect(code(readZip(one("manifest.json", "{}", { localName: "audit/events.jsonl" }), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    expect(code(readZip(one("manifest.json", "{}", { localUsize: 1 }), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
    expect(code(readZip(new Uint8Array([1, 2, 3]), API_LIMITS))).toEqual(["SCHEMA_INVALID"]);
    expect(code(readZip(Uint8Array.from(Array(64).fill(7)), API_LIMITS))).toEqual(["UNSAFE_PATH"]);
  });

  it("stops a decompression bomb while inflating, whatever the headers claim", () => {
    const zeros = new Uint8Array(40 * 1024 * 1024);
    const bomb = deflateSync(zeros, { level: 9 });
    expect(bomb.length).toBeLessThan(100_000);
    // Honest header: the declared size is above the per-entry limit.
    const honest = buildZip([{ name: "graph/nodes.jsonl", data: zeros, rawCompressed: bomb }]);
    expect(code(readZip(honest, { ...API_LIMITS, archiveEntryBytes: 1024 * 1024 }))).toEqual(["LIMIT_EXCEEDED"]);
    // Lying header: claims a few bytes, the stream inflates to 40 MiB.
    const lying = buildZip([{ name: "graph/nodes.jsonl", data: zeros, rawCompressed: bomb, centralUsize: 10, localUsize: 10 }]);
    expect(code(readZip(lying, API_LIMITS))).toEqual(["LIMIT_EXCEEDED"]);
    // Ratio.
    expect(code(readZip(honest, { ...API_LIMITS, archiveEntryBytes: 100 * 1024 * 1024, archiveUncompressedBytes: 100 * 1024 * 1024 }))).toEqual(["LIMIT_EXCEEDED"]);
    // Compressed upload size.
    expect(code(readZip(honest, { ...API_LIMITS, archiveCompressedBytes: 1000 }))).toEqual(["LIMIT_EXCEEDED"]);
  });

  it("refuses an entry count above the largest allowed set before reading names", () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ name: `graph/n${i}.jsonl`, data: enc.encode("") }));
    expect(code(readZip(buildZip(entries), API_LIMITS))).toEqual(["UNEXPECTED_ENTRY"]);
  });
});

describe("archive export on both drivers", () => {
  it.each([
    ["NodeSqliteDatabase", () => new NodeSqliteDatabase()],
    ["D1SqlDatabase(d1Shim)", () => new D1SqlDatabase(new D1Shim().asD1Database())],
  ])("exports and validates the same shape on %s", async (_name, create) => {
    const db = create();
    const repo = new SqlGraphRepository(db);
    await seedGraphF(repo);
    const { files, manifest } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
    expect(files.size).toBe(25);
    expect((await validateArchiveFiles(files)).valid).toBe(true);
    expect(manifest.counts.nodes).toBeGreaterThan(5);
    expect(readZip(writeZip(files), API_LIMITS).files!.size).toBe(25);
  });
});

describe("review hardening", () => {
  it("restores the exact stored text of every JSON column through the real wire form", async () => {
    const { db, deps } = await setup();
    db.db.exec(`UPDATE edges SET metadata = '{"z":1,"a":2}' WHERE rowid = (SELECT max(rowid) FROM edges)`);
    const { files } = await exportArchiveFiles(deps, { deterministic: true });
    expect((await validateArchiveFiles(files)).valid).toBe(true);
    const spec = RECORD_SPECS.find((s) => s.record === "edge")!;
    const records = jsonl(files, "graph/edges.jsonl");
    const rows = await db.all<Record<string, unknown>>(`SELECT ${spec.columns.map((c) => c.column).join(", ")} FROM edges`);
    const restored = new Map(records.map((r) => [r.id as string, recordToRow(spec, r)]));
    for (const row of rows) expect(restored.get(row.id as string), String(row.id)).toEqual(row);
  });

  it("inflates in bounded steps: a large bomb is refused quickly without large buffer growth", () => {
    const zeros = new Uint8Array(120 * 1024 * 1024);
    const bomb = deflateSync(zeros, { level: 9 });
    const zip = buildZip([{ name: "graph/nodes.jsonl", data: zeros, rawCompressed: bomb, centralUsize: 10, localUsize: 10 }]);
    const before = process.memoryUsage().arrayBuffers;
    const started = Date.now();
    const result = readZip(zip, { ...API_LIMITS, archiveEntryBytes: 1024 * 1024 });
    const grown = process.memoryUsage().arrayBuffers - before;
    expect(result.diagnostics[0]).toMatchObject({ code: "LIMIT_EXCEEDED", limit: { name: "archiveEntryBytes" } });
    expect(grown).toBeLessThan(48 * 1024 * 1024);
    expect(Date.now() - started).toBeLessThan(20_000); // generous: the suite runs in parallel; the point is bounded work, not speed
  }, 60_000); // building the 120 MiB level-9 fixture alone can exceed vitest's 5 s default when the files run in parallel

  it("only delivers a ZIP its own reader accepts: highly compressible archives are stored, oversize ones are 413", async () => {
    const { db, deps } = await setup();
    const filler = "0123456789abcdef".repeat(24_000); // 384k chars (a source is capped at 400k) that deflate ~1000:1
    for (let i = 0; i < 6; i++) {
      db.db.prepare(`INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at) VALUES (?, 'default', 'text', 'personal', ?, ?, '2026-12-01T00:00:00.000Z')`).run(`big-${i}`, `big-${i}`, `${filler}${i}`);
    }
    const { files } = await exportArchiveFiles(deps, { deterministic: true });
    expect(readZip(writeZip(files), API_LIMITS).files).toBeNull(); // the plain writer would hand out an undeliverable file
    const limits = API_LIMITS;
    const delivered = encodeZip(files, limits);
    const back = readZip(delivered, limits);
    expect(back.diagnostics).toEqual([]);
    expect((await validateArchiveFiles(back.files!, { limits })).valid).toBe(true);
    expect(() => encodeZip(files, { ...limits, archiveCompressedBytes: 1000 })).toThrowError(expect.objectContaining({ code: "ARCHIVE_TOO_LARGE_FOR_API", limit: "archiveCompressedBytes" }));
  }, 60_000);

  it("checks the values a restore will actually write: current provenance sources and sidecar consistency", async () => {
    const { deps } = await setup();
    const { files } = await exportArchiveFiles(deps, { deterministic: true });
    const nodeIndex = jsonl(files, "graph/nodes.jsonl").findIndex((n) => (n.provenance as any)?.sourceId);
    expect(nodeIndex).toBeGreaterThanOrEqual(0);
    const noSource = await edited(files, "graph/nodes.jsonl", (l) => l.map((r, i) => (i === nodeIndex ? { ...r, provenance: { ...(r.provenance as object), sourceId: "ghost-source" }, provenanceText: undefined } : r)));
    const missing = await validateArchiveFiles(noSource);
    expect(codes(missing)).toEqual(["UNKNOWN_REFERENCE"]);
    expect(missing.diagnostics[0]!.path).toContain("/provenance/sourceId");
    const mismatch = await edited(files, "graph/nodes.jsonl", (l) => l.map((r, i) => (i === nodeIndex ? { ...r, provenanceText: JSON.stringify({ generationType: "human", sourceId: "other" }) } : r)));
    expect(codes(await validateArchiveFiles(mismatch))).toEqual(["SCHEMA_INVALID"]);
    const nonJson = await edited(files, "graph/nodes.jsonl", (l) => l.map((r, i) => (i === nodeIndex ? { ...r, provenanceText: "not json" } : r)));
    expect(codes(await validateArchiveFiles(nonJson))).toEqual(["SCHEMA_INVALID"]);
  });

  it("answers every pure limit failure the same way: LIMIT_EXCEEDED with the limit and its bound", async () => {
    const { deps } = await setup();
    const tiny = { ...API_LIMITS, jsonlLineBytes: 200 };
    await expect(exportArchiveFiles({ ...deps, limits: tiny })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", limit: "jsonlLineBytes", max: 200 });
    const { files } = await exportArchiveFiles(deps, { deterministic: true });
    const result = await validateArchiveFiles(files, { limits: tiny });
    expect(result.diagnostics.find((d) => d.code === "LIMIT_EXCEEDED")).toMatchObject({ limit: { name: "jsonlLineBytes", max: 200 } });
  });

  it("keeps SQL NULL and the JSON text null apart on the wire", async () => {
    const { db, deps } = await setup();
    // edges.metadata is NOT NULL: a JSON `null` text there must survive; causes are nullable: NULL stays NULL.
    db.db.exec(`UPDATE edges SET metadata = 'null' WHERE rowid = (SELECT min(rowid) FROM edges)`);
    const specEdge = RECORD_SPECS.find((s) => s.record === "edge")!;
    const rows = await db.all<Record<string, unknown>>(`SELECT ${specEdge.columns.map((c) => c.column).join(", ")} FROM edges WHERE metadata = 'null'`);
    expect(rows).toHaveLength(1);
    const wire = JSON.parse(canonicalize(rowToRecord(specEdge, rows[0]!)));
    expect(wire.metadataText).toBe("null");
    expect(recordToRow(specEdge, wire)).toEqual(rows[0]);
    const specChange = RECORD_SPECS.find((s) => s.record === "revision-change")!;
    const nullable = await db.all<Record<string, unknown>>(`SELECT ${specChange.columns.map((c) => c.column).join(", ")} FROM graph_revision_changes WHERE cause IS NULL LIMIT 1`);
    if (nullable[0]) expect(recordToRow(specChange, JSON.parse(canonicalize(rowToRecord(specChange, nullable[0]))))).toEqual(nullable[0]);
    const text = await exportArchiveFiles(deps, { deterministic: true });
    expect((await validateArchiveFiles(text.files)).valid).toBe(true);
    // A required JSON column that is a bare null (no sidecar) is not restorable.
    const bare = await edited(text.files, "graph/edges.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, metadata: null, metadataText: undefined } : r)));
    expect(codes(await validateArchiveFiles(bare))).toEqual(["SCHEMA_INVALID"]);
  });

  it("measures the JSONL line limit in UTF-8 bytes, at the boundary", async () => {
    const { db, deps } = await setup();
    // 700k CJK characters: 700k UTF-16 units but 2.1 MB on the wire (a line limit of 2 MiB).
    const cjk = "汉".repeat(700_000);
    db.db.prepare(`INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at) VALUES ('cjk', 'default', 'text', 'personal', 'cjk', ?, '2026-12-01T00:00:00.000Z')`).run(cjk);
    await expect(exportArchiveFiles(deps)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", limit: "jsonlLineBytes" });
    // Just under the limit in bytes (even though far more than a third of it in characters) is accepted.
    db.db.prepare(`UPDATE sources SET content = ? WHERE id = 'cjk'`).run("汉".repeat(600_000));
    const ok = await exportArchiveFiles(deps, { deterministic: true });
    expect((await validateArchiveFiles(ok.files)).valid).toBe(true);
  });
});

describe("conversations feature set", () => {
  it("carries threads, turns, attempts, outcomes, messages, proposal sources and the proposal turn fields", async () => {
    const { deps } = await setup();
    const { files, manifest } = await exportArchiveFiles(deps, { deterministic: true });
    for (const path of ["threads", "turns", "attempts", "outcomes", "messages"]) expect(jsonl(files, `conversations/${path}.jsonl`).length, path).toBeGreaterThan(0);
    expect(jsonl(files, "proposals/proposal-sources.jsonl")).toHaveLength(1);
    const proposals = jsonl(files, "proposals/proposals.jsonl");
    const turnOwned = proposals.filter((p) => p.turnId !== null);
    expect(turnOwned).toHaveLength(1);
    expect(proposals.every((p) => "supersedesProposalId" in p)).toBe(true);
    expect(manifest.features).toContain("conversations");
    expect((await validateArchiveFiles(files)).valid).toBe(true);
  });

  it("checks conversation references and that a message sits in the thread of its turn", async () => {
    const { deps } = await setup();
    const { files } = await exportArchiveFiles(deps, { deterministic: true });
    const badTurn = await edited(files, "conversations/messages.jsonl", (l) => l.map((r, i) => (i === l.length - 1 ? { ...r, turnId: "zzz-ghost-turn" } : r)));
    expect(codes(await validateArchiveFiles(badTurn))).toContain("UNKNOWN_REFERENCE");
    const otherThread = await edited(files, "conversations/threads.jsonl", (l) => [...l, { ...l[0]!, id: "zzz-thread" }]);
    const moved = await edited(otherThread, "conversations/messages.jsonl", (l) => l.map((r) => ({ ...r, threadId: "zzz-thread" })));
    expect(codes(await validateArchiveFiles(moved))).toEqual(["PROPOSAL_INCONSISTENT"]);
    const badProposalTurn = await edited(files, "proposals/proposals.jsonl", (l) => l.map((r) => (r.turnId !== null ? { ...r, turnId: "ghost-turn" } : r)));
    expect(codes(await validateArchiveFiles(badProposalTurn))).toContain("UNKNOWN_REFERENCE");
  });

  it("a database without the conversation migration archives without that set and says so", async () => {
    const { db, repo } = await (async () => {
      const db = new NodeSqliteDatabase();
      db.db.exec(`DROP TABLE proposal_sources; DROP TABLE conversation_messages; DROP TABLE conversation_turn_outcomes; DROP TABLE conversation_thread_locks; DROP TABLE conversation_turn_attempts; DROP TABLE conversation_turns; DROP TABLE conversation_threads;`);
      db.db.exec(`ALTER TABLE proposals DROP COLUMN turn_id; ALTER TABLE proposals DROP COLUMN supersedes_proposal_id;`);
      return { db, repo: new SqlGraphRepository(db) };
    })();
    await seedGraphF(repo);
    const { files, manifest } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
    expect(files.size).toBe(19);
    expect(manifest.features).toEqual(["map-placements"]);
    expect(manifest.unavailable.map((u) => u.feature).sort()).toEqual(["binary-attachments", "conversations"]);
    expect(jsonl(files, "proposals/proposals.jsonl").every((p) => !("turnId" in p))).toBe(true);
    expect((await validateArchiveFiles(files)).valid).toBe(true);
  });
});

describe("published archive JSON Schema", () => {
  const published = JSON.parse(readFileSync(join(import.meta.dirname, "..", "schemas/egf/1.0/archive-records.schema.json"), "utf8"));
  const accepts = (record: string, value: unknown) => z.fromJSONSchema({ ...published.properties[record], $schema: published.$schema }).safeParse(value).success;

  async function everyRecordAccepted(files: ArchiveFiles) {
    const manifest = JSON.parse(dec.decode(files.get("manifest.json")!));
    for (const entry of manifest.entries) {
      const spec = RECORD_SPECS.find((s) => s.path === entry.path);
      const lines = entry.path === "sources/contents.jsonl" ? jsonl(files, entry.path) : spec ? jsonl(files, entry.path) : [];
      const record = spec ? spec.record : entry.path === "sources/contents.jsonl" ? "content" : null;
      if (!record) continue;
      for (const line of lines) expect(accepts(record, line), `${entry.path}`).toBe(true);
    }
  }

  it("accepts the records of an export with and without the conversations feature", async () => {
    const { deps } = await setup();
    const withFeature = (await exportArchiveFiles(deps, { deterministic: true })).files;
    expect(jsonl(withFeature, "proposals/proposals.jsonl").some((p) => "turnId" in p)).toBe(true);
    await everyRecordAccepted(withFeature);

    const db = new NodeSqliteDatabase();
    db.db.exec(`DROP TABLE proposal_sources; DROP TABLE conversation_messages; DROP TABLE conversation_turn_outcomes; DROP TABLE conversation_thread_locks; DROP TABLE conversation_turn_attempts; DROP TABLE conversation_turns; DROP TABLE conversation_threads;`);
    db.db.exec(`ALTER TABLE proposals DROP COLUMN turn_id; ALTER TABLE proposals DROP COLUMN supersedes_proposal_id;`);
    const repo = new SqlGraphRepository(db);
    await seedGraphF(repo);
    const without = (await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true })).files;
    expect(jsonl(without, "proposals/proposals.jsonl").every((p) => !("turnId" in p))).toBe(true);
    await everyRecordAccepted(without);
  });

  it("still rejects what the format forbids (unknown field, wrong type)", async () => {
    const { deps } = await setup();
    const files = (await exportArchiveFiles(deps, { deterministic: true })).files;
    const node = jsonl(files, "graph/nodes.jsonl")[0]!;
    expect(accepts("node", { ...node, surprise: 1 })).toBe(false);
    expect(accepts("node", { ...node, type: "banana" })).toBe(false);
    expect(accepts("node", { ...node, id: "has space" })).toBe(false);
  });
});
