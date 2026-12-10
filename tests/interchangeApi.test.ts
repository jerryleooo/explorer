import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { entryDigest, manifestDigestOf, recordContentDigest } from "../src/interchange/archive/manifest";
import { readZip, writeZip } from "../src/interchange/archive/zip";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { API_LIMITS } from "../src/interchange/limits";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphF } from "./fixtures/graphF";
import { buildZip } from "./fixtures/zipBuilder";

const app = createApp(async (_c, next) => next());

function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
  const call = (path: string, init?: RequestInit) => app.request(`http://localhost/api${path}`, init, env);
  return { shim, repo, call };
}

const dump = (shim: D1Shim) =>
  JSON.stringify(
    ["nodes", "edges", "sources", "graph_revisions", "graph_cursors", "proposals", "proposal_operations", "workspaces"].map((t) => shim.sqlite.prepare(`SELECT * FROM ${t}`).all()),
  );

describe("interchange HTTP API", () => {
  it("GET /interchange/capabilities reports versions, kinds, legacy and limits", async () => {
    const { call } = harness();
    const body = (await (await call("/interchange/capabilities")).json()) as any;
    expect(body.formats[0]).toMatchObject({ format: "explorer-graph", versions: ["1.0"] });
    expect(body.formats[0].kinds).toEqual(["snapshot", "patch", "archive-manifest"]);
    expect(body.archive).toEqual({ encodings: ["zip"], export: true, validation: "full", restore: true, restoreConfirmation: "restore-into-empty-workspace" });
    expect(body.legacy).toEqual([{ version: 1 }]);
    expect(body.limits.documentBytes).toBe(API_LIMITS.documentBytes);
  });

  it("GET /interchange/snapshot downloads a valid deterministic snapshot and validates round trip", async () => {
    const { call, repo } = harness();
    await seedGraphF(repo);
    const res = await call("/interchange/snapshot?deterministic=1&layout=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/explorer-snapshot-r\d+\.egf\.json/);
    const text = await res.text();
    const again = await (await call("/interchange/snapshot?deterministic=1&layout=1")).text();
    expect(again).toBe(text);
    const check = await call("/interchange/validate", { method: "POST", body: text });
    const body = (await check.json()) as any;
    expect(check.status).toBe(200);
    expect(body).toMatchObject({ valid: true, kind: "snapshot", formatVersion: "1.0" });
    expect(body.counts.nodes).toBeGreaterThan(5);
  });

  it("rejects bad query parameters and unknown revisions/roots", async () => {
    const { call, repo } = harness();
    await seedGraphF(repo);
    expect((await call("/interchange/snapshot?revision=abc")).status).toBe(400);
    expect((await call("/interchange/snapshot?depth=9&root=x")).status).toBe(400);
    expect((await call("/interchange/snapshot?depth=1")).status).toBe(400);
    expect((await call("/interchange/snapshot?revision=9999")).status).toBe(422);
    const root = await call("/interchange/snapshot?root=nope");
    expect(root.status).toBe(422);
    expect(((await root.json()) as any).code).toBe("UNKNOWN_ROOT");
  });

  it("POST /interchange/validate is a dry run: it writes nothing and reports invalid artifacts as data", async () => {
    const { call, shim, repo } = harness();
    await seedGraphF(repo);
    const before = dump(shim);
    const example = readFileSync(join(import.meta.dirname, "..", "docs/egf/examples/patch-example.egf.json"), "utf8");
    const ok = await call("/interchange/validate", { method: "POST", body: example });
    expect(((await ok.json()) as any).valid).toBe(true);
    const bad = await call("/interchange/validate", { method: "POST", body: "{ not json" });
    expect(bad.status).toBe(200);
    expect(((await bad.json()) as any).diagnostics[0].code).toBe("INVALID_JSON");
    const legacy = await call("/interchange/validate", { method: "POST", body: JSON.stringify(await repo.exportAll()) });
    expect(((await legacy.json()) as any)).toMatchObject({ valid: true, kind: "legacy_v1" });
    expect(dump(shim)).toBe(before);
  });

  it("caps request bodies with 413 LIMIT_EXCEEDED, by header and by streamed size", async () => {
    const { call } = harness();
    const big = new Uint8Array(API_LIMITS.documentBytes + 1);
    const res = await call("/interchange/validate", { method: "POST", body: big });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).code).toBe("LIMIT_EXCEEDED");
    const deep = await call("/interchange/validate", { method: "POST", body: "[".repeat(40) + "]".repeat(40) });
    expect(deep.status).toBe(413);
  });

  it("refuses an export the format cannot express (422 SNAPSHOT_NOT_REPRESENTABLE) without altering stored data", async () => {
    const { call, repo } = harness();
    const seed = await seedGraphF(repo);
    await repo.updateNode(seed.ids.q!, { title: "y".repeat(300) });
    const res = await call("/interchange/snapshot?deterministic=1");
    expect(res.status).toBe(422);
    const body = (await res.json()) as any;
    expect(body.code).toBe("SNAPSHOT_NOT_REPRESENTABLE");
    expect(body.diagnostics[0]).toMatchObject({ code: "SCHEMA_INVALID" });
    expect((await repo.getNode(seed.ids.q!))!.title).toHaveLength(300);
  });

  it("does not change the accepted graph, revision head or cursor (F1)", async () => {
    const { call, shim, repo } = harness();
    await seedGraphF(repo);
    const read = async () => JSON.stringify([await (await call("/graph")).json(), await (await call("/revisions/head")).json(), await (await call("/cursors/last_seen")).json()]);
    const before = await read();
    await call("/interchange/snapshot?layout=1");
    await call("/interchange/validate", { method: "POST", body: "{}" });
    expect(await read()).toBe(before);
    expect(shim.sqlite.prepare("SELECT COUNT(*) AS n FROM workspaces").get()).toEqual({ n: 1 });
  });
});

describe("interchange HTTP API: workspace archive", () => {
  it("requires an explicit acknowledgement of the sensitive content", async () => {
    const { call, repo } = harness();
    await seedGraphF(repo);
    const res = await call("/interchange/archive");
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toMatch(/acknowledgeSensitive=1/);
    expect((await call("/interchange/archive?acknowledgeSensitive=true")).status).toBe(400);
    expect((await call("/interchange/archive?acknowledgeSensitive=1&deterministic=maybe")).status).toBe(400);
  });

  it("downloads a deterministic ZIP that validates in full and is not cacheable", async () => {
    const { call, repo, shim } = harness();
    await seedGraphF(repo);
    const first = await call("/interchange/archive?acknowledgeSensitive=1&deterministic=1");
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/zip");
    expect(first.headers.get("content-disposition")).toMatch(/explorer-archive-r\d+\.egf\.zip/);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const bytes = new Uint8Array(await first.arrayBuffer());
    expect(String.fromCharCode(...bytes.subarray(0, 2))).toBe("PK");
    const before = dump(shim);
    const second = new Uint8Array(await (await call("/interchange/archive?acknowledgeSensitive=1&deterministic=1")).arrayBuffer());
    expect(Buffer.from(second).equals(Buffer.from(bytes))).toBe(true);
    expect(dump(shim)).toBe(before); // after the first export, exporting changes nothing

    const check = await call("/interchange/validate", { method: "POST", headers: { "content-type": "application/zip" }, body: bytes });
    const body = (await check.json()) as any;
    expect(check.status).toBe(200);
    expect(body).toMatchObject({ valid: true, kind: "archive-manifest", level: "full", formatVersion: "1.0", features: ["conversations", "map-placements"] });
    expect(body.deferred).toEqual([]);
    expect(body.counts.nodes).toBeGreaterThan(5);
    expect(body.manifestDigest).toMatch(/^sha256:/);
    expect(dump(shim)).toBe(before); // validation is a dry run
  });

  it("scopes the archive to the workspace of the request", async () => {
    const { call, repo, shim } = harness();
    await seedGraphF(repo);
    const other = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()), { workspaceId: "other" });
    await other.createNode({ type: "question", title: "belongs to another workspace", domain: "x" });
    const zip = new Uint8Array(await (await call("/interchange/archive?acknowledgeSensitive=1&deterministic=1")).arrayBuffer());
    const read = readZip(zip, API_LIMITS);
    const text = new TextDecoder().decode(read.files!.get("graph/nodes.jsonl")!);
    expect(text).not.toContain("belongs to another workspace");
    expect(text).toContain("Power constrains data centers");
  });

  it("reports hostile uploads as data, and oversized ones as 413", async () => {
    const { call } = harness();
    const bad = await call("/interchange/validate", { method: "POST", headers: { "content-type": "application/zip" }, body: buildZip([{ name: "../evil", data: new TextEncoder().encode("x") }]) });
    expect(bad.status).toBe(200);
    expect(((await bad.json()) as any)).toMatchObject({ valid: false, diagnostics: [{ code: "UNSAFE_PATH" }] });
    const notZip = await call("/interchange/validate", { method: "POST", headers: { "content-type": "application/zip" }, body: "plain text, not a zip" });
    expect(((await notZip.json()) as any).valid).toBe(false);
    const big = new Uint8Array(API_LIMITS.archiveCompressedBytes + 1);
    const res = await call("/interchange/validate", { method: "POST", headers: { "content-type": "application/zip" }, body: big });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).code).toBe("LIMIT_EXCEEDED");
  });

  it("answers a structural limit failure of an uploaded archive with 413, like every other limit", async () => {
    const { call, repo, shim } = harness();
    await seedGraphF(repo);
    const db = new D1SqlDatabase(shim.asD1Database());
    const { files } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
    const manifest = JSON.parse(new TextDecoder().decode(files.get("manifest.json")!));
    const huge = new TextEncoder().encode(`${JSON.stringify({ pad: (await import("node:crypto")).randomBytes(API_LIMITS.jsonlLineBytes).toString("base64") })}\n`);
    files.set("graph/frontiers.jsonl", huge);
    const entry = manifest.entries.find((e: any) => e.path === "graph/frontiers.jsonl");
    entry.bytes = huge.byteLength;
    entry.sha256 = await entryDigest(huge);
    manifest.contentDigest = await recordContentDigest(manifest.entries);
    manifest.manifestDigest = await manifestDigestOf(manifest);
    files.set("manifest.json", new TextEncoder().encode(JSON.stringify(manifest)));
    const res = await call("/interchange/validate", { method: "POST", headers: { "content-type": "application/zip" }, body: writeZip(files) });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).diagnostics[0]).toMatchObject({ code: "LIMIT_EXCEEDED", limit: { name: "jsonlLineBytes", max: API_LIMITS.jsonlLineBytes } });
  });

  it("answers 409 TURN_IN_PROGRESS while a conversation turn is in flight", async () => {
    const { call, repo, shim } = harness();
    await seedGraphF(repo);
    shim.sqlite.exec(`INSERT INTO conversation_threads (id, workspace_id, title, created_at, updated_at) VALUES ('t', 'default', '', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')`);
    shim.sqlite.exec(`INSERT INTO conversation_thread_locks (thread_id, turn_id, attempt, acquired_at) VALUES ('t', 'u', 1, '2026-12-09T00:00:00.000Z')`);
    const res = await call("/interchange/archive?acknowledgeSensitive=1");
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe("TURN_IN_PROGRESS");
  });
});

describe("interchange HTTP API: restore", () => {
  const zipOf = async () => {
    const source = harness();
    await seedGraphF(source.repo);
    return new Uint8Array(await (await source.call("/interchange/archive?acknowledgeSensitive=1&deterministic=1")).arrayBuffer());
  };
  const post = (call: ReturnType<typeof harness>["call"], zip: Uint8Array, query = "?confirm=restore-into-empty-workspace", headers: Record<string, string> = { "idempotency-key": "api-1" }) =>
    call(`/interchange/restores${query}`, { method: "POST", headers: { "content-type": "application/zip", ...headers }, body: zip });

  it("restores into the empty workspace of a separate database, replays the same key, and reports the job", async () => {
    const zip = await zipOf();
    const { call, shim } = harness();
    const res = await post(call, zip);
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ status: "published", workspaceId: "default", replayed: false });
    expect(body.counts.node).toBeGreaterThan(5);
    const exported = new Uint8Array(await (await call("/interchange/archive?acknowledgeSensitive=1&deterministic=1")).arrayBuffer());
    const manifest = JSON.parse(new TextDecoder().decode(readZip(exported, API_LIMITS).files!.get("manifest.json")!));
    expect(manifest.contentDigest).toBe(body.contentDigest);
    expect(shim.sqlite.prepare(`SELECT origin FROM workspaces WHERE workspace_id = 'default'`).get()).toEqual({ origin: "restored" });

    expect(((await (await call("/interchange/workspace")).json()) as any)).toMatchObject({ workspaceId: "default", namespace: manifest.namespace, origin: "restored", restoredFrom: { jobId: body.jobId, contentDigest: body.contentDigest } });
    // Revision responses label the restored history; a revision made afterwards in this workspace is not labelled.
    const labelled = (await (await call("/revisions")).json()) as any[];
    expect(labelled.length).toBeGreaterThan(1);
    expect(labelled.every((r) => r.restored === true)).toBe(true);
    const detail = (await (await call(`/revisions/${labelled[0].seq}`)).json()) as any;
    expect(detail).toMatchObject({ restored: true, restoredFrom: { archiveDigest: body.contentDigest, archiveHeadSeq: body.head.seq } });
    expect(detail.restoredFrom.notice).toMatch(/^History restored from archive sha256:.* on \d{4}-\d{2}-\d{2}; not independently verified$/);
    const created = await call("/nodes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "question", title: "after the restore", domain: "x" }) });
    expect(created.status).toBeLessThan(300);
    const after = (await (await call("/revisions?limit=1")).json()) as any[];
    expect(after[0]).toMatchObject({ seq: body.head.seq + 1, restored: false });
    const fresh = (await (await call(`/revisions/${body.head.seq + 1}`)).json()) as any;
    expect(fresh.restored).toBe(false);
    expect(fresh).not.toHaveProperty("restoredFrom");
    const replay = await post(call, zip);
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as any).replayed).toBe(true);
    const job = (await (await call(`/interchange/restores/${body.jobId}`)).json()) as any;
    expect(job).toMatchObject({ jobId: body.jobId, status: "published", verifiedDigest: body.contentDigest });
    expect((await call("/interchange/restores/nope")).status).toBe(404);
  });

  it("reports a workspace that was never restored as native, without minting anything", async () => {
    const { call, shim } = harness();
    expect(((await (await call("/interchange/workspace")).json()) as any)).toEqual({ workspaceId: "default", namespace: null, origin: "native", restoredFrom: null });
    const plain = (await (await call("/revisions")).json()) as any[];
    expect(plain.every((r) => !("restored" in r))).toBe(true);
    expect(shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM workspaces`).get()).toEqual({ n: 0 });
  });

  it("asks for the confirmation, the key and a ZIP body, and refuses a workspace that has data", async () => {
    const zip = await zipOf();
    const { call, repo } = harness();
    expect((await post(call, zip, "")).status).toBe(400);
    expect((await post(call, zip, "?confirm=restore-into-empty-workspace", {})).status).toBe(400);
    expect((await call("/interchange/restores?confirm=restore-into-empty-workspace", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "k" }, body: "{}" })).status).toBe(400);
    await seedGraphF(repo);
    const full = await post(call, zip);
    expect(full.status).toBe(409);
    expect(((await full.json()) as any).code).toBe("WORKSPACE_NOT_EMPTY");
  });

  it("answers an archive that fails validation with 422 and its diagnostics, and writes nothing", async () => {
    const { call, shim } = harness();
    const before = dump(shim);
    const bad = await post(call, buildZip([{ name: "../evil", data: new TextEncoder().encode("x") }]));
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as any)).toMatchObject({ code: "UNSAFE_PATH", errors: [{ code: "UNSAFE_PATH" }] });
    const empty = await post(call, writeZip(new Map([["manifest.json", new TextEncoder().encode("{}")]])));
    expect(empty.status).toBe(422);
    expect(dump(shim)).toBe(before);
    expect(shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM interchange_jobs`).get()).toEqual({ n: 0 });
  });

  it("refuses to restore an archive into the workspace it came from", async () => {
    const { call, repo } = harness();
    await seedGraphF(repo);
    const zip = new Uint8Array(await (await call("/interchange/archive?acknowledgeSensitive=1&deterministic=1")).arrayBuffer());
    // (The ID collision of a second workspace in the same database is covered by the restore engine's own tests.)
    expect(((await (await post(call, zip)).json()) as any).code).toBe("WORKSPACE_NOT_EMPTY");
  });
});
