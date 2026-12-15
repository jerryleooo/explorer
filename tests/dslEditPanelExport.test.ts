import { describe, expect, it } from "vitest";
import { exportSnapshot } from "../src/interchange/export";
import { UNMINTED_NAMESPACE } from "../src/interchange/importer";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { NodeSqliteDatabase } from "./nodeSqlite";

async function rows(db: NodeSqliteDatabase) {
  return {
    namespaces: await db.first<{ n: number }>(`SELECT count(*) AS n FROM workspaces`),
    revisions: await db.first<{ n: number }>(`SELECT count(*) AS n FROM graph_revisions`),
  };
}

describe("#17 Edit as text: opening the panel (read-only export) writes nothing", () => {
  it("a workspace with no history is WORKSPACE_NOT_BASELINED and nothing is created", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const namespaces = new SqlNamespaceStore(db, "default");
    const before = await rows(db);
    await expect(exportSnapshot({ repo, namespaces }, { revision: "head", readOnly: true })).rejects.toMatchObject({ code: "WORKSPACE_NOT_BASELINED" });
    expect(await rows(db)).toEqual(before);
  });

  it("a baselined workspace exports without minting its namespace", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const namespaces = new SqlNamespaceStore(db, "default");
    await repo.createNode({ type: "question", title: "q", domain: "d" });
    const before = await rows(db);
    const snapshot = await exportSnapshot({ repo, namespaces }, { revision: "head", readOnly: true });
    expect(snapshot.nodes).toHaveLength(1);
    expect(snapshot.namespace, "an unminted namespace is exported as the fixed placeholder the import path understands").toBe(UNMINTED_NAMESPACE);
    expect(await rows(db)).toEqual(before);
  });
});

import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";

describe("#17 Edit as text over HTTP on a brand-new workspace", () => {
  const app = createApp(async (_c, next) => next());
  const EGDL = { "content-type": "text/x-egdl; charset=utf-8" };

  it("readonly export refuses without writing; the panel's starting text previews and creates one review", async () => {
    const shim = new D1Shim();
    const env = { DB: shim.asD1Database() } as unknown as Env;
    const call = (path: string, init?: RequestInit) => Promise.resolve(app.request(`http://localhost/api${path}`, init, env));
    const count = (t: string) => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

    const exported = await call("/interchange/snapshot?revision=head&readonly=1&encoding=egdl&profile=readable");
    expect(exported.status).toBe(422);
    expect(((await exported.json()) as { code: string }).code).toBe("WORKSPACE_NOT_BASELINED");
    expect(count("workspaces")).toBe(0);
    expect(count("graph_revisions")).toBe(0);

    const text = 'egdl 1.0 graph profile=readable\n\nnode first_text question "First from text"\n  domain TXT\n';
    const preview = (await (await call("/interchange/validate?preview=1", { method: "POST", headers: EGDL, body: text })).json()) as any;
    expect(preview.status, JSON.stringify(preview.diagnostics)).toBe("valid");
    expect(count("workspaces"), "preview writes nothing").toBe(0);
    const created = await call(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(preview.previewDigest)}`, { method: "POST", headers: { ...EGDL, "Idempotency-Key": "k1" }, body: text });
    expect(created.status, await created.clone().text()).toBe(201);
  });
});

describe("#17 Edit as text: Full text of a not-yet-minted workspace, and receipt recovery", () => {
  const app = createApp(async (_c, next) => next());
  const EGDL = { "content-type": "text/x-egdl; charset=utf-8" };
  const setup = async () => {
    const shim = new D1Shim();
    const env = { DB: shim.asD1Database() } as unknown as Env;
    const { D1SqlDatabase } = await import("../src/storage/d1");
    const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
    const { node } = await repo.createNode({ type: "hypothesis", title: "Original title", domain: "TXT" });
    const call = (path: string, init?: RequestInit) => Promise.resolve(app.request(`http://localhost/api${path}`, init, env));
    const count = (t: string) => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    return { call, count, node, shim };
  };

  it("Full: preview and create agree (update_node on the original ID), and the placeholder is bound to the real namespace", async () => {
    const { call, count, node, shim } = await setup();
    expect(count("workspaces")).toBe(0);
    const text = (await (await call("/interchange/snapshot?revision=head&readonly=1&encoding=egdl&profile=full")).text()).replace('"Original title"', '"Edited title"');
    const preview = (await (await call("/interchange/validate?preview=1", { method: "POST", headers: EGDL, body: text })).json()) as any;
    expect(preview.status, JSON.stringify(preview.diagnostics)).toBe("valid");
    expect(preview.ops.map((o: any) => o.kind)).toEqual(["update_node"]);
    const created = await call(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(preview.previewDigest)}`, { method: "POST", headers: { ...EGDL, "Idempotency-Key": "full-1" }, body: text });
    expect(created.status, await created.clone().text()).toBe(201);
    const { proposal } = (await created.json()) as any;
    const ops = shim.sqlite.prepare(`SELECT kind FROM proposal_operations WHERE proposal_id = ?`).all(proposal.id) as Array<{ kind: string }>;
    expect(ops.map((o) => o.kind)).toEqual(["update_node"]);
    const target = shim.sqlite.prepare(`SELECT payload FROM proposal_operations WHERE proposal_id = ?`).get(proposal.id) as { payload: string };
    expect(JSON.parse(target.payload).nodeId, "the original ID is kept").toBe(node.id);
    expect(count("nodes")).toBe(1);
    const ns = shim.sqlite.prepare(`SELECT namespace FROM workspaces`).get() as { namespace: string };
    expect(ns.namespace).not.toBe("00000000-0000-4000-8000-000000000000");
  });

  it("a retry with the same key and exact text recovers the receipt even after the pending state changed; other text does not", async () => {
    const { call, count } = await setup();
    const exported = await (await call("/interchange/snapshot?revision=head&readonly=1&encoding=egdl&profile=readable")).text();
    const text = `${exported}\nnode added_one evidence "Added"\n  domain TXT\n`;
    const previewOf = async (t: string) => (await (await call("/interchange/validate?preview=1", { method: "POST", headers: EGDL, body: t })).json()) as any;
    const create = (t: string, digest: string, key: string) => call(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(digest)}`, { method: "POST", headers: { ...EGDL, "Idempotency-Key": key }, body: t });
    const p1 = await previewOf(text);
    const first = await create(text, p1.previewDigest, "recover-1");
    expect(first.status, await first.clone().text()).toBe(201);
    const firstBody = (await first.json()) as any;
    const proposals = count("proposals");

    // the pending add now changes the preview: the old digest is stale, yet the same submission is recovered
    const again = await create(text, p1.previewDigest, "recover-1");
    expect(again.status).toBe(201);
    expect(again.headers.get("Idempotency-Replayed")).toBe("true");
    expect(((await again.json()) as any).proposal.id).toBe(firstBody.proposal.id);
    expect(count("proposals")).toBe(proposals);

    // different text under the same key is not a retry
    const other = `${text}  confidence 0.5\n`;
    const p2 = await previewOf(other);
    const refused = await create(other, p2.previewDigest ?? "x", "recover-1");
    expect(refused.status).not.toBe(201);
    expect(count("proposals")).toBe(proposals);
  });

  it("Full: another export minting the namespace between Preview and Create does not change what is created", async () => {
    const { call, node, shim } = await setup();
    const text = (await (await call("/interchange/snapshot?revision=head&readonly=1&encoding=egdl&profile=full")).text()).replace('"Original title"', '"Edited title"');
    const first = (await (await call("/interchange/validate?preview=1", { method: "POST", headers: EGDL, body: text })).json()) as any;
    expect(first.ops.map((o: any) => o.kind)).toEqual(["update_node"]);
    await call("/interchange/snapshot?revision=head"); // an ordinary export mints the namespace
    const refreshed = (await (await call("/interchange/validate?preview=1", { method: "POST", headers: EGDL, body: text })).json()) as any;
    expect(refreshed.ops.map((o: any) => o.kind), "preview binds the placeholder like Create does").toEqual(["update_node"]);
    const created = await call(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(refreshed.previewDigest)}`, { method: "POST", headers: { ...EGDL, "Idempotency-Key": "mint-1" }, body: text });
    expect(created.status, await created.clone().text()).toBe(201);
    const { proposal } = (await created.json()) as any;
    const rows = shim.sqlite.prepare(`SELECT kind, payload FROM proposal_operations WHERE proposal_id = ?`).all(proposal.id) as Array<{ kind: string; payload: string }>;
    expect(rows.map((r) => r.kind)).toEqual(["update_node"]);
    expect(JSON.parse(rows[0]!.payload).nodeId).toBe(node.id);
  });

  it("the key's identity includes the options: same key with other options is IDEMPOTENCY_KEY_REUSED, not a replay", async () => {
    const { call, count } = await setup();
    const exported = await (await call("/interchange/snapshot?revision=head&readonly=1&encoding=egdl&profile=readable")).text();
    const text = `${exported}\nnode opt_one evidence "Opt"\n  domain TXT\n`;
    const preview = (await (await call("/interchange/validate?preview=1", { method: "POST", headers: EGDL, body: text })).json()) as any;
    const post = (query: string, digest: string) => call(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(digest)}${query}`, { method: "POST", headers: { ...EGDL, "Idempotency-Key": "opt-1" }, body: text });
    expect((await post("", preview.previewDigest)).status).toBe(201);
    const proposals = count("proposals");
    for (const query of ["&layout=ignore", "&rebaseToCurrentHead=1"]) {
      const res = await post(query, preview.previewDigest);
      expect(res.status).toBe(422);
      expect(((await res.json()) as any).code).toBe("IDEMPOTENCY_KEY_REUSED");
    }
    expect(count("proposals")).toBe(proposals);
  });

  it("a text beyond the source-keeping bound is still recovered by key after the head moved", async () => {
    const { call, count, node } = await setup();
    const exported = await (await call("/interchange/snapshot?revision=head&readonly=1&encoding=egdl&profile=readable")).text();
    let text = exported;
    for (let i = 0; i < 5; i++) text += `\nnode big_${i} evidence "Big ${i}"\n  domain TXT\n  body """\n${Array.from({ length: 90 }, () => `    ${"x".repeat(1000)}`).join("\n")}\n    """\n`;
    expect(text.length).toBeGreaterThan(400_000);
    const preview = (await (await call("/interchange/validate?preview=1", { method: "POST", headers: EGDL, body: text })).json()) as any;
    expect(preview.status, JSON.stringify(preview.diagnostics).slice(0, 300)).toBe("valid");
    const post = (digest: string) => call(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(digest)}`, { method: "POST", headers: { ...EGDL, "Idempotency-Key": "long-1" }, body: text });
    const first = await post(preview.previewDigest);
    expect(first.status, (await first.clone().text()).slice(0, 300)).toBe(201);
    const id = ((await first.json()) as any).proposal.id;
    // the head moves (an unrelated accepted edit), so the original digest is stale for a first request
    await call(`/nodes/${node.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Moved on" }) });
    const proposals = count("proposals");
    const again = await post(preview.previewDigest);
    expect(again.status).toBe(201);
    expect(again.headers.get("Idempotency-Replayed")).toBe("true");
    expect(((await again.json()) as any).proposal.id).toBe(id);
    expect(count("proposals")).toBe(proposals);
  });

  it("identical concurrent submissions (same key, text, digest) all return the one proposal; exactly one is created", async () => {
    const { call, count, node } = await setup();
    const text = (await (await call("/interchange/snapshot?revision=head&readonly=1&encoding=egdl&profile=full")).text()).replace('"Original title"', '"Edited title"');
    const preview = (await (await call("/interchange/validate?preview=1", { method: "POST", headers: EGDL, body: text })).json()) as any;
    expect(preview.ops.map((o: any) => o.kind)).toEqual(["update_node"]);
    const post = () => call(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(preview.previewDigest)}`, { method: "POST", headers: { ...EGDL, "Idempotency-Key": "race-1" }, body: text });
    const results = await Promise.all(Array.from({ length: 8 }, () => post()));
    const bodies = await Promise.all(results.map(async (r) => ({ status: r.status, body: (await r.json()) as any })));
    expect(bodies.map((b) => b.status), JSON.stringify(bodies.filter((b) => b.status !== 201).map((b) => b.body)).slice(0, 300)).toEqual(Array(8).fill(201));
    expect(new Set(bodies.map((b) => b.body.proposal.id)).size).toBe(1);
    expect(count("proposals")).toBe(1);
    void node;
  });
});
