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
