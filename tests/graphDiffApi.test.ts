import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { buildInputBPatch, seedGraphA } from "./fixtures/graphA";
import { LARGE_SUMMARY, buildLargeGraph } from "./fixtures/largeGraph";
import { buildTimeline } from "./fixtures/timeline";

/** These suites exercise the API itself; identity is covered by tests/access*.test.ts. */
const app = createApp(async (_c, next) => next());

function makeApiHarness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));

  const req = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      `http://localhost/api${path}`,
      {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
    const json = res.status === 204 ? null : await res.json();
    return { status: res.status, body: json as Record<string, unknown> };
  };

  return { shim, env, repo, req };
}

describe("Graph Diff HTTP API (Hono + D1Shim)", () => {
  it("AC1: POST /api/patches and GET /api/proposals/:id/diff preview exact changes without mutating accepted Graph A", async () => {
    const { repo, req } = makeApiHarness();
    const seed = await seedGraphA(repo);
    const graphBefore = await req("GET", "/graph");
    const headBefore = await req("GET", "/revisions/head");

    const created = await req("POST", "/patches", { ...buildInputBPatch(seed), idempotencyKey: "api-ac1-input" });
    expect(created.status).toBe(201);
    const proposalId = (created.body.proposal as { id: string }).id;

    const diffRes = await req("GET", `/proposals/${proposalId}/diff`);
    expect(diffRes.status).toBe(200);
    expect((diffRes.body.preview as { summary: unknown }).summary).toMatchObject({
      nodesAdded: 1,
      nodesChanged: 1,
      nodesRemoved: 0,
      nodesMerged: 0,
      edgesAdded: 2,
      linksBetweenExisting: 1,
      edgesChanged: 0,
      edgesRemoved: 0,
      frontierOpened: 0,
      frontierReopened: 1,
      frontierResolved: 0,
      frontierChanged: 0,
      sourcesAttached: 1,
    });

    expect(await req("GET", "/graph")).toEqual(graphBefore);
    expect(await req("GET", "/revisions/head")).toEqual(headBefore);
  });

  it("AC2: POST /api/proposals/:id/decisions enforces 422 DEPENDENCY_REQUIRED, commits selection, and exposes GET /api/graph?revision & GET /api/diff", async () => {
    const { repo, req } = makeApiHarness();
    const seed = await seedGraphA(repo);
    const created = await req("POST", "/patches", { ...buildInputBPatch(seed, "api-e2", "api-e2-h", "api-q-e1"), idempotencyKey: "api-ac2-input" });
    const proposalId = (created.body.proposal as { id: string }).id;

    const missingDep = await req("POST", `/proposals/${proposalId}/decisions`, {
      accept: ["op-edge-e2-h"],
      idempotencyKey: "api-dep-fail",
    });
    expect(missingDep.status).toBe(422);
    expect(missingDep.body.code).toBe("DEPENDENCY_REQUIRED");

    const ok = await req("POST", `/proposals/${proposalId}/decisions`, {
      accept: ["op-edge-e2-h", "op-update-h"],
      reject: ["op-edge-q-e1"],
      includeDependencies: true,
      idempotencyKey: "api-ac2",
    });
    expect(ok.status).toBe(200);
    const revSeq = (ok.body.revision as { seq: number }).seq;
    expect(revSeq).toBe(seed.headSeq + 1);

    const graphAtBefore = await req("GET", `/graph?revision=${seed.headSeq}`);
    expect((graphAtBefore.body.nodes as Array<{ id: string }>).some((n) => n.id === "api-e2")).toBe(false);

    const graphAtAfter = await req("GET", `/graph?revision=${revSeq}`);
    expect((graphAtAfter.body.nodes as Array<{ id: string }>).some((n) => n.id === "api-e2")).toBe(true);

    const diffRes = await req("GET", `/diff?from=${seed.headSeq}&to=${revSeq}`);
    expect(diffRes.status).toBe(200);
    expect((diffRes.body.summary as Record<string, number>).nodesAdded).toBe(1);
    expect((diffRes.body.summary as Record<string, number>).nodesChanged).toBe(1);

    // Invalid range from > to -> 422
    const badRange = await req("GET", `/diff?from=${revSeq}&to=${seed.headSeq}`);
    expect(badRange.status).toBe(422);
  });

  it("AC5: returns 409 STALE_CONFLICT on overlapping drafts, supports refresh + edit + re-accept, and replays idempotencyKey with 200 replayed: true", async () => {
    const { repo, req } = makeApiHarness();
    const seed = await seedGraphA(repo);

    const p1 = await req("POST", "/patches", {
      operations: [{ opId: "p1-h", kind: "update_node", nodeId: seed.h.id, set: { body: "First update" } }],
      idempotencyKey: "http-p1-input",
    });
    const p2 = await req("POST", "/patches", {
      operations: [{ opId: "p2-h", kind: "update_node", nodeId: seed.h.id, set: { body: "Second update" } }],
      idempotencyKey: "http-p2-input",
    });
    const p1Id = (p1.body.proposal as { id: string }).id;
    const p2Id = (p2.body.proposal as { id: string }).id;

    const r1 = await req("POST", `/proposals/${p1Id}/decisions`, { accept: "all", idempotencyKey: "http-p1" });
    expect(r1.status).toBe(200);

    // Replay same key -> 200 replayed: true
    const replay = await req("POST", `/proposals/${p1Id}/decisions`, { accept: "all", idempotencyKey: "http-p1" });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    // Overlapping P2 -> 409 STALE_CONFLICT
    const conflict = await req("POST", `/proposals/${p2Id}/decisions`, { accept: "all", idempotencyKey: "http-p2" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("STALE_CONFLICT");

    // Refresh P2 -> op marked conflict -> edit op -> commit cleanly
    const unkeyed = await req("POST", `/proposals/${p2Id}/refresh`);
    expect(unkeyed.status).toBe(422);
    expect(unkeyed.body.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    const refreshed = await req("POST", `/proposals/${p2Id}/refresh`, { idempotencyKey: "http-p2-refresh" });
    expect(refreshed.status).toBe(200);
    expect((refreshed.body.conflicts as unknown[]).length).toBe(1);

    const edited = await req("PATCH", `/proposals/${p2Id}/operations/p2-h`, {
      op: { set: { body: "Merged human resolution" } },
      idempotencyKey: "http-p2-edit",
    });
    expect(edited.status).toBe(200);

    const r2 = await req("POST", `/proposals/${p2Id}/decisions`, { accept: ["p2-h"], idempotencyKey: "http-p2-resolved" });
    expect(r2.status).toBe(200);
  });

  it("AC6: cursor reads never advance last_seen, forward-only ack works, backward ack returns 422, and revision list/detail work", async () => {
    const { repo, req } = makeApiHarness();
    const seed = await seedGraphA(repo);

    const c0 = await req("GET", "/cursors/last_seen");
    expect(c0.status).toBe(200);
    expect(c0.body.revisionSeq).toBe(0);
    expect(c0.body.head).toBe(seed.headSeq);

    // Reading diff does NOT advance cursor
    const d0 = await req("GET", "/diff?from=last_seen&to=head");
    expect(d0.status).toBe(200);
    expect((await req("GET", "/cursors/last_seen")).body.revisionSeq).toBe(0);

    // Ack forward
    const ack1 = await req("POST", "/cursors/last_seen/ack", { revisionSeq: seed.headSeq });
    expect(ack1.status).toBe(200);
    expect(ack1.body.revisionSeq).toBe(seed.headSeq);

    // Ack backward -> 422
    const ackBack = await req("POST", "/cursors/last_seen/ack", { revisionSeq: 0 });
    expect(ackBack.status).toBe(422);

    // Revision list and detail
    const listRes = await req("GET", "/revisions?limit=10");
    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body)).toBe(true);

    const detailRes = await req("GET", `/revisions/${seed.headSeq}`);
    expect(detailRes.status).toBe(200);
    expect((detailRes.body.revision as { seq: number }).seq).toBe(seed.headSeq);
  });

  it("AC8: serves non-adjacent, historical and time-range comparisons over HTTP", async () => {
    const { repo, req } = makeApiHarness();
    const tl = await buildTimeline(repo);

    const diff = await req("GET", `/diff?from=${tl.r1}&to=${tl.r14}`);
    expect(diff.status).toBe(200);
    expect(diff.body.totalSummary).toMatchObject({ nodesMerged: 3, nodesRemoved: 2 });
    const at13 = await req("GET", `/graph?revision=${tl.r13}`);
    expect((at13.body.nodes as Array<{ id: string }>).some((n) => n.id === tl.ids.s)).toBe(true);
    expect((at13.body.anchors as Array<{ id: string }>).some((a) => a.id === tl.anchors.p)).toBe(true);

    const range = await req("GET", "/diff?fromTime=2020-01-01T00:00:00Z&toTime=2099-01-01T00:00:00Z");
    expect(range.body).toMatchObject({ available: true, fromSeq: 0, toSeq: tl.r14, rule: "half-open", empty: false });
    const quiet = await req("GET", "/diff?fromTime=2098-01-01T00:00:00Z&toTime=2099-01-01T00:00:00Z");
    expect(quiet.body).toMatchObject({ empty: true, entries: [] });
    expect((await req("GET", "/revisions/at?time=yesterday")).status).toBe(422);
  });

  it("AC9: pages and filters a 1,200-node comparison over HTTP without losing changes", { timeout: 60_000 }, async () => {
    const { repo, req } = makeApiHarness();
    const { base, head, expectedIds } = await buildLargeGraph(repo);

    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const page = await req("GET", `/diff?from=${base}&to=${head}&limit=25${query}`);
      expect(page.body.totalSummary).toMatchObject(LARGE_SUMMARY);
      paged.push(...(page.body.entries as Array<{ changeId: string }>).map((e) => e.changeId));
      cursor = (page.body.page as { nextCursor: string | null }).nextCursor;
    } while (cursor);
    expect([...paged].sort()).toEqual(expectedIds);

    const filtered = await req("GET", `/diff?from=${base}&to=${head}&domain=AI&kinds=changed&entityTypes=node`);
    const subset = (filtered.body.entries as Array<{ changeId: string }>).map((e) => e.changeId);
    expect(subset.length).toBeGreaterThan(0);
    expect(expectedIds).toEqual(expect.arrayContaining(subset));
  });

  it("AC5: legacy accept and keyed creation replay a lost response over HTTP", async () => {
    const { repo, req, env } = makeApiHarness();
    const seed = await seedGraphA(repo);
    const body = { ...buildInputBPatch(seed), idempotencyKey: "lost-create" };
    const created = await req("POST", "/patches", body);
    const id = (created.body.proposal as { id: string }).id;

    const first = await req("POST", `/proposals/${id}/accept`, { nodeIds: ["node-e2-stable"] });
    expect(first.status).toBe(200);
    const head = (await req("GET", "/revisions/head")).body.seq;
    const again = await req("POST", `/proposals/${id}/accept`, { nodeIds: ["node-e2-stable"] });
    expect(again).toEqual({ status: 200, body: { ...first.body, replayed: true } });
    expect((await req("GET", "/revisions/head")).body.seq).toBe(head);
    const wider = await req("POST", `/proposals/${id}/accept`, { nodeIds: ["node-e2-stable", "unknown"] });
    expect(wider).toMatchObject({ status: 409, body: { code: "ALREADY_DECIDED" } });

    const retry = await app.request(
      "http://localhost/api/patches",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      env,
    );
    expect(retry.status).toBe(201);
    expect(retry.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await retry.json()).toEqual(created.body);
  });

  it("Direct editing: every hand edit with AI disabled is one attributed revision, and no-ops and layout are none", async () => {
    const { req, shim } = makeApiHarness();
    expect((await req("GET", "/capabilities")).body).toEqual({ aiExtraction: false, aiPatch: false, aiAnswer: false, aiConversation: false, demo: false, captureApi: false, workspaceId: "default" });
    const head = async () => (await req("GET", "/revisions/head")).body.seq as number;

    /** Runs one edit and returns the entries of the single revision it created. */
    const commits = async (method: string, path: string, body?: unknown) => {
      const before = await head();
      const res = await req(method, path, body);
      expect(res.status, `${method} ${path}`).toBeLessThan(300);
      expect(await head(), `${method} ${path}`).toBe(before + 1);
      const detail = (await req("GET", `/revisions/${before + 1}`)).body as {
        revision: { kind: string; actorType: string };
        diff: { entries: Array<{ entityKey: string; kind: string; attribution: { authorship: string } | null }> };
      };
      expect(detail.revision).toMatchObject({ kind: "manual", actorType: "human" });
      for (const e of detail.diff.entries) if (e.attribution) expect(e.attribution.authorship).toBe("human");
      return { body: res.body, changes: Object.fromEntries(detail.diff.entries.map((e) => [e.entityKey, e.kind])) };
    };
    const silent = async (method: string, path: string, body?: unknown) => {
      const before = await head();
      expect((await req(method, path, body)).status, `${method} ${path}`).toBeLessThan(300);
      expect(await head(), `${method} ${path}`).toBe(before);
    };

    const h = await commits("POST", "/nodes", { type: "hypothesis", title: "H" });
    const hId = (h.body.node as { id: string }).id;
    expect(h.changes).toEqual({ [`node:${hId}`]: "added" });
    const e = await commits("POST", "/nodes", { type: "evidence", title: "E" });
    const eId = (e.body.node as { id: string }).id;
    const dup = await commits("POST", "/nodes", { type: "evidence", title: "E again" });
    const dupId = (dup.body.node as { id: string }).id;

    const link = await commits("POST", "/edges", { sourceId: eId, targetId: hId, type: "supports" });
    const edgeId = link.body.id as string;
    expect(link.changes).toEqual({ [`edge:${edgeId}`]: "added" });
    await silent("POST", "/edges", { sourceId: eId, targetId: hId, type: "supports" });
    expect((await commits("PATCH", `/edges/${edgeId}`, { type: "contradicts" })).changes).toEqual({ [`edge:${edgeId}`]: "changed" });
    await silent("PATCH", `/edges/${edgeId}`, { type: "contradicts" });

    expect((await commits("PATCH", `/nodes/${hId}`, { title: "H revised", body: "why" })).changes).toEqual({ [`node:${hId}`]: "changed" });
    await silent("PATCH", `/nodes/${hId}`, { title: "H revised" });
    await silent("PATCH", `/nodes/${hId}`, { x: 10, y: 20, pinned: true });
    expect((await commits("PATCH", `/nodes/${hId}`, { status: "parked", stopNote: "later" })).changes).toEqual({ [`node:${hId}`]: "changed" });

    const frontier = { potential: "high", nextAction: "look" };
    expect((await commits("PUT", `/nodes/${hId}/frontier`, frontier)).changes).toEqual({ [`frontier:${hId}`]: "added" });
    await silent("PUT", `/nodes/${hId}/frontier`, frontier);
    expect((await commits("DELETE", `/nodes/${hId}/frontier`)).changes).toEqual({ [`frontier:${hId}`]: "removed" });

    const merged = await commits("POST", `/nodes/${dupId}/merge`, { intoId: eId });
    expect(merged.changes).toMatchObject({ [`node:${dupId}`]: "merged" });
    expect((await commits("DELETE", `/edges/${edgeId}`)).changes).toEqual({ [`edge:${edgeId}`]: "removed" });
    expect((await commits("DELETE", `/nodes/${eId}`)).changes).toMatchObject({ [`node:${eId}`]: "removed" });

    // A failed write leaves neither graph nor history behind.
    const graph = (await req("GET", "/graph")).body;
    const seq = await head();
    shim.failAtStatementIndex = 3;
    expect((await req("PATCH", `/nodes/${hId}`, { title: "never" })).status).toBe(500);
    shim.failAtStatementIndex = null;
    expect((await req("PATCH", `/nodes/${hId}`, { title: "" })).status).toBeGreaterThanOrEqual(400);
    expect(await head()).toBe(seq);
    expect((await req("GET", "/graph")).body).toEqual(graph);

    // A draft written before a hand edit of the same node cannot silently overwrite it.
    const draft = await req("POST", "/patches", {
      operations: [{ opId: "stale", kind: "update_node", nodeId: hId, set: { title: "from draft" } }],
      idempotencyKey: "direct-draft",
    });
    await commits("PATCH", `/nodes/${hId}`, { title: "from hand" });
    const refused = await req("POST", `/proposals/${(draft.body.proposal as { id: string }).id}/decisions`, { accept: "all", idempotencyKey: "direct-accept" });
    expect(refused).toMatchObject({ status: 409, body: { code: "STALE_CONFLICT" } });
  });

  it("Direct editing: editing an AI draft by hand does not approve it", async () => {
    const { req } = makeApiHarness();
    const draft = await req("POST", "/patches", {
      operations: [{ opId: "ai", kind: "add_node", node: { id: "ai-node", type: "hypothesis", title: "AI idea", generationType: "ai_generated" } }],
      idempotencyKey: "ai-draft",
    });
    const id = (draft.body.proposal as { id: string }).id;
    const head = (await req("GET", "/revisions/head")).body.seq;
    expect((await req("PATCH", "/nodes/ai-node", { title: "Reworded by me" })).status).toBe(200);
    expect((await req("GET", "/graph")).body.nodes).toEqual([]);
    expect((await req("GET", "/revisions/head")).body.seq).toBe(head);

    await req("POST", `/proposals/${id}/decisions`, { accept: "all", idempotencyKey: "ai-accept" });
    const [node] = (await req("GET", "/graph")).body.nodes as Array<Record<string, unknown>>;
    expect(node).toMatchObject({ title: "Reworded by me", authorship: "mixed", approvedByHuman: true, provenance: { generationType: "ai_generated" } });
  });
});
