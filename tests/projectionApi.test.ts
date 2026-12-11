import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptAll, createPatch, seedLarge, seedSmall, seedSmallBase, smallB1 } from "../scripts/seed-diff-fixture.mjs";
import { accessSeam } from "../worker/access";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { PROJECTION_CAPS, type ProjectionResponse } from "../src/projection/contract";
import { apiHarness } from "./fixtures/apiHarness";

afterEach(() => vi.restoreAllMocks());

type Harness = ReturnType<typeof apiHarness>;

/** Reads the shared projection like either renderer would. */
function reader(h: Harness, workspace = "default") {
  const path = (query: Record<string, string | number | undefined>) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    return `/workspaces/${workspace}/projection?${params}`;
  };
  const read = async (query: Record<string, string | number | undefined>) => {
    const res = await h.api("GET", path(query));
    return res as { status: number; body: any };
  };
  const ok = async (query: Record<string, string | number | undefined>): Promise<ProjectionResponse> => {
    const res = await read(query);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  /** Follows `page.nextCursor` until the read is complete. */
  const walk = async (query: Record<string, string | number | undefined>) => {
    const pages: ProjectionResponse[] = [];
    let cursor: string | undefined;
    do {
      const page = await ok({ ...query, cursor });
      pages.push(page);
      cursor = page.page.nextCursor ?? undefined;
    } while (cursor && pages.length < 200);
    return pages;
  };
  return { read, ok, walk };
}

const graphIds = async (h: Harness, seq: number) => {
  const graph = await h.get<{ nodes: Array<{ id: string; domain: string }>; edges: Array<{ id: string }> }>(`/graph?revision=${seq}`);
  return { nodes: graph.nodes, edges: graph.edges };
};

describe("AC10: shared projection contract", () => {
  it("AC10: overview, neighborhood, detail and changes agree on IDs, evidence and diff totals at an explicit baseline", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "p");
    const { ok, walk } = reader(h);
    // Commit the link-only input so the baseline comparison has an accepted change.
    await acceptAll(h.api, seed.proposals.b2, "p-b2");
    const head = (await h.get("/revisions/head")).seq;
    expect(head).toBeGreaterThan(seed.baseSeq);
    const compare = `rev:${seed.baseSeq}..${head}`;

    const overview = await ok({ scope: "overview", compare, mode: "after" });
    expect(overview.identity).toMatchObject({ workspaceId: "default", revisionSeq: head, headSeq: head });
    expect(overview.identity.comparison).toMatchObject({ kind: "revisions", beforeSeq: seed.baseSeq, contextSeq: head });

    const accepted = await graphIds(h, head);
    const ids = new Set<string>();
    for (const group of overview.groups!) {
      for (const page of await walk({ scope: "overview", compare, mode: "after", group: group.key })) {
        for (const entity of page.entities) ids.add(entity.id);
      }
    }
    expect([...ids].sort()).toEqual(accepted.nodes.map((n) => n.id).sort());
    expect(overview.groups!.reduce((sum, g) => sum + g.entityCount, 0)).toBe(accepted.nodes.length);
    expect(overview.totals.entities).toBe(accepted.nodes.length);

    // The #6 totals are authoritative and match GET /api/diff for the same bounds.
    const diff = await h.get(`/diff?from=${seed.baseSeq}&to=${head}`);
    const changes = await ok({ scope: "changes", compare });
    expect(changes.totals.changes.unfiltered).toEqual(diff.totalSummary);
    expect(changes.changes!.map((c) => c.changeId).sort()).toEqual(diff.entries.map((e: { changeId: string }) => e.changeId).sort());
    expect(changes.totals.changes.count).toBe(diff.entries.length);

    // Same canonical entities from the neighborhood and detail scopes.
    const focus = seed.ids.h;
    const near = await ok({ scope: "neighborhood", focus, compare, mode: "after", depth: 2 });
    expect(near.entities[0]).toMatchObject({ id: focus, hop: 0 });
    for (const entity of near.entities) expect(ids.has(entity.id)).toBe(true);
    for (const edge of near.edges) expect(accepted.edges.some((e) => e.id === edge.id)).toBe(true);
    const detail = await ok({ scope: "detail", focus, compare, mode: "after" });
    expect(detail.detail!.entity.id).toBe(focus);
    expect(detail.detail!.body.text).toBe(accepted.nodes.find((n) => n.id === focus) ? (await h.get<{ nodes: Array<{ id: string; body: string }> }>(`/graph?revision=${head}`)).nodes.find((n) => n.id === focus)!.body : "");
    const incident = accepted.edges.filter((e: any) => e.sourceId === focus || e.targetId === focus);
    expect(detail.edges.map((e) => e.id).sort()).toEqual(incident.map((e) => e.id).sort());
    expect(detail.detail!.impact.edges).toBe(incident.length);
  });

  it("AC10: evidence carries source, lines and quote, and pending evidence is a draft", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "e");
    const { ok } = reader(h);
    const compare = `input:${seed.proposals.b1}`;
    const detail = await ok({ scope: "detail", focus: seed.ids.e1, compare, mode: "after" });
    const draft = detail.evidence!.find((item) => item.state === "draft");
    expect(draft).toMatchObject({ quote: expect.stringContaining("CoWoS booked"), lineStart: 2, lineEnd: 2, claimOrigin: "external" });
    expect(draft!.sourceName).toBeTruthy();
    // The new evidence node is a draft entity with its anchored quote.
    const added = await ok({ scope: "detail", focus: `${seed.run}-e2`, compare, mode: "after" });
    expect(added.detail!.entity.state).toBe("draft");
    expect(added.evidence!.some((item) => item.quote?.includes("良率"))).toBe(true);
  });

  it("AC10: walking a >1,000 node workspace is complete, deterministic and capped", async () => {
    const h = apiHarness();
    await seedLarge(h.api, "big");
    const { ok, walk } = reader(h);
    const head = (await h.get("/revisions/head")).seq;
    const accepted = await graphIds(h, head);
    expect(accepted.nodes.length).toBeGreaterThan(1000);

    const overview = await ok({ scope: "overview" });
    expect(overview.groups!.length).toBeLessThanOrEqual(PROJECTION_CAPS.groups);
    expect(overview.groups!.reduce((sum, g) => sum + g.entityCount, 0)).toBe(accepted.nodes.length);

    const seenEntities = new Set<string>();
    const seenEdges = new Set<string>();
    for (const group of overview.groups!) {
      const pages = await walk({ scope: "overview", group: group.key });
      for (const page of pages) {
        expect(page.entities.length).toBeLessThanOrEqual(PROJECTION_CAPS.entities);
        expect(page.edges.length).toBeLessThanOrEqual(PROJECTION_CAPS.edges);
        for (const entity of page.entities) {
          expect(seenEntities.has(entity.id), `duplicate ${entity.id}`).toBe(false);
          seenEntities.add(entity.id);
        }
        for (const edge of page.edges) seenEdges.add(edge.id);
      }
      expect(pages.flatMap((p) => p.entities)).toHaveLength(group.entityCount);
      expect(await walk({ scope: "overview", group: group.key })).toEqual(pages);
    }
    expect(seenEntities.size).toBe(accepted.nodes.length);
    // Every edge appears on at least one page of a walk over all groups.
    expect(seenEdges.size).toBe(accepted.edges.length);

    // The pages stay pinned to the first page's revision even when the head moves.
    const first = await ok({ scope: "overview", group: overview.groups![0]!.key, limit: 10 });
    await h.api("POST", "/nodes", { type: "question", title: "after the first page", domain: "elsewhere" });
    const second = await ok({ scope: "overview", group: overview.groups![0]!.key, limit: 10, cursor: first.page.nextCursor! });
    expect(second.identity.revisionSeq).toBe(first.identity.revisionSeq);
    expect(second.identity.headSeq).toBeGreaterThan(first.identity.headSeq);

    // A hub's neighborhood is bounded to two hops and its edge cap.
    const hub = accepted.nodes.find((n) => n.id.includes("-0-0-0"))!.id;
    const near = await walk({ scope: "neighborhood", focus: hub, depth: 2, compare: undefined, revision: first.identity.revisionSeq });
    expect(Math.max(...near.flatMap((p) => p.entities.map((e) => e.hop ?? 0)))).toBeLessThanOrEqual(2);
    for (const page of near) {
      expect(page.entities.length).toBeLessThanOrEqual(PROJECTION_CAPS.entities);
      expect(page.edges.length).toBeLessThanOrEqual(PROJECTION_CAPS.edges);
    }
  }, 120_000);

  it("AC10: change pages carry totals from the full matching set and respect filters and caps", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "c");
    const { ok, walk } = reader(h);
    const compare = `input:${seed.proposals.b1}`;
    const all = await walk({ scope: "changes", compare, limit: 3 });
    const ids = all.flatMap((p) => p.changes!.map((c) => c.changeId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(all[0]!.totals.changes.count);
    for (const page of all) expect(page.changes!.length).toBeLessThanOrEqual(3);
    const diff = await h.get(`/proposals/${seed.proposals.b1}/diff`);
    expect(all[0]!.totals.changes.unfiltered).toEqual(diff.pending.totalSummary);

    const removed = await ok({ scope: "changes", compare, changeKinds: "removed" });
    expect(removed.changes!.every((c) => c.kind === "removed")).toBe(true);
    expect(removed.totals.changes.filteredCount).toBe(removed.changes!.length);
    expect(removed.totals.changes.count).toBe(ids.length);
    const edgesOnly = await ok({ scope: "changes", compare, changeEntityTypes: "edge" });
    expect(edgesOnly.changes!.every((c) => c.entityType === "edge")).toBe(true);
    const focused = await ok({ scope: "changes", compare, focus: seed.ids.h });
    expect(focused.changes!.length).toBeGreaterThan(0);
    expect(focused.changes!.every((c) => c.entityId === seed.ids.h || c.locations.includes(seed.ids.h))).toBe(true);
  });

  it("AC10: a historical entity stays inspectable and a missing focus keeps the comparison", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "h");
    const { ok } = reader(h);
    await acceptAll(h.api, seed.proposals.b1, "h-b1");
    const head = (await h.get("/revisions/head")).seq;
    const compare = `rev:${seed.baseSeq}..${head}`;
    const removed = seed.ids.y;

    const diff = await ok({ scope: "detail", focus: removed, compare, mode: "diff" });
    expect(diff.target).toEqual({ id: removed, available: true });
    expect(diff.detail!.entity.state).toBe("historical");
    const before = await ok({ scope: "detail", focus: removed, compare, mode: "before" });
    expect(before.detail!.entity.state).toBe("accepted");

    const after = await ok({ scope: "neighborhood", focus: removed, compare, mode: "after" });
    expect(after.target).toEqual({ id: removed, available: false, reason: "not_in_view" });
    expect(after.entities).toEqual([]);
    expect(after.identity.comparison).toMatchObject({ kind: "revisions", beforeSeq: seed.baseSeq, contextSeq: head });

    const missing = await ok({ scope: "detail", focus: "no-such-node", compare, mode: "diff" });
    expect(missing.target).toMatchObject({ available: false });
    expect(missing.identity.comparison).not.toBeNull();
  });

  it("AC10: unknown and reversed revisions, mismatched revisions, bad tokens and unknown inputs are refused", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "r");
    const { read, ok } = reader(h);
    const head = (await h.get("/revisions/head")).seq;
    expect(await read({ scope: "overview", revision: head + 5 })).toMatchObject({ status: 422, body: { code: "UNKNOWN_REVISION" } });
    expect(await read({ scope: "overview", compare: `rev:0..${head + 3}` })).toMatchObject({ status: 422, body: { code: "UNKNOWN_REVISION" } });
    expect(await read({ scope: "overview", compare: `rev:${head}..0` })).toMatchObject({ status: 422, body: { code: "REVERSED_RANGE" } });
    expect(await read({ scope: "overview", compare: `rev:0..${head}`, revision: Math.max(head - 1, 0) })).toMatchObject({ status: 422, body: { code: "REVISION_MISMATCH" } });
    expect(await read({ scope: "overview", cursor: "not-a-token" })).toMatchObject({ status: 422, body: { code: "INVALID_CURSOR" } });
    expect(await read({ scope: "neighborhood" })).toMatchObject({ status: 400 });
    expect(await read({ scope: "overview", compare: "input:nope" })).toMatchObject({ status: 404 });
    expect(await read({ scope: "overview", compare: "garbage" })).toMatchObject({ status: 400 });

    const first = await ok({ scope: "changes", compare: `input:${seed.proposals.b1}`, limit: 2 });
    expect(first.page.nextCursor).toBeTruthy();
    // The cursor is bound to scope, filters and the comparison.
    for (const other of [
      { scope: "changes", compare: `input:${seed.proposals.b1}`, limit: 2, changeKinds: "added" },
      { scope: "changes", compare: `input:${seed.proposals.b2}`, limit: 2 },
      { scope: "overview", compare: `input:${seed.proposals.b1}`, limit: 2 },
    ]) {
      expect(await read({ ...other, cursor: first.page.nextCursor! })).toMatchObject({ status: 422, body: { code: "CURSOR_MISMATCH" } });
    }
  });

  it("AC10: a stale pending page is a 409 once the review or the head moved", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "s");
    const { read, ok } = reader(h);
    const query = { scope: "changes", compare: `input:${seed.proposals.b1}`, limit: 2 };
    const first = await ok(query);
    expect(first.identity.comparison).toMatchObject({ proposalId: seed.proposals.b1, afterKind: "draft", reviewSeq: 0 });
    const next = first.page.nextCursor!;
    expect((await read({ ...query, cursor: next })).status).toBe(200);

    // Review moves: an edit adds a review-log entry.
    const edit = await h.api("PATCH", `/proposals/${seed.proposals.b1}/operations/s-b1-e2`, { node: { title: "rewritten" }, idempotencyKey: "s-edit", expectedReviewSeq: 0 });
    expect(edit.status).toBe(200);
    expect(await read({ ...query, cursor: next })).toMatchObject({ status: 409, body: { code: "STALE_PROJECTION" } });

    // The head moves under a fresh first page.
    const again = await ok(query);
    await h.api("POST", "/nodes", { type: "question", title: "manual edit moves head", domain: "x" });
    expect(await read({ ...query, cursor: again.page.nextCursor! })).toMatchObject({ status: 409, body: { code: "STALE_PROJECTION" } });
  });

  it("AC10: a committed-layer page of an open input is a 409 once another partial acceptance moved its result", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "cm");
    const { read, ok } = reader(h);
    const b1 = seed.proposals.b1;
    const first = await h.api("POST", `/proposals/${b1}/decisions`, { accept: [`cm-b1-e2h`], includeDependencies: true, idempotencyKey: "cm-1", expectedReviewSeq: 0 });
    expect(first.status).toBe(200);
    const query = { scope: "changes", compare: `input:${b1}`, part: "committed", limit: 1 };
    const page = await ok(query);
    expect(page.page.nextCursor, "the first acceptance has more than one change").toBeTruthy();
    expect((await read({ ...query, cursor: page.page.nextCursor! })).status).toBe(200);
    const review = await reader(h).ok({ scope: "changes", compare: `input:${b1}`, part: "pending", limit: 1 });
    const second = await h.api("POST", `/proposals/${b1}/decisions`, { accept: [`cm-b1-qe1`], idempotencyKey: "cm-2", expectedReviewSeq: review.identity.comparison!.reviewSeq });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(await read({ ...query, cursor: page.page.nextCursor! })).toMatchObject({ status: 409, body: { code: "STALE_PROJECTION" } });
    // A fresh first page reads the new result.
    expect((await ok(query)).page.nextCursor).toBeTruthy();
  });

  it("AC10: another workspace can neither read this workspace nor see its IDs", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "w");
    const mine = reader(h);
    const own = await mine.ok({ scope: "detail", focus: seed.ids.h });
    expect(own.target!.available).toBe(true);

    vi.spyOn(accessSeam, "resolve").mockReturnValue({ workspaceId: "other", actor: "someone-else" });
    // The URL names a workspace the caller may not read.
    expect((await mine.read({ scope: "overview" })).status).toBe(404);
    const theirs = reader(h, "other");
    const foreign = await theirs.ok({ scope: "detail", focus: seed.ids.h });
    expect(foreign.target).toMatchObject({ id: seed.ids.h, available: false });
    expect(foreign.evidence ?? []).toEqual([]);
    expect(foreign.entities).toEqual([]);
    // Another workspace's proposal and pending evidence do not resolve either.
    expect((await theirs.read({ scope: "changes", compare: `input:${seed.proposals.b1}` })).status).toBe(404);
    expect((await theirs.read({ scope: "detail", focus: seed.ids.e1, compare: `input:${seed.proposals.b1}` })).status).toBe(404);
  });

  it("AC10: a read never writes revision, review or cursor state", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "n");
    const { ok } = reader(h);
    await h.get("/revisions/head");
    const before = h.rowCounts();
    const cursor = await h.get("/cursors/last_seen");
    const compare = `input:${seed.proposals.b1}`;
    for (const query of [
      { scope: "overview" },
      { scope: "overview", compare, group: "d:Semiconductors" },
      { scope: "neighborhood", focus: seed.ids.h, compare },
      { scope: "detail", focus: seed.ids.h, compare },
      { scope: "changes", compare },
      { scope: "changes", compare: "last_seen" },
    ]) await ok(query);
    expect(h.rowCounts()).toEqual(before);
    expect(await h.get("/cursors/last_seen")).toEqual(cursor);
  });

  it("AC10: an entity with more incident edges than the page cap spans pages: no page exceeds the cap and none are lost", async () => {
    const h = apiHarness();
    const hub = (await h.api("POST", "/nodes", { type: "question", title: "Hub", domain: "Star" })).body.node.id as string;
    const leaves: string[] = [];
    const total = PROJECTION_CAPS.edges + 5;
    for (let i = 0; i < total; i++) {
      const res = await h.api("POST", "/nodes", { type: "evidence", title: `Leaf ${String(i).padStart(3, "0")}`, domain: "Star", parent: { nodeId: hub, edgeType: "led_to" } });
      expect(res.status).toBe(201);
      leaves.push(res.body.node.id);
    }
    const { walk } = reader(h);
    for (const query of [
      { scope: "neighborhood" as const, focus: hub, depth: 1 },
      { scope: "overview" as const, group: "d:Star" },
    ]) {
      const pages = await walk(query);
      expect(pages.length).toBeGreaterThan(1);
      for (const page of pages) {
        expect(page.edges.length, "edge cap per page").toBeLessThanOrEqual(PROJECTION_CAPS.edges);
        expect(page.entities.length).toBeLessThanOrEqual(PROJECTION_CAPS.entities);
      }
      const edgeIds = pages.flatMap((p) => p.edges.map((e) => e.id));
      expect(new Set(edgeIds).size).toBe(total);
      expect(edgeIds.length, "an edge is delivered exactly once over a walk").toBe(total);
      const entityIds = pages.flatMap((p) => p.entities.map((e) => e.id));
      expect(entityIds.sort()).toEqual([hub, ...leaves].sort());
      expect(new Set(entityIds).size, "each entity is delivered exactly once").toBe(total + 1);
      // Deterministic: the same walk returns the same pages.
      expect((await walk(query)).map((p) => [p.entities.map((e) => e.id), p.edges.map((e) => e.id)])).toEqual(pages.map((p) => [p.entities.map((e) => e.id), p.edges.map((e) => e.id)]));
    }
  }, 120_000);

  it("AC10: an edge between two entities of one group is delivered once, whatever the page size", async () => {
    const h = apiHarness();
    const a = (await h.api("POST", "/nodes", { type: "question", title: "A", domain: "Pair" })).body.node.id as string;
    const b = (await h.api("POST", "/nodes", { type: "evidence", title: "B", domain: "Pair", parent: { nodeId: a, edgeType: "led_to" } })).body.node.id as string;
    const c = (await h.api("POST", "/nodes", { type: "evidence", title: "C", domain: "Pair", parent: { nodeId: b, edgeType: "led_to" } })).body.node.id as string;
    expect([a, b, c].length).toBe(3);
    const { walk } = reader(h);
    for (const query of [
      { scope: "overview" as const, group: "d:Pair", limit: 1 },
      { scope: "neighborhood" as const, focus: a, depth: 2, limit: 1 },
    ]) {
      const pages = await walk(query);
      expect(pages.length).toBe(3);
      const edgeIds = pages.flatMap((p) => p.edges.map((e) => e.id));
      expect(edgeIds.length).toBe(2);
      expect(new Set(edgeIds).size).toBe(2);
    }
  });

  it("AC10: a last_seen continuation with revision=head keeps following its pin after head moved", async () => {
    const h = apiHarness();
    await seedSmallBase(h.api, "ls");
    await h.api("POST", "/nodes", { type: "question", title: "N1", domain: "Manual" });
    await h.api("POST", "/nodes", { type: "question", title: "N2", domain: "Manual" });
    const { read, ok } = reader(h);
    const query = { scope: "changes", compare: "last_seen", revision: "head", limit: 1 };
    const first = await ok(query);
    expect(first.page.nextCursor).toBeTruthy();
    await h.api("POST", "/nodes", { type: "question", title: "N3 after the first page", domain: "Manual" });
    const second = await read({ ...query, cursor: first.page.nextCursor! });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.identity.revisionSeq).toBe(first.identity.revisionSeq);
    // An explicit number that contradicts the pin is still refused.
    expect(await read({ ...query, revision: first.identity.revisionSeq + 1, cursor: first.page.nextCursor! })).toMatchObject({ status: 422, body: { code: "CURSOR_MISMATCH" } });
  });

  it("AC10: the first read of a workspace without history writes nothing, and a legacy draft is not backfilled by reading", async () => {
    const h = apiHarness();
    const { ok } = reader(h);
    const before = h.rowCounts();
    const overview = await ok({ scope: "overview" });
    expect(overview.identity).toMatchObject({ revisionSeq: 0, headSeq: 0 });
    expect(overview.groups).toEqual([]);
    const compared = await ok({ scope: "changes", compare: "last_seen" });
    expect(compared.unavailable).toEqual({ reason: "history_not_initialized" });
    await ok({ scope: "overview", revision: 0 });
    expect(h.rowCounts()).toEqual(before);

    // An open draft that predates operations: reading its comparison must not synthesize them.
    const seed = await seedSmallBase(h.api, "lg");
    const proposal = await createPatch(h.api, smallB1(seed));
    const id = proposal.proposal.id as string;
    h.shim.sqlite.prepare(`DELETE FROM proposal_operations WHERE proposal_id = ?`).run(id);
    h.shim.sqlite.prepare(`UPDATE proposals SET base_revision_seq = NULL WHERE id = ?`).run(id);
    const mid = h.rowCounts();
    const legacy = await ok({ scope: "changes", compare: `input:${id}` });
    expect(legacy.unavailable).toEqual({ reason: "proposal_not_backfilled" });
    expect(h.rowCounts()).toEqual(mid);
  });

  it("AC10: a cursor cannot be replayed against a different explicit revision or range, but head and last_seen follow its pin", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "cp");
    const { ok, read } = reader(h);
    await acceptAll(h.api, seed.proposals.b2, "cp-b2");
    const head = (await h.get("/revisions/head")).seq;
    const first = await ok({ scope: "overview", group: "d:Semiconductors", revision: head, limit: 1 });
    expect(first.page.nextCursor).toBeTruthy();
    expect(await read({ scope: "overview", group: "d:Semiconductors", revision: head - 1, limit: 1, cursor: first.page.nextCursor! })).toMatchObject({ status: 422, body: { code: "CURSOR_MISMATCH" } });
    const sameRevision = await read({ scope: "overview", group: "d:Semiconductors", revision: head, limit: 1, cursor: first.page.nextCursor! });
    expect(sameRevision.status).toBe(200);
    expect(sameRevision.body.identity.revisionSeq).toBe(head);
    // The workspace moves on while paging; `head` keeps reading the pinned revision.
    await h.api("POST", "/nodes", { type: "question", title: "Later", domain: "Semiconductors" });
    const pinned = await read({ scope: "overview", group: "d:Semiconductors", revision: "head", limit: 1, cursor: first.page.nextCursor! });
    expect(pinned.status).toBe(200);
    expect(pinned.body.identity).toMatchObject({ revisionSeq: head });
    expect(pinned.body.identity.headSeq).toBeGreaterThan(head);

    const compare = "last_seen";
    const pages = await ok({ scope: "changes", compare, limit: 1, from: seed.baseSeq, to: head });
    if (pages.page.nextCursor) {
      expect(await read({ scope: "changes", compare, limit: 1, from: seed.baseSeq + 1, to: head, cursor: pages.page.nextCursor })).toMatchObject({ status: 422, body: { code: "CURSOR_MISMATCH" } });
      expect(await read({ scope: "changes", compare, limit: 1, cursor: pages.page.nextCursor })).toMatchObject({ status: 200 });
    }
  });

  it("AC10: an unavailable comparison is reported explicitly, never as an empty success", async () => {
    const h = apiHarness();
    const seed = await seedSmallBase(h.api, "u");
    const proposal = await createPatch(h.api, smallB1(seed));
    vi.spyOn(SqlGraphRepository.prototype, "getComparisonView").mockResolvedValue({ available: false, reason: "pre_revision_input" });
    const res = await reader(h).ok({ scope: "changes", compare: `input:${proposal.proposal.id}` });
    expect(res.unavailable).toEqual({ reason: "pre_revision_input" });
    expect(res.changes ?? []).toEqual([]);
  });
});

/** The same commands serve every renderer: the review version comes from the projection. */
describe("AC11: review commands from a renderer", () => {
  const reviewOf = async (r: ReturnType<typeof reader>, proposalId: string) => {
    const res = await r.ok({ scope: "changes", compare: `input:${proposalId}` });
    return res.review!;
  };

  it("AC11: the review panel data lists pending operation IDs and dependencies at one review version", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "a");
    const r = reader(h);
    const review = await reviewOf(r, seed.proposals.b1);
    expect(review).toMatchObject({ proposalId: seed.proposals.b1, status: "open", reviewSeq: 0 });
    const proposal = await h.get(`/proposals/${seed.proposals.b1}`);
    expect(review.ops.map((op) => op.id)).toEqual(proposal.operations.filter((op: any) => op.status === "pending").map((op: any) => op.id));
    expect(review.ops.find((op) => op.id === "a-b1-e2h")!.dependsOn).toEqual(["a-b1-e2"]);
    // Every selection is decided against this one version.
    const decided = await h.api("POST", `/proposals/${seed.proposals.b1}/decisions`, { accept: ["a-b1-e2h"], includeDependencies: true, idempotencyKey: "a-1", expectedReviewSeq: review.reviewSeq });
    expect(decided.status).toBe(200);
    const after = await reviewOf(r, seed.proposals.b1);
    expect(after.reviewSeq).toBeGreaterThan(review.reviewSeq);
    expect(after.ops.map((op) => op.id)).not.toContain("a-b1-e2");
    const head = (await h.get("/revisions/head")).seq;
    expect((await r.ok({ scope: "overview" })).identity.revisionSeq).toBe(head);
  });

  it("AC11: both renderers see the same IDs, revision and outcomes after the same decision", async () => {
    const outcomes: unknown[] = [];
    for (const renderer of ["hybrid-map", "compact-list"]) {
      const h = apiHarness();
      const seed = await seedSmall(h.api, "m");
      const r = reader(h);
      const review = await reviewOf(r, seed.proposals.b1);
      const res = await h.api("POST", `/proposals/${seed.proposals.b1}/decisions`, { accept: ["m-b1-e2", "m-b1-h"], reject: ["m-b1-r-status"], idempotencyKey: `m-${renderer}`, expectedReviewSeq: review.reviewSeq });
      expect(res.status).toBe(200);
      const head = (await h.get("/revisions/head")).seq;
      const view = await r.ok({ scope: "changes", compare: `input:${seed.proposals.b1}`, layer: "accepted" });
      const ops = (await h.get(`/proposals/${seed.proposals.b1}`)).operations.map((op: any) => [op.id, op.status]);
      const detail = await r.ok({ scope: "detail", focus: "m-e2", revision: head });
      outcomes.push({ head, ops, changes: view.changes!.map((c) => c.changeId.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")), quotes: detail.evidence!.map((e) => e.quote) });
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it("AC11: a stale or conflicting selection applies nothing, including a mixed multi-op approval", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "x");
    const r = reader(h);
    const review = await reviewOf(r, seed.proposals.b1);
    // A manual edit lands after the review was read: the update_node op now conflicts.
    expect((await h.api("PATCH", `/nodes/${seed.ids.h}`, { title: "edited elsewhere" })).status).toBe(200);
    const snapshot = async () => ({
      counts: h.rowCounts(),
      ops: (await h.get(`/proposals/${seed.proposals.b1}`)).operations.map((op: any) => [op.id, op.status]),
      head: (await h.get("/revisions/head")).seq,
      cursor: await h.get("/cursors/last_seen"),
    });
    const before = await snapshot();
    const mixed = await h.api("POST", `/proposals/${seed.proposals.b1}/decisions`, { accept: ["x-b1-qe1", "x-b1-h"], idempotencyKey: "x-mixed", expectedReviewSeq: review.reviewSeq });
    expect(mixed.status).toBe(409);
    expect(await snapshot()).toEqual(before);

    // A reviewer who read an older review version is refused too.
    expect((await h.api("PATCH", `/proposals/${seed.proposals.b1}/operations/x-b1-e2`, { node: { title: "other tab" }, idempotencyKey: "x-edit", expectedReviewSeq: review.reviewSeq })).status).toBe(200);
    const mid = await snapshot();
    const stale = await h.api("POST", `/proposals/${seed.proposals.b1}/decisions`, { accept: ["x-b1-qe1"], idempotencyKey: "x-stale", expectedReviewSeq: review.reviewSeq });
    expect(stale).toMatchObject({ status: 409, body: { code: "REVIEW_CHANGED" } });
    expect(await snapshot()).toEqual(mid);
    // After reloading, the non-conflicting selection commits.
    const fresh = await reviewOf(r, seed.proposals.b1);
    expect(fresh.reviewSeq).toBeGreaterThan(review.reviewSeq);
    expect((await h.api("POST", `/proposals/${seed.proposals.b1}/decisions`, { accept: ["x-b1-qe1"], idempotencyKey: "x-fresh", expectedReviewSeq: fresh.reviewSeq })).status).toBe(200);
  });

  it("AC11: a caller from another workspace cannot decide and writes nothing here", async () => {
    const h = apiHarness();
    const seed = await seedSmall(h.api, "z");
    const review = await reviewOf(reader(h), seed.proposals.b1);
    const before = h.rowCounts();
    const ops = (await h.get(`/proposals/${seed.proposals.b1}`)).operations.map((op: any) => [op.id, op.status]);
    vi.spyOn(accessSeam, "resolve").mockReturnValue({ workspaceId: "other", actor: "intruder" });
    const res = await h.api("POST", `/proposals/${seed.proposals.b1}/decisions`, { accept: "all", idempotencyKey: "z-intruder", expectedReviewSeq: review.reviewSeq });
    expect(res.status).toBe(404);
    vi.restoreAllMocks();
    expect((await h.get(`/proposals/${seed.proposals.b1}`)).operations.map((op: any) => [op.id, op.status])).toEqual(ops);
    expect(h.rowCounts().proposal_review_log).toBe(before.proposal_review_log);
    expect((await h.get("/cursors/last_seen")).revisionSeq).toBe(seed.baseSeq);
  });
});

describe("AC14: manual editing without AI", () => {
  it("AC14: every manual edit is one #6 manual revision, drafts stay pending and the list reflects it", async () => {
    const h = apiHarness();
    const seed = await seedSmallBase(h.api, "d");
    const proposal = await createPatch(h.api, smallB1(seed));
    const pendingOps = async () => (await h.get(`/proposals/${proposal.proposal.id}`)).operations.map((op: any) => [op.id, op.status]);
    const before = await pendingOps();
    const r = reader(h);
    const revisions = async () => (await h.get<Array<{ seq: number; kind: string }>>("/revisions?limit=200")).filter((x) => x.seq > seed.baseSeq);
    const oneManual = async (label: string, run: () => Promise<{ status: number; body: any }>, expected = 1) => {
      const n = (await revisions()).length;
      const res = await run();
      expect(res.status, `${label}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
      const now = await revisions();
      expect(now.length - n, label).toBe(expected);
      expect(now.slice(0, now.length - n).every((x) => x.kind === "manual"), label).toBe(true);
      return res;
    };

    const created = await oneManual("create on empty canvas", () => h.api("POST", "/nodes", { type: "question", title: "新问题 New question", domain: "Manual" }));
    const parent = created.body.node.id as string;
    const child = await oneManual("branch", () => h.api("POST", "/nodes", { type: "hypothesis", title: "分支假设 Branch", domain: "Manual", parent: { nodeId: parent, edgeType: "led_to" } }));
    const childId = child.body.node.id as string;
    expect(child.body.edge).toMatchObject({ sourceId: parent, targetId: childId, type: "led_to" });
    await oneManual("edit fields", () => h.api("PATCH", `/nodes/${childId}`, { title: "分支假设（改）", body: "details", status: "needs_more_evidence", domain: "Manual", confidence: 0.4 }));
    const other = await oneManual("create second", () => h.api("POST", "/nodes", { type: "evidence", title: "Second", domain: "Manual" }));
    const edge = await oneManual("connect", () => h.api("POST", "/edges", { sourceId: childId, targetId: other.body.node.id, type: "supports" }));
    await oneManual("retype", () => h.api("PATCH", `/edges/${edge.body.id}`, { type: "contradicts" }));
    await oneManual("mark frontier", () => h.api("PUT", `/nodes/${childId}/frontier`, { potential: "high", uncertainty: "low", nextAction: "check" }));
    await oneManual("edit next action", () => h.api("PUT", `/nodes/${childId}/frontier`, { nextAction: "check again" }));
    await oneManual("resolve frontier", () => h.api("DELETE", `/nodes/${childId}/frontier`));
    await oneManual("reopen frontier", () => h.api("PUT", `/nodes/${childId}/frontier`, { potential: "medium", uncertainty: "medium", nextAction: "again" }));
    await oneManual("remove relation", () => h.api("DELETE", `/edges/${edge.body.id}`));
    await oneManual("merge", () => h.api("POST", `/nodes/${other.body.node.id}/merge`, { intoId: childId }));
    await oneManual("delete", () => h.api("DELETE", `/nodes/${childId}`));

    // Pending AI drafts were never touched.
    expect(await pendingOps()).toEqual(before);

    // Invalid input is refused and writes nothing.
    const n = (await revisions()).length;
    for (const bad of [
      h.api("POST", "/nodes", { type: "question", title: "", domain: "Manual" }),
      h.api("POST", "/nodes", { type: "nonsense", title: "x" }),
      h.api("PATCH", `/nodes/${parent}`, { confidence: 7 }),
      h.api("POST", "/edges", { sourceId: parent, targetId: parent, type: "supports" }),
    ]) expect((await bad).status).toBeGreaterThanOrEqual(400);
    expect((await revisions()).length).toBe(n);

    // The shared read model shows the edited workspace and keeps the draft separate.
    const head = (await h.get("/revisions/head")).seq;
    const list = await r.ok({ scope: "overview", group: "d:Manual" });
    expect(list.identity.revisionSeq).toBe(head);
    expect(list.entities.map((e) => e.id)).toEqual([parent]);
    const drafts = await r.ok({ scope: "overview", group: "d:Semiconductors", compare: `input:${proposal.proposal.id}`, mode: "after" });
    expect(drafts.entities.find((e) => e.id === "d-e2")).toMatchObject({ state: "draft" });
    expect((await r.ok({ scope: "overview", group: "d:Semiconductors" })).entities.some((e) => e.id === "d-e2")).toBe(false);
    expect(await h.get("/cursors/last_seen")).toMatchObject({ revisionSeq: seed.baseSeq });
  });

  it("AC14: a stale form, confirmation or retype from an old read is a 409 and writes no revision", async () => {
    const h = apiHarness();
    await seedSmallBase(h.api, "sv");
    const a = (await h.api("POST", "/nodes", { type: "question", title: "A", domain: "Manual" })).body.node;
    const b = (await h.api("POST", "/nodes", { type: "evidence", title: "B", domain: "Manual" })).body.node;
    const edge = (await h.api("POST", "/edges", { sourceId: a.id, targetId: b.id, type: "supports" })).body;
    const count = async () => (await h.get<unknown[]>("/revisions?limit=200")).length;
    const detailVersion = async (id: string) => (await reader(h).ok({ scope: "detail", focus: id })).detail!.updatedAt;

    // Two tabs read the same version; the first save wins, the second is refused and changes nothing.
    const seen = await detailVersion(a.id);
    const first = await h.api("PATCH", `/nodes/${a.id}`, { title: "A (tab 1)", expectedUpdatedAt: seen });
    expect(first.status).toBe(200);
    const n = await count();
    const second = await h.api("PATCH", `/nodes/${a.id}`, { title: "A (tab 2)", expectedUpdatedAt: seen });
    expect(second).toMatchObject({ status: 409, body: { code: "STALE_ENTITY" } });
    expect(await count()).toBe(n);
    expect((await h.get<any>("/graph")).nodes.find((x: any) => x.id === a.id).title).toBe("A (tab 1)");

    // A delete or merge confirmed against the old version is refused as well.
    expect(await h.api("DELETE", `/nodes/${a.id}?expectedUpdatedAt=${encodeURIComponent(seen)}`)).toMatchObject({ status: 409, body: { code: "STALE_ENTITY" } });
    expect(await h.api("POST", `/nodes/${a.id}/merge`, { intoId: b.id, expectedUpdatedAt: seen })).toMatchObject({ status: 409, body: { code: "STALE_ENTITY" } });
    expect(await h.api("PATCH", `/edges/${edge.id}`, { type: "contradicts", expectedType: "led_to" })).toMatchObject({ status: 409, body: { code: "STALE_ENTITY" } });
    expect(await count()).toBe(n);

    // The current version goes through, and callers that send no expectation keep working.
    const now = await detailVersion(a.id);
    expect((await h.api("PATCH", `/edges/${edge.id}`, { type: "contradicts", expectedType: "supports" })).status).toBe(200);
    expect((await h.api("PATCH", `/nodes/${a.id}`, { body: "plain", expectedUpdatedAt: now })).status).toBe(200);
    expect((await h.api("PATCH", `/nodes/${a.id}`, { body: "plain 2" })).status).toBe(200);
    expect((await h.api("DELETE", `/nodes/${b.id}?expectedUpdatedAt=${encodeURIComponent(await detailVersion(b.id))}`)).status).toBe(204);
  });

  it("AC14: a delete or merge confirmed before another request changed the relations is a 409 and writes nothing", async () => {
    const h = apiHarness();
    await seedSmallBase(h.api, "rel");
    const make = async (title: string) => (await h.api("POST", "/nodes", { type: "question", title, domain: "Manual" })).body.node.id as string;
    const [a, b, c, d] = [await make("A"), await make("B"), await make("C"), await make("D")];
    await h.api("POST", "/edges", { sourceId: a, targetId: b, type: "supports" });
    const read = async (id: string) => (await reader(h).ok({ scope: "detail", focus: id })).detail!;
    const count = async () => (await h.get<unknown[]>("/revisions?limit=200")).length;
    const edges = async () => (await h.get<any>("/graph")).edges.length;
    const deleteUrl = (id: string, v: { updatedAt: string; impact: { relationsDigest: string } }) =>
      `/nodes/${id}?expectedUpdatedAt=${encodeURIComponent(v.updatedAt)}&expectedRelations=${encodeURIComponent(v.impact.relationsDigest)}`;

    // Delete: the dialog was built from this read; then another tab relates C to A. The node itself is unchanged.
    const seenA = await read(a);
    await h.api("POST", "/edges", { sourceId: c, targetId: a, type: "supports" });
    expect((await read(a)).updatedAt).toBe(seenA.updatedAt);
    const [n, e] = [await count(), await edges()];
    expect(await h.api("DELETE", deleteUrl(a, seenA))).toMatchObject({ status: 409, body: { code: "STALE_ENTITY" } });
    expect([await count(), await edges()]).toEqual([n, e]);
    expect((await h.api("DELETE", deleteUrl(a, await read(a)))).status).toBe(204);

    // Merge: the survivor gains a relation after the confirmation was built.
    const [from, into] = [await make("From"), await make("Into")];
    await h.api("POST", "/edges", { sourceId: from, targetId: d, type: "supports" });
    const [seenFrom, seenInto] = [await read(from), await read(into)];
    const body = (f: typeof seenFrom, i: typeof seenInto) => ({
      intoId: into,
      expectedUpdatedAt: f.updatedAt,
      expectedRelations: f.impact.relationsDigest,
      intoExpectedUpdatedAt: i.updatedAt,
      intoExpectedRelations: i.impact.relationsDigest,
    });
    await h.api("POST", "/edges", { sourceId: into, targetId: d, type: "supports" });
    const [n2, e2] = [await count(), await edges()];
    expect(await h.api("POST", `/nodes/${from}/merge`, body(seenFrom, seenInto))).toMatchObject({ status: 409, body: { code: "STALE_ENTITY" } });
    expect([await count(), await edges()]).toEqual([n2, e2]);
    // The source side changing is refused the same way, and the current reads go through.
    const sourceSide = body(await read(from), await read(into));
    await h.api("POST", "/edges", { sourceId: from, targetId: c, type: "supports" });
    expect(await h.api("POST", `/nodes/${from}/merge`, sourceSide)).toMatchObject({ status: 409, body: { code: "STALE_ENTITY" } });
    expect(await h.api("POST", `/nodes/${from}/merge`, body(await read(from), await read(into)))).toMatchObject({ status: 200 });
    // The version of a relation set is not required: callers that send nothing keep working.
    expect((await h.api("DELETE", `/nodes/${d}`)).status).toBe(204);
  });

  it("AC14: attaching evidence is exactly one manual revision, verified against the source, and never touches drafts", async () => {
    const h = apiHarness();
    const seed = await seedSmallBase(h.api, "ev");
    const proposal = await createPatch(h.api, smallB1(seed));
    const pending = async () => JSON.stringify((await h.get(`/proposals/${proposal.proposal.id}`)).operations.map((o: any) => [o.id, o.status]));
    const pendingBefore = await pending();
    const sourceId = (await h.get<any[]>("/sources")).find((x) => x.name === "ev-supply-chain.md").id as string;
    const nodeId = seed.ids.q as string;
    const revisions = async () => (await h.get<Array<{ seq: number; kind: string }>>("/revisions?limit=200"));
    const detail = async () => (await reader(h).ok({ scope: "detail", focus: nodeId })).detail!;
    const n = (await revisions()).length;
    const seen = (await detail()).updatedAt;

    const ok = await h.api("POST", `/nodes/${nodeId}/evidence`, { sourceId, lineStart: 2, lineEnd: 2, quote: "CoWoS   booked through next year", expectedUpdatedAt: seen });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const after = await revisions();
    expect(after.length).toBe(n + 1);
    expect(after[0]).toMatchObject({ kind: "manual" });
    expect(ok.body.revisionSeq).toBe(after[0]!.seq);
    expect(ok.body.node.sourceRefs).toContain(sourceId);
    const evidence = (await reader(h).ok({ scope: "detail", focus: nodeId })).evidence!;
    expect(evidence.some((e) => e.sourceId === sourceId && e.lineStart === 2 && e.state === "accepted")).toBe(true);
    // The diff shows the attachment as an anchor change on that revision.
    const diff = await h.get<any>(`/diff?from=${after[0]!.seq - 1}&to=${after[0]!.seq}`);
    expect(diff.entries.some((e: any) => e.entityType === "anchor")).toBe(true);

    // An exact repeat is a no-op, not a second revision.
    const again = await h.api("POST", `/nodes/${nodeId}/evidence`, { sourceId, lineStart: 2, lineEnd: 2, quote: "CoWoS   booked through next year" });
    expect(again.status).toBe(201);
    expect(again.body.revisionSeq).toBeNull();
    expect((await revisions()).length).toBe(n + 1);

    // Refusals write nothing.
    const refused = [
      [{ sourceId, lineStart: 2, lineEnd: 2, quote: "not in the source" }, 400],
      [{ sourceId, lineStart: 2, lineEnd: 1, quote: "CoWoS" }, 400],
      [{ sourceId, lineStart: 1, lineEnd: 99, quote: "SK hynix" }, 400],
      [{ sourceId, lineStart: 1, lineEnd: 1, quote: "   " }, 400],
      [{ sourceId: "nope", lineStart: 1, lineEnd: 1, quote: "SK hynix" }, 404],
      [{ sourceId, lineStart: 1, lineEnd: 1, quote: "SK hynix", expectedUpdatedAt: seen }, 409],
    ] as const;
    for (const [body, status] of refused) expect((await h.api("POST", `/nodes/${nodeId}/evidence`, body)).status, JSON.stringify(body)).toBe(status);
    expect((await h.api("POST", `/nodes/missing/evidence`, { sourceId, lineStart: 1, lineEnd: 1, quote: "SK hynix" })).status).toBe(404);
    // A draft node cannot take manual evidence.
    expect((await h.api("POST", `/nodes/ev-e2/evidence`, { sourceId, lineStart: 1, lineEnd: 1, quote: "SK hynix" })).status).toBeGreaterThanOrEqual(400);
    expect((await revisions()).length).toBe(n + 1);
    expect(await pending()).toBe(pendingBefore);
  });

  it("AC14: a comparison of past revisions is a read; reading it creates no revision", async () => {
    const h = apiHarness();
    const seed = await seedSmallBase(h.api, "k");
    const { ok } = reader(h);
    const head = (await h.get("/revisions/head")).seq;
    const before = (await h.get<unknown[]>("/revisions?limit=200")).length;
    await ok({ scope: "changes", compare: `rev:0..${head}` });
    await ok({ scope: "detail", focus: seed.ids.q, compare: `rev:0..${head}`, mode: "before" });
    expect((await h.get<unknown[]>("/revisions?limit=200")).length).toBe(before);
  });
});
