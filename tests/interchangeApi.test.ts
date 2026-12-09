import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { API_LIMITS } from "../src/interchange/limits";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphF } from "./fixtures/graphF";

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
    expect(body.formats[0].kinds).toEqual(["snapshot", "patch"]);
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
