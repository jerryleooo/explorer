import { describe, expect, it } from "vitest";
import { acceptAll, createPatch, seedSmall, seedSmallBase, SMALL, smallB1 } from "../scripts/seed-diff-fixture.mjs";
import { edgeKnowledge, frontierKnowledge, nodeKnowledge } from "../src/domain/diff";
import { buildDiffView } from "../src/domain/diffView";
import type { Graph } from "../src/domain/types";
import { apiHarness, stable } from "./fixtures/apiHarness";
import { postDecisionConfirmed } from "./fixtures/confirmMerge";

const knowledge = (graph: Graph) => ({
  nodes: graph.nodes
    .map((n) => ({ id: n.id, ...nodeKnowledge(n), frontier: frontierKnowledge(n.frontier) }))
    .sort((a, b) => a.id.localeCompare(b.id)),
  edges: graph.edges.map((e) => ({ id: e.id, ...edgeKnowledge(e) })).sort((a, b) => a.id.localeCompare(b.id)),
});

describe("AC1: input comparison snapshots", () => {
  it("AC1: Before is the recorded base, After reflects every op kind, entries pass through from #6", async () => {
    const { api, get, view } = apiHarness();
    const seed = await seedSmall(api, "s");
    const comparison = await view(`input:${seed.proposals.b1}`);
    const diff = await get(`/proposals/${seed.proposals.b1}/diff`);

    expect(comparison.before).toEqual(await get(`/graph?revision=${seed.baseSeq}`));
    const withoutAnchors = (entries: typeof diff.pending.entries) => stable(entries.filter((e: { entityType: string }) => e.entityType !== "anchor"));
    expect(withoutAnchors(comparison.layers.pending!.entries)).toEqual(withoutAnchors(diff.pending.entries));
    expect(comparison.layers.pending?.entries).toHaveLength(diff.pending.entries.length);
    expect(comparison.layers.pending?.totalSummary).toEqual(diff.pending.totalSummary);
    expect(comparison.comparison).toMatchObject({ recordedBaseSeq: seed.baseSeq, afterKind: "draft" });
    expect(comparison.comparison.label).toContain("proposed (draft)");

    const after = new Map(comparison.after.nodes.map((n) => [n.id, n]));
    expect(after.get(seed.ids.h)?.title).toBe(SMALL.titles.hAfter);
    expect(after.has(seed.ids.y)).toBe(false);
    expect(after.has(seed.ids.x)).toBe(false);
    expect(after.get(seed.ids.r)?.status).toBe("open");
    expect(after.get(seed.ids.e1)?.sourceRefs.length).toBeGreaterThan(0);
    expect(after.has("s-e2")).toBe(true);

    await acceptAll(api, seed.proposals.b1, "all");
    expect(knowledge(comparison.after)).toEqual(knowledge(await get<Graph>("/graph")));
  });

  it("AC1: edge-only and no-op inputs are shown as such", async () => {
    const { api, get, view } = apiHarness();
    const seed = await seedSmall(api, "s");
    const edgeOnly = await view(`input:${seed.proposals.b2}`);
    expect(edgeOnly.layers.pending?.totalSummary).toMatchObject({ edgesAdded: 1, linksBetweenExisting: 1, nodesAdded: 0 });
    const model = buildDiffView(edgeOnly);
    expect(model.changes).toHaveLength(1);
    expect(model.locations.get(model.changes[0]!.change.changeId)).toEqual([seed.ids.h, seed.ids.r]);

    expect(seed.b3Status).toBe("no_change");
    const noop = await view(`input:${seed.proposals.b3}`);
    expect(buildDiffView(noop).changes).toHaveLength(0);
    expect(noop.blockedReviewOps).toEqual([]);
    expect((await get("/revisions/head")).seq).toBe(seed.headSeq);
  });

  it("AC1: original proposal projects the immutable patch on the input base", async () => {
    const { api, view } = apiHarness();
    const seed = await seedSmall(api, "s");
    const first = await view(`input:${seed.proposals.b1}`, "&part=original");
    expect(first.after.nodes.some((n) => n.id === "s-e2")).toBe(true);
    expect(first.after.nodes.some((n) => n.id === seed.ids.y)).toBe(false);
    await api("POST", `/proposals/${seed.proposals.b1}/decisions`, { reject: [`s-b1-h`], idempotencyKey: "reject-h" });
    await api("PATCH", `/nodes/${seed.ids.u1}`, { title: "later manual edit" });
    const second = await view(`input:${seed.proposals.b1}`, "&part=original");
    expect(knowledge(second.after)).toEqual(knowledge(first.after));
    expect(stable(second.layers.original)).toEqual(stable(first.layers.original));
    expect(second.coordinateTime).toEqual({ seq: seed.baseSeq });
  });
});

/** Two inputs on the same base interleaved with each other (AC7). */
async function interleaving() {
  const harness = apiHarness();
  const seed = await seedSmallBase(harness.api, "i");
  const patch = async (name: string, operations: unknown[]) =>
    (await createPatch(harness.api, { source: { kind: "text", name, content: name }, operations })).proposal.id as string;
  const accept = async (proposalId: string, ops: string[]) => {
    await harness.api("POST", `/proposals/${proposalId}/refresh`, { idempotencyKey: crypto.randomUUID() });
    const res = await postDecisionConfirmed(
      (body) => harness.api("POST", `/proposals/${proposalId}/decisions`, body),
      { accept: ops, idempotencyKey: crypto.randomUUID() },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.revision.seq as number;
  };
  return { ...harness, seed, patch, accept };
}

describe("AC7: interleaved, multi-commit and rebased inputs", () => {
  it("AC7: a broken field chain keeps each segment and the canvas keeps real snapshot values", async () => {
    const { seed, patch, accept, view, get, api } = await interleaving();
    const p1 = await patch("p1", [
      { opId: "p1-b", kind: "update_node", nodeId: seed.ids.h, set: { title: "B" } },
      { opId: "p1-d", kind: "add_node", node: { id: "p1-extra", type: "finding", title: "extra" } },
    ]);
    const r1 = await accept(p1, ["p1-b"]);
    const p2 = await patch("p2", [{ opId: "p2-c", kind: "update_node", nodeId: seed.ids.h, set: { title: "C" } }]);
    const r2 = await accept(p2, ["p2-c"]);
    const res = await api("PATCH", `/proposals/${p1}/operations/p1-d`, { node: { title: "extra edited" }, idempotencyKey: "edit-p1-d" });
    expect(res.status).toBe(200);
    const r3 = await accept(p1, ["p1-d"]);

    const comparison = await view(`input:${p1}`);
    expect(comparison.before).toEqual(await get(`/graph?revision=${seed.baseSeq}`));
    expect(comparison.after).toEqual(await get(`/graph?revision=${r3}`));
    expect(comparison.comparison.resultRevisionSeqs).toEqual([r1, r3]);
    expect(comparison.comparison.otherRevisionSeqs).toEqual([r2]);
    expect(comparison.after.nodes.find((n) => n.id === seed.ids.h)?.title).toBe("C");
    const diff = await get(`/proposals/${p1}/diff`);
    expect(comparison.layers.accepted.entries).toEqual(diff.committed.entries);
    expect(comparison.layers.accepted.totalSummary).toEqual(diff.committed.totalSummary);
    const segment = await view(`input:${p1}`, `&segment=${r1}`);
    expect(segment.layers.segment?.totalSummary.nodesChanged).toBe(1);
    expect(segment.after.nodes.find((n) => n.id === seed.ids.h)?.title).toBe("B");
    expect((await api("GET", `/comparisons/view?compare=input:${p1}&segment=${r2}`)).status).toBe(400);
  });

  it("AC7: a foreign link to an input-added node is context only", async () => {
    const { seed, patch, accept, view } = await interleaving();
    const p1 = await patch("p1", [
      { opId: "p1-n", kind: "add_node", node: { id: "p1-n", type: "finding", title: "N" } },
      { opId: "p1-u", kind: "update_node", nodeId: seed.ids.u2, set: { body: "later" } },
    ]);
    await accept(p1, ["p1-n"]);
    const p2 = await patch("p2", [{ opId: "p2-l", kind: "add_edge", edge: { id: "p2-l", sourceId: seed.ids.q, targetId: "p1-n", type: "led_to" } }]);
    await accept(p2, ["p2-l"]);
    await accept(p1, ["p1-u"]);
    const comparison = await view(`input:${p1}`);
    expect(comparison.before.nodes.some((n) => n.id === "p1-n")).toBe(false);
    expect(comparison.before.edges.some((e) => e.id === "p2-l")).toBe(false);
    const model = buildDiffView(comparison);
    expect(model.nodeState.get("p1-n")?.status).toBe("added");
    expect(model.edgeState.get("p2-l")).toMatchObject({ status: "unchanged", changes: [] });
  });

  it("AC7: later writes to a merge survivor stay snapshot context, and Pending uses the review head", async () => {
    const { seed, patch, accept, view, get } = await interleaving();
    const p1 = await patch("p1", [
      { opId: "p1-m", kind: "merge_nodes", fromId: seed.ids.x, intoId: seed.ids.h },
      { opId: "p1-re", kind: "remove_edge", edgeId: seed.edges.hy },
      { opId: "p1-ry", kind: "remove_node", nodeId: seed.ids.y, dependsOn: ["p1-re"] },
      { opId: "p1-z", kind: "add_node", node: { id: "p1-z", type: "finding", title: "Z" } },
    ]);
    await accept(p1, ["p1-m", "p1-re", "p1-ry"]);
    const p2 = await patch("p2", [{ opId: "p2-s", kind: "update_node", nodeId: seed.ids.h, set: { title: "survivor edited" } }]);
    const r2 = await accept(p2, ["p2-s"]);

    const pending = await view(`input:${p1}`, "&layer=pending");
    expect(pending.comparison.beforeSeq).toBe(r2);
    expect(pending.before).toEqual(await get(`/graph?revision=${r2}`));
    expect(pending.layers.accepted.entries).toEqual([]);
    expect(pending.layers.pending?.entries.map((e) => e.entityId)).toEqual(["p1-z"]);

    await accept(p1, ["p1-z"]);
    const comparison = await view(`input:${p1}`);
    expect(comparison.before.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([seed.ids.x, seed.ids.y]));
    expect(comparison.after.nodes.find((n) => n.id === seed.ids.h)?.title).toBe("survivor edited");
    const model = buildDiffView(comparison);
    expect(model.nodeState.get(seed.ids.x)).toMatchObject({ status: "merged-away", ghost: true });
    expect(model.nodeState.get(seed.ids.y)).toMatchObject({ status: "removed", ghost: true });
    expect(model.union.edges.find((e) => e.id === seed.edges.hy)).toMatchObject({ sourceId: seed.ids.h, targetId: seed.ids.y });
    for (const edge of [...comparison.before.edges]) {
      expect(comparison.before.nodes.some((n) => n.id === edge.sourceId) && comparison.before.nodes.some((n) => n.id === edge.targetId)).toBe(true);
    }
  });
});

describe("AC1: rejected-only and resolved inputs", () => {
  it("AC1: discarding leaves the base with an empty delta", async () => {
    const { api, view, get } = apiHarness();
    const seed = await seedSmallBase(api, "d");
    const proposalId = (await createPatch(api, smallB1(seed))).proposal.id;
    const graph = await get("/graph");
    await api("POST", `/proposals/${proposalId}/discard`);
    const comparison = await view(`input:${proposalId}`);
    expect(comparison.comparison.afterKind).toBe("accepted");
    expect(comparison.after).toEqual(await get(`/graph?revision=${seed.baseSeq}`));
    expect(buildDiffView(comparison).changes).toHaveLength(0);
    expect(await get("/graph")).toEqual(graph);
  });
});
