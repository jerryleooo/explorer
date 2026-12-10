import { describe, expect, it } from "vitest";
import { seedSmall, SMALL } from "../scripts/seed-diff-fixture.mjs";
import { buildDiffView, changeTypeOf, modeGraph, summaryLines } from "../src/domain/diffView";
import { apiHarness } from "./fixtures/apiHarness";

async function b1() {
  const harness = apiHarness();
  const seed = await seedSmall(harness.api, "s");
  const view = await harness.view(`input:${seed.proposals.b1}`);
  return { ...harness, seed, view, model: buildDiffView(view) };
}

describe("AC1: union graph and statuses", () => {
  it("AC1: marks added, link, changed, removed, merged, reopened and keeps unrelated context unannotated", async () => {
    const { seed, model } = await b1();
    const node = (id: string) => model.nodeState.get(id)!;
    expect(node("s-e2")).toMatchObject({ status: "added", draft: true, ghost: false });
    expect(node(seed.ids.h)).toMatchObject({ status: "changed", draft: true });
    expect(node(seed.ids.y)).toMatchObject({ status: "removed", ghost: true });
    expect(node(seed.ids.x)).toMatchObject({ status: "merged-away", ghost: true, mergedInto: seed.ids.h });
    expect(node(seed.ids.r).changes.map((c) => changeTypeOf(c.change))).toContain("frontier-reopened");
    expect(node(seed.ids.e1).changes.map((c) => changeTypeOf(c.change))).toContain("source-added");
    expect(node(seed.ids.u1)).toMatchObject({ status: "unchanged", changes: [], ghost: false });
    const link = model.edgeState.get("s-edge-qe1")!;
    expect(link.changes.map((c) => changeTypeOf(c.change))).toEqual(["link-added"]);
  });

  it("AC1: summary text counts unique change ids per type and omits zero types", async () => {
    const { model, view } = await b1();
    const lines = summaryLines(model.changes);
    const count = (type: string) => lines.find((l) => l.type === type)?.count ?? 0;
    const summary = view.layers.pending!.totalSummary;
    expect(count("node-added")).toBe(summary.nodesAdded);
    expect(count("link-added")).toBe(summary.linksBetweenExisting);
    expect(count("link-added") + count("edge-added")).toBe(summary.edgesAdded);
    expect(count("edge-removed")).toBe(summary.edgesRemoved);
    expect(count("frontier-reopened")).toBe(summary.frontierReopened);
    expect(count("source-added")).toBe(summary.sourcesAttached);
    expect(lines.every((l) => l.count > 0)).toBe(true);
    expect(lines.reduce((sum, l) => sum + l.count, 0)).toBe(model.changes.length);
  });

  it("AC1: Before and After are the real snapshots, Diff is the union", async () => {
    const { seed, model, view } = await b1();
    expect(modeGraph(view, model, "before")).toBe(view.before);
    expect(modeGraph(view, model, "after")).toBe(view.after);
    const union = modeGraph(view, model, "diff").nodes.map((n) => n.id);
    expect(union).toEqual(expect.arrayContaining([seed.ids.x, seed.ids.y, "s-e2"]));
    expect(modeGraph(view, model, "diff").nodes.find((n) => n.id === seed.ids.h)?.title).toBe(SMALL.titles.hAfter);
  });
});
