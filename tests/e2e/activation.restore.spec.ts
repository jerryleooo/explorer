/**
 * #29 A7 restore (spec §10.3 V4): the archive exported from the finished activation journey (project "api") is restored into a
 * different, clean instance (project "restore": own D1, Worker and port) through the #16 restore API. Passes only when the
 * restored workspace carries the same accepted graph, the same history up to the archive head and the same content digest, and
 * the restore is labelled as restored. Needs project "api" to have run first (playwright `dependencies` does that).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/activation";
const apiPort = Number(process.env.E2E_ACTIVATION_PORT ?? 5196);
const source = `http://localhost:${apiPort}/api`;
const CONFIRM = "restore-into-empty-workspace";

const json = async (url: string) => {
  const res = await fetch(url);
  expect(res.ok, `${url} -> ${res.status}`).toBeTruthy();
  return res.json();
};
const canon = (graph: any) => ({
  nodes: graph.nodes.map((n: any) => ({ id: n.id, type: n.type, title: n.title, body: n.body, status: n.status, domain: n.domain, confidence: n.confidence, claimAttribution: n.claimAttribution, frontier: n.frontier && { nextAction: n.frontier.nextAction, potential: n.frontier.potential, uncertainty: n.frontier.uncertainty } })).sort((a: any, b: any) => a.id.localeCompare(b.id)),
  edges: graph.edges.map((e: any) => ({ id: e.id, sourceId: e.sourceId, targetId: e.targetId, type: e.type })).sort((a: any, b: any) => a.id.localeCompare(b.id)),
});

test("A7 restore: the archive of the finished journey restores into a clean instance with the same graph, history and digest", async ({ request, baseURL }) => {
  const before = await json(`${source}/graph`);
  expect(before.nodes.length, "run after project api (it builds the journey)").toBeGreaterThan(5);
  const srcHead = await json(`${source}/revisions/head`);
  const archive = Buffer.from(await (await fetch(`${source}/interchange/archive?acknowledgeSensitive=1&deterministic=1`)).arrayBuffer());

  // The target really is clean: no nodes, native origin.
  expect((await (await request.get("/api/graph")).json()).nodes).toHaveLength(0);
  expect((await (await request.get("/api/interchange/workspace")).json()).origin).toBe("native");

  const res = await request.post(`/api/interchange/restores?confirm=${CONFIRM}`, { data: archive, headers: { "content-type": "application/zip", "Idempotency-Key": "activation-a7-restore" } });
  expect(res.status(), await res.text()).toBe(201);
  const result = await res.json();
  expect(result).toMatchObject({ status: "published", replayed: false });
  expect(result.head.seq, "restored head equals the source head").toBe(srcHead.seq);

  // Same accepted graph (ids, text, attribution, frontier) and the same history.
  expect(canon(await (await request.get("/api/graph")).json())).toEqual(canon(before));
  const srcRevs: any[] = await json(`${source}/revisions?limit=200`);
  const dstRevs: any[] = await (await request.get("/api/revisions?limit=200")).json();
  expect(dstRevs.map((r) => ({ seq: r.seq, kind: r.kind, actorType: r.actorType }))).toEqual(srcRevs.map((r) => ({ seq: r.seq, kind: r.kind, actorType: r.actorType })));
  expect(dstRevs.every((r) => r.restored === true), "every restored revision is labelled as restored").toBeTruthy();

  // Lineage, digest and a second export of the restored instance validate and carry the same content digest.
  const lineage = await (await request.get("/api/interchange/workspace")).json();
  expect(lineage.origin).toBe("restored");
  expect(lineage.restoredFrom.contentDigest).toBe(result.contentDigest);
  const again = await request.get("/api/interchange/archive?acknowledgeSensitive=1&deterministic=1");
  const validated = await (await request.post("/api/interchange/validate", { data: await again.body(), headers: { "content-type": "application/zip" } })).json();
  expect(validated.valid, JSON.stringify(validated.diagnostics ?? [])).toBe(true);
  // The restored workspace re-exports to the same content: every record set (nodes, edges, anchors, sources, proposals, review logs,
  // revisions and their changes) has the same counts and the manifest's content digest covers all record bytes.
  const original = await (await request.post("/api/interchange/validate", { data: archive, headers: { "content-type": "application/zip" } })).json();
  expect(validated.counts, "same record counts per table").toEqual(original.counts);
  expect(Object.values(original.counts as Record<string, number>).some((n) => n > 0)).toBe(true);
  expect(validated.head.seq).toBe(original.head.seq);
  expect(validated.manifestDigest, "a deterministic re-export of the restored workspace has the source's manifest digest").toBe(original.manifestDigest);

  // Replaying the same request returns the same published job and writes nothing more.
  const replay = await request.post(`/api/interchange/restores?confirm=${CONFIRM}`, { data: archive, headers: { "content-type": "application/zip", "Idempotency-Key": "activation-a7-restore" } });
  expect(replay.status()).toBe(200);
  expect((await replay.json()).replayed).toBe(true);
  // A different key into a non-empty workspace is refused and changes nothing.
  const refused = await request.post(`/api/interchange/restores?confirm=${CONFIRM}`, { data: archive, headers: { "content-type": "application/zip", "Idempotency-Key": "activation-a7-restore-2" } });
  expect(refused.ok()).toBe(false);
  expect((await (await request.get("/api/revisions/head")).json()).seq).toBe(srcHead.seq);

  mkdirSync(out, { recursive: true });
  const evidence = { step: "A7-restore", status: "pass", source: "project api", sourceHeadSeq: srcHead.seq, restoredHeadSeq: result.head.seq, contentDigest: result.contentDigest, nodes: before.nodes.length, edges: before.edges.length, counts: result.counts, target: baseURL };
  writeFileSync(`${out}/evidence-restore.json`, JSON.stringify(evidence, null, 2) + "\n");
});
