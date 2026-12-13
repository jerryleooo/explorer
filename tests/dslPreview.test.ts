/** #17 slice 2b: the per-op preview, the preview digests and PREVIEW_STALE, the proposal's original text, the creation race (§5.3, §5.5). */
import { describe, expect, it } from "vitest";
import { importArtifact } from "../src/interchange/importer";
import { candidateDigestOf } from "../src/interchange/preview";
import { API_LIMITS } from "../src/interchange/limits";
import { contentHashOf } from "../src/interchange/canonical";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphF, type GraphFSeed } from "./fixtures/graphF";

const app = createApp(async (_c, next) => next());

async function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
  const seed: GraphFSeed = await seedGraphF(repo);
  const call = (path: string, init?: RequestInit) => Promise.resolve(app.request(`http://localhost/api${path}`, init, env));
  const post = async (path: string, text: string, headers: Record<string, string> = {}) => {
    const res = await call(path, { method: "POST", headers: { "content-type": "text/x-egdl; charset=utf-8", ...headers }, body: text });
    return { status: res.status, body: (await res.json()) as any };
  };
  const snap = async () => JSON.parse(await (await call("/interchange/snapshot?deterministic=1")).text());
  const count = (name: string) => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n;
  const writes = () => ["proposals", "proposal_operations", "nodes", "edges", "sources", "interchange_jobs", "workspaces", "graph_revisions"].map(count).join(",");
  return { shim, env, repo, seed, call, post, snap, count, writes };
}

/** A patch against the snapshot revision: raise the confidence of `target` (a stale-able edit) and add evidence for it. */
function patchText(snap: { namespace: string; revision: { seq: number; revisionId: string } }, target: string, extra = "") {
  return `egdl 1.0 patch profile=full
format-version 1.0
namespace ${snap.namespace}
generator explorer "0.1.0" schema-level "0007"
base ${snap.revision.seq} ${snap.revision.revisionId}
features
requires

op raise: update node ${target} set confidence 0.95 expect confidence 0.6
${extra}`;
}

const FIRST_NODE = (snap: any) => snap.nodes.find((n: any) => n.knowledge?.confidence === 0.6 || n.confidence === 0.6)?.id as string;

describe("EGDL preview: per-op state and digests (#17 §5.5)", () => {
  it("the preview names each op's #6 state and the proposal it creates shows the same state; digests are stable and writes are zero", async () => {
    const h = await harness();
    const snap = await h.snap();
    const target = FIRST_NODE(snap);
    expect(target).toBeTruthy();
    // head moves after the author's base: the edit's `expect confidence 0.6` is now stale at head
    await h.repo.updateNode(target, { confidence: 0.3 });
    const text = patchText(snap, target);
    const before = h.writes();
    const one = await h.post("/interchange/validate?preview=1", text);
    const two = await h.post("/interchange/validate?preview=1", text);
    expect(one.status, JSON.stringify(one.body).slice(0, 500)).toBe(200);
    expect(h.writes()).toBe(before);
    expect(one.body.status).toBe("valid");
    expect(one.body.valid).toBe(true);
    const op = one.body.ops.find((o: any) => o.opId === "raise");
    expect(op, JSON.stringify(one.body.ops)).toMatchObject({ kind: "update_node", state: "conflict", conflict: { entityType: "node", entityId: target } });
    expect(op.conflict.changedInSeq).toBeGreaterThan(snap.revision.seq);
    expect(one.body.compiledAgainst.seq).toBe(snap.revision.seq);
    expect(one.body.head.seq).toBeGreaterThan(snap.revision.seq);
    for (const key of ["artifactDigest", "candidateDigest", "previewDigest"]) expect(one.body[key], key).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(two.body.previewDigest).toBe(one.body.previewDigest);
    expect(one.body.diff).toBeDefined();

    // preview = created proposal: the same op is in conflict in the proposal #6 stored
    const created = await h.post("/interchange/imports?expectedPreviewDigest=" + encodeURIComponent(one.body.previewDigest), text);
    expect(created.status, JSON.stringify(created.body).slice(0, 500)).toBe(201);
    const view = (await (await h.call(`/proposals/${created.body.proposal.id}`)).json()) as any;
    expect(view.stale).toBe(true);
    const diff = (await (await h.call(`/proposals/${created.body.proposal.id}/diff`)).json()) as any;
    expect(JSON.stringify(diff.blocked ?? diff)).toContain(target);
  });

  it("a pending op is `pending`, a patch #6 refuses is `invalid` with its diagnostics, an op after a conflict is `blocked` with its dependency", async () => {
    const h = await harness();
    const snap = await h.snap();
    const target = FIRST_NODE(snap);
    const ok = patchText(snap, target);
    const pending = await h.post("/interchange/validate?preview=1", ok);
    expect(pending.body.ops.map((o: any) => [o.opId, o.state])).toEqual([["raise", "pending"]]);

    // the author's expectation does not hold even at the base: the whole patch is invalid, as #6 would refuse it
    const wrong = ok.replace("expect confidence 0.6", "expect confidence 0.1");
    const invalid = await h.post("/interchange/validate?preview=1", wrong);
    expect(invalid.body.status).toBe("invalid");
    expect(invalid.body.valid).toBe(false);
    expect(invalid.body.diagnostics.map((d: any) => d.code)).toContain("EXPECT_MISMATCH");
    expect(invalid.body.previewDigest).toBeUndefined();
    expect((await h.post("/interchange/imports", wrong)).status).toBe(422);

    // an edge that depends on a conflicted update is blocked, not pending
    await h.repo.updateNode(target, { confidence: 0.3 });
    const chain = patchText(snap, target, `op add-e: add node $e1 evidence "Chain evidence" after raise\n  domain chips\n  confidence 0.5\n  generation ai_extracted\n  claim external speaker "R"\n`);
    const blockedPreview = await h.post("/interchange/validate?preview=1", chain);
    expect(blockedPreview.status, JSON.stringify(blockedPreview.body).slice(0, 400)).toBe(200);
    const states = Object.fromEntries(blockedPreview.body.ops.map((o: any) => [o.opId, o.state]));
    expect(states.raise).toBe("conflict");
    expect(states["add-e"]).toBe("blocked");
    const dependent = blockedPreview.body.ops.find((o: any) => o.opId === "add-e");
    expect(dependent.blocked).toMatchObject({ opId: "add-e", code: "blocked_dependency", dependencyOpIds: ["raise"] });
  });

  it("candidateDigest ignores minted IDs; previewDigest changes with the head, the options, the text and a source's text outside the quoted lines", async () => {
    const h = await harness();
    const snap = await h.snap();
    const target = FIRST_NODE(snap);
    // a new `source` carries its text; the op only cites the first line, so editing the second line leaves the op alone
    const doc = async (content: string) =>
      `${patchText(snap, target)}\nsource s1 text external "doc.txt" ${await contentHashOf(content)}\n  created "2026-12-01T09:00:01.000Z"\n  text ${JSON.stringify(content)}\n`;
    const a = await h.post("/interchange/validate?preview=1", await doc("line one\nline two"));
    expect(a.status, JSON.stringify(a.body).slice(0, 500)).toBe(200);
    expect(a.body.valid, JSON.stringify(a.body).slice(0, 500)).toBe(true);
    const b = await h.post("/interchange/validate?preview=1", await doc("line one\nline two edited"));
    expect(b.body.candidateDigest).toBe(a.body.candidateDigest);
    expect(b.body.artifactDigest).not.toBe(a.body.artifactDigest);
    expect(b.body.previewDigest).not.toBe(a.body.previewDigest);
    const layout = await h.post("/interchange/validate?preview=1&layout=ignore", await doc("line one\nline two"));
    expect(layout.body.previewDigest).not.toBe(a.body.previewDigest);
    await h.repo.updateNode(snap.nodes[3].id, { body: "head moved" });
    const moved = await h.post("/interchange/validate?preview=1", await doc("line one\nline two"));
    expect(moved.body.previewDigest).not.toBe(a.body.previewDigest);
    expect(moved.body.head.seq).toBeGreaterThan(a.body.head.seq);
  });

  it("candidateDigestOf: equal ops with different minted IDs have equal digests; a different op or base does not", async () => {
    const ops = (id: string, edge: string, op1: string, op2: string) => [
      { opId: op1, kind: "add_node", node: { id, type: "question", title: "t" } },
      { opId: op2, kind: "add_edge", edge: { id: edge, sourceId: id, targetId: "existing", type: "supports" }, dependsOn: [op1] },
    ];
    const a = await candidateDigestOf(ops("uuid-1", "uuid-2", "oa", "ob"), 5);
    expect(await candidateDigestOf(ops("uuid-9", "uuid-8", "x1", "x2"), 5)).toBe(a);
    expect(await candidateDigestOf(ops("uuid-9", "uuid-8", "x1", "x2"), 6)).not.toBe(a);
    const different = ops("uuid-1", "uuid-2", "oa", "ob");
    (different[0] as any).node.title = "other";
    expect(await candidateDigestOf(different, 5)).not.toBe(a);
  });
});

describe("EGDL create review: PREVIEW_STALE and the removed-reference window (#17 §5.5)", () => {
  it("a changed digest is 409 PREVIEW_STALE with the new preview and zero writes; the confirmed digest creates", async () => {
    const h = await harness();
    const snap = await h.snap();
    const target = FIRST_NODE(snap);
    const text = patchText(snap, target);
    const preview = await h.post("/interchange/validate?preview=1", text);
    await h.repo.updateNode(snap.nodes[3].id, { body: "an unrelated head advance" });
    const before = h.writes();
    const stale = await h.post(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(preview.body.previewDigest)}`, text);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("PREVIEW_STALE");
    expect(stale.body.preview.previewDigest).not.toBe(preview.body.previewDigest);
    expect(h.writes()).toBe(before);
    // different options are a different preview as well
    const options = await h.post(`/interchange/imports?layout=ignore&expectedPreviewDigest=${encodeURIComponent(stale.body.preview.previewDigest)}`, text);
    expect(options.status).toBe(409);
    expect(h.writes()).toBe(before);
    const confirmed = await h.post(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(stale.body.preview.previewDigest)}`, text);
    expect(confirmed.status, JSON.stringify(confirmed.body).slice(0, 400)).toBe(201);
  });

  it("precedence: a referenced node removed after a successful preview is 409 PREVIEW_STALE whose preview is invalid and carries the code; without a digest it is 409 REFERENCE_REMOVED_SINCE_BASE", async () => {
    const h = await harness();
    const snap = await h.snap();
    const target = FIRST_NODE(snap);
    const [a, b] = snap.nodes.map((n: any) => n.id as string).filter((id: string) => id !== target);
    const text = patchText(snap, target, `op link: add edge $x ${a} contradicts ${b}\n`);
    const preview = await h.post("/interchange/validate?preview=1", text);
    expect(preview.body.valid, JSON.stringify(preview.body).slice(0, 400)).toBe(true);
    await h.repo.deleteNode(b);
    const before = h.writes();
    const withDigest = await h.post(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(preview.body.previewDigest)}`, text);
    expect(withDigest.status).toBe(409);
    expect(withDigest.body.code).toBe("PREVIEW_STALE");
    expect(withDigest.body.preview.status).toBe("invalid");
    const hit = withDigest.body.preview.diagnostics.find((d: any) => d.code === "REFERENCE_REMOVED_SINCE_BASE");
    expect(hit?.location?.line).toBeGreaterThan(1);
    expect(h.writes()).toBe(before);
    const bare = await h.post("/interchange/imports", text);
    expect(bare.status).toBe(409);
    expect(bare.body.code).toBe("REFERENCE_REMOVED_SINCE_BASE");
    expect(bare.body.preview.status).toBe("invalid");
    expect(h.writes()).toBe(before);
  });

  it("a readable pure-add document is compiled against the head, so any head advance is PREVIEW_STALE; its digest is stable otherwise", async () => {
    const h = await harness();
    const exported = await (await h.call("/interchange/snapshot?deterministic=1&encoding=egdl&profile=readable")).text();
    const ns = /namespace (\S+)/.exec(exported)![1];
    const doc = `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\nnode a1 question "Standalone"\nnode a2 hypothesis "Other"\nedge e1 a1 supports a2\n`;
    const one = await h.post("/interchange/validate?preview=1", doc);
    const two = await h.post("/interchange/validate?preview=1", doc);
    expect(one.body.valid, JSON.stringify(one.body).slice(0, 500)).toBe(true);
    expect(one.body.compiledAgainst.how).toBe("head-at-compile");
    expect(two.body.previewDigest).toBe(one.body.previewDigest);
    await h.repo.updateNode((await h.snap()).nodes[0].id, { body: "unrelated advance" });
    const stale = await h.post(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(one.body.previewDigest)}`, doc);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("PREVIEW_STALE");
    const fresh = await h.post("/interchange/validate?preview=1", doc);
    const created = await h.post(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(fresh.body.previewDigest)}`, doc);
    expect(created.status, JSON.stringify(created.body).slice(0, 400)).toBe(201);
  });
});

describe("the original text is the proposal's source; the creation race is explained (#17 §5.3, §9)", () => {
  it("keeps the submitted DSL text as the proposal's interchange source", async () => {
    const h = await harness();
    const snap = await h.snap();
    const text = patchText(snap, FIRST_NODE(snap));
    const created = await h.post("/interchange/imports", text);
    expect(created.status).toBe(201);
    const row = h.shim.sqlite.prepare(`SELECT s.kind AS kind, s.content AS content FROM proposals p JOIN sources s ON s.id = p.source_id WHERE p.id = ?`).get(created.body.proposal.id) as { kind: string; content: string };
    expect(row.kind).toBe("interchange");
    expect(row.content).toBe(text);
  });

  it("a document over the source bound keeps the manifest summary only (library)", async () => {
    const h = await harness();
    const snap = await h.snap();
    const deps = { db: new D1SqlDatabase(h.shim.asD1Database()), workspaceId: "default", repo: h.repo, namespaces: new SqlNamespaceStore(new D1SqlDatabase(h.shim.asD1Database()), "default"), limits: API_LIMITS };
    const body = JSON.stringify({ ...snap, kind: snap.kind });
    const big = "x".repeat(400_001);
    const res = await importArtifact(deps as never, { body, sourceText: big });
    const content = (h.shim.sqlite.prepare(`SELECT s.content AS content FROM proposals p JOIN sources s ON s.id = p.source_id WHERE p.id = ?`).get(res.proposal.id) as { content: string }).content;
    expect(content).not.toBe(big);
    expect(content.length).toBeLessThan(5000);
    expect(content).toContain("contentDigest");
  });

  it("race, base == head: the node is removed between the check and the batch → 409 REFERENCE_REMOVED_SINCE_BASE with a located diagnostic and the new preview, nothing written", async () => {
    const h = await harness();
    const snap = await h.snap();
    const target = FIRST_NODE(snap);
    const [a, b] = snap.nodes.map((n: any) => n.id as string).filter((id: string) => id !== target);
    const text = patchText(snap, target, `op link: add edge $x ${a} contradicts ${b}\n`);
    const second = new SqlGraphRepository(new D1SqlDatabase(h.shim.asD1Database()));
    let after = "";
    h.shim.beforeBatch = async () => {
      h.shim.beforeBatch = undefined;
      await second.deleteNode(b);
      after = h.writes();
    };
    const res = await h.post("/interchange/imports", text);
    expect(res.status, JSON.stringify(res.body).slice(0, 500)).toBe(409);
    expect(res.body.code).toBe("REFERENCE_REMOVED_SINCE_BASE");
    expect(res.body.preview.status).toBe("invalid");
    expect(h.writes()).toBe(after);
  });

  it("race, head moved but every reference is still there → 409 PREVIEW_STALE; head unchanged → 500 STORAGE_INTEGRITY_ERROR (never reported as stale)", async () => {
    const h = await harness();
    const snap = await h.snap();
    const target = FIRST_NODE(snap);
    const [a, b] = snap.nodes.map((n: any) => n.id as string).filter((id: string) => id !== target);
    const text = patchText(snap, target, `op link: add edge $x ${a} contradicts ${b}\n`);
    const second = new SqlGraphRepository(new D1SqlDatabase(h.shim.asD1Database()));
    h.shim.beforeBatch = async () => {
      h.shim.beforeBatch = undefined;
      await second.updateNode(snap.nodes[3].id, { body: "head moves, references stay" });
      throw new Error("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT");
    };
    const stale = await h.post("/interchange/imports", text);
    expect(stale.status, JSON.stringify(stale.body).slice(0, 500)).toBe(409);
    expect(stale.body.code).toBe("PREVIEW_STALE");

    const fresh = await harness();
    const snap2 = await fresh.snap();
    const t2 = FIRST_NODE(snap2);
    const [c, d] = snap2.nodes.map((n: any) => n.id as string).filter((id: string) => id !== t2);
    const text2 = patchText(snap2, t2, `op link: add edge $x ${c} led_to ${d}\n`);
    fresh.shim.beforeBatch = () => {
      fresh.shim.beforeBatch = undefined;
      throw new Error("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT");
    };
    const integrity = await fresh.post("/interchange/imports", text2);
    expect(integrity.status).toBe(500);
    expect(integrity.body.code).toBe("STORAGE_INTEGRITY_ERROR");
    expect(JSON.stringify(integrity.body)).not.toContain("PREVIEW_STALE");
  });
});
