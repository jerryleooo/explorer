import { describe, expect, it } from "vitest";
import { seedLarge } from "../scripts/seed-diff-fixture.mjs";
import { changeOrder, countsByDomain, groupChanges, stepChange, stepRegion } from "../src/domain/diffRegions";
import { buildDiffView } from "../src/domain/diffView";
import { apiHarness } from "./fixtures/apiHarness";

let cached: ReturnType<typeof load> | undefined;
async function load() {
  const harness = apiHarness();
  const seed = await seedLarge(harness.api, "l");
  const view = await harness.view("last_seen");
  const model = buildDiffView(view);
  return { seed, view, model, regions: groupChanges(model) };
}
const large = () => (cached ??= load());

describe("AC9: regions on a >=1,000 node graph", () => {
  it("AC9: primary counts reconcile to unique change ids, cross-domain changes are referenced not recounted", async () => {
    const { seed, view, model, regions } = await large();
    expect(seed.stats.nodes).toBeGreaterThanOrEqual(1000);
    const ids = view.layers.accepted.entries.map((e) => e.changeId).sort();
    expect(changeOrder(regions).sort()).toEqual(ids);
    expect(new Set(changeOrder(regions)).size).toBe(model.changes.length);
    const primary = new Set(changeOrder(regions));
    expect(regions.some((r) => r.crossReferenceIds.length > 0)).toBe(true);
    expect(regions.flatMap((r) => r.crossReferenceIds).every((id) => primary.has(id))).toBe(true);
    expect(new Set(regions.map((r) => r.domain)).size).toBeGreaterThanOrEqual(2);
    expect([...countsByDomain(model).values()].every((n) => n > 0)).toBe(true);
  });

  it("AC9: grouping is deterministic and next/previous wraps over every change", async () => {
    const { model, regions } = await large();
    const shuffled = { ...model, changes: [...model.changes].reverse() };
    expect(groupChanges(shuffled)).toEqual(regions);
    const order = changeOrder(regions);
    const visited = new Set<string>();
    let current: string | undefined;
    for (let i = 0; i < order.length; i++) {
      current = stepChange(order, current, 1)!;
      visited.add(current);
    }
    expect(visited.size).toBe(order.length);
    expect(stepChange(order, current, 1)).toBe(order[0]);
    expect(stepRegion(regions, order[0], -1)?.changeIds.length).toBeGreaterThan(0);
  });

  it("AC9: unknown domains fall back to General and disconnected nodes get their own region", () => {
    const node = (id: string) => ({ id, title: id, domain: "" }) as never;
    const entry = (id: string) => ({ layer: "accepted" as const, draft: false, change: { changeId: id, entityType: "node", entityId: id, kind: "added", facets: {} } as never });
    const regions = groupChanges({
      union: { nodes: [node("a"), node("b")], edges: [] },
      changes: [entry("a"), entry("b")],
      locations: new Map([["a", ["a"]], ["b", ["b"]]]),
    });
    expect(regions.map((r) => [r.domain, r.changeIds])).toEqual([["General", ["a"]], ["General", ["b"]]]);
  });
});
