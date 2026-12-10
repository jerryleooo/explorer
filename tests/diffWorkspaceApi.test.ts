import { describe, expect, it } from "vitest";
import { createPatch, seedSmall, seedSmallBase, smallB1 } from "../scripts/seed-diff-fixture.mjs";
import { apiHarness, stable } from "./fixtures/apiHarness";
import { postDecisionConfirmed } from "./fixtures/confirmMerge";

describe("AC2: review sequences the workspace sends", () => {
  it("AC2: dependency prompt, idempotent retry, then both layers match #6", async () => {
    const { api, view, get } = apiHarness();
    const seed = await seedSmall(api, "s");
    const id = seed.proposals.b1;
    const missing = await api("POST", `/proposals/${id}/decisions`, { accept: ["s-b1-e2h"], idempotencyKey: "k0" });
    expect(missing.status).toBe(422);
    expect(missing.body).toMatchObject({ code: "DEPENDENCY_REQUIRED", missing: [{ opId: "s-b1-e2", requiredBy: "s-b1-e2h" }] });

    const body = { accept: ["s-b1-e2h"], includeDependencies: true, idempotencyKey: "k1" };
    const first = await api("POST", `/proposals/${id}/decisions`, body);
    const again = await api("POST", `/proposals/${id}/decisions`, body);
    expect(first.status).toBe(200);
    expect(again.body).toMatchObject({ replayed: true, revision: { seq: first.body.revision.seq } });
    expect((await get("/revisions/head")).seq).toBe(first.body.revision.seq);

    const comparison = await view(`input:${id}`);
    const diff = await get(`/proposals/${id}/diff`);
    expect(comparison.layers.accepted.entries).toEqual(diff.committed.entries);
    const withoutAnchors = (entries: Array<{ entityType: string }>) => stable(entries.filter((e) => e.entityType !== "anchor"));
    expect(withoutAnchors(comparison.layers.pending!.entries)).toEqual(withoutAnchors(diff.pending.entries));
    expect(comparison.layers.pending?.entries).toHaveLength(diff.pending.entries.length);
    const accepted = await view(`input:${id}`, "&layer=accepted");
    expect(accepted.after).toEqual(await get(`/graph?revision=${first.body.revision.seq}`));
    expect(accepted.layers.pending).toBeUndefined();
  });

  it("AC2: a stale conflict is a 409 and applies nothing", async () => {
    const { api, get } = apiHarness();
    const seed = await seedSmallBase(api, "c");
    const id = (await createPatch(api, smallB1(seed))).proposal.id;
    await api("PATCH", `/nodes/${seed.ids.h}`, { title: "moved underneath" });
    const head = await get("/revisions/head");
    const res = await api("POST", `/proposals/${id}/decisions`, { accept: ["c-b1-h"], idempotencyKey: "stale" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("STALE_CONFLICT");
    expect(await get("/revisions/head")).toEqual(head);
  });

  it("AC7: the displayed operations carry the review version a decision must match", async () => {
    const { api, view, get } = apiHarness();
    const seed = await seedSmall(api, "v");
    const id = seed.proposals.b1;
    const shown = (await view(`input:${id}`)).inputReview!;
    expect(shown.seq).toBe(0);
    expect(shown.proposal.operations).toEqual((await get(`/proposals/${id}`)).operations);

    const edit = { node: { title: "rewritten elsewhere" }, idempotencyKey: "v-edit", expectedReviewSeq: shown.seq };
    expect((await api("PATCH", `/proposals/${id}/operations/v-b1-e2`, edit)).status).toBe(200);
    const head = await get("/revisions/head");
    const stale = await api("POST", `/proposals/${id}/decisions`, { accept: "all", idempotencyKey: "v-old", expectedReviewSeq: shown.seq });
    expect(stale).toMatchObject({ status: 409, body: { code: "REVIEW_CHANGED" } });
    expect(await get("/revisions/head")).toEqual(head);

    const reread = (await view(`input:${id}`)).inputReview!;
    expect(reread.seq).toBeGreaterThan(shown.seq);
    const fresh = await postDecisionConfirmed((body) => api("POST", `/proposals/${id}/decisions`, body), {
      accept: "all",
      idempotencyKey: "v-new",
      expectedReviewSeq: reread.seq,
    });
    expect(fresh.status).toBe(200);
  });
});

describe("AC3: the comparison endpoint only reads", () => {
  it("AC3: reads change no rows and never advance last seen; ack is forward-only", async () => {
    const { api, view, get, rowCounts } = apiHarness();
    const seed = await seedSmall(api, "s");
    await api("PATCH", `/nodes/${seed.ids.u1}`, { title: "something new" });
    const rows = rowCounts();
    const cursor = await get("/cursors/last_seen");
    await view("last_seen");
    await view(`rev:${seed.baseSeq}..${cursor.head}`);
    await view(`input:${seed.proposals.b1}`);
    await view(`input:${seed.proposals.b1}`, "&part=original");
    expect(rowCounts()).toEqual(rows);
    expect(await get("/cursors/last_seen")).toEqual(cursor);

    const ack = await api("POST", "/cursors/last_seen/ack", { revisionSeq: cursor.head });
    expect(ack.body.revisionSeq).toBe(cursor.head);
    expect((await api("POST", "/cursors/last_seen/ack", { revisionSeq: cursor.head - 1 })).status).toBe(422);
  });

  it("AC3: pinned last-seen bounds stay put after the head moves", async () => {
    const { api, view, get } = apiHarness();
    const seed = await seedSmallBase(api, "p");
    await api("PATCH", `/nodes/${seed.ids.u1}`, { title: "one" });
    const to = (await get("/revisions/head")).seq;
    await api("PATCH", `/nodes/${seed.ids.u2}`, { title: "two" });
    const pinned = await view("last_seen", `&from=${seed.baseSeq}&to=${to}`);
    expect(pinned.comparison).toMatchObject({ beforeSeq: seed.baseSeq, contextSeq: to, headSeq: to + 1 });
    expect(pinned.layers.accepted.entries).toHaveLength(1);
    expect(pinned.coordinateTime).toEqual({ seq: to });
    const empty = await view(`rev:${to}..${to}`);
    expect(empty.layers.accepted.entries).toEqual([]);
  });

  it("AC9: a revision comparison larger than one page is returned complete", async () => {
    const { api, view } = apiHarness();
    const seed = await seedSmallBase(api, "big");
    const operations = Array.from({ length: 260 }, (_, i) => ({ kind: "add_node", node: { id: `big-${i}`, type: "finding", title: `n${i}` } }));
    const created = await createPatch(api, { source: { kind: "text", name: "big", content: "big" }, operations });
    await api("POST", `/proposals/${created.proposal.id}/decisions`, { accept: "all", idempotencyKey: "all-pages" });
    const comparison = await view("last_seen");
    expect(comparison.comparison.beforeSeq).toBe(seed.baseSeq);
    expect(comparison.layers.accepted.entries).toHaveLength(260);
    expect(comparison.layers.accepted.totalSummary.nodesAdded).toBe(260);
  });
});
