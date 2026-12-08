import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { app } from "../worker/index";
import { D1Shim } from "./d1Shim";
import { buildInputBPatch, seedGraphA } from "./fixtures/graphA";
import { LARGE_SUMMARY, buildLargeGraph } from "./fixtures/largeGraph";
import { buildTimeline } from "./fixtures/timeline";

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
});
