import { describe, expect, it } from "vitest";
import { seedSmall } from "../scripts/seed-diff-fixture.mjs";
import { groupChanges } from "../src/domain/diffRegions";
import { buildDiffView, modeGraph } from "../src/domain/diffView";
import { badgeHosts, collapsedAggregates, shownNodeIds, computeVisibility, lensNodes, offscreenIndicators, visibilityTotals, type Lens } from "../src/domain/diffVisibility";
import { focusView } from "../src/domain/graph";
import { apiHarness } from "./fixtures/apiHarness";

async function setup() {
  const harness = apiHarness();
  const seed = await seedSmall(harness.api, "s");
  const view = await harness.view(`input:${seed.proposals.b1}`);
  return { seed, view, model: buildDiffView(view) };
}

describe("AC4: visibility partition", () => {
  it("AC4: total = visible + offscreen + collapsed + filtered in every mode, lens and scope", async () => {
    const { seed, view, model } = await setup();
    const focus = focusView(model.union, seed.ids.u1, { depth: 1, expanded: new Set(), collapsed: new Set() }).visible;
    for (const mode of ["before", "diff", "after"] as const) {
      for (const lens of ["full", "context", "changes"] as Lens[]) {
        for (const scope of [null, focus]) {
          const visibility = computeVisibility({
            changes: model.changes,
            locations: model.locations,
            union: model.union,
            drawn: modeGraph(view, model, mode),
            lens: lensNodes(model, lens),
            focus: scope,
            domain: null,
            revealed: new Set(),
            viewport: { x: 0, y: 0, width: 400, height: 200 },
            positions: new Map(model.union.nodes.map((n) => [n.id, { x: n.x ?? 0, y: n.y ?? 0 }])),
          });
          const t = visibilityTotals(visibility);
          expect(t.total).toBe(model.changes.length);
          expect(t.visible + t.offscreen + t.collapsed + t.filtered).toBe(t.total);
        }
      }
    }
  });

  it("AC9: a lens never filters away the node that carries a collapsed branch's badge", async () => {
    const { seed, model } = await setup();
    // Focused on the unchanged root with everything below collapsed.
    const focus = focusView(model.union, seed.ids.u1, { depth: 0, expanded: new Set(), collapsed: new Set() }).visible;
    const base = { changes: model.changes, locations: model.locations, union: model.union, drawn: model.union, focus };
    expect(badgeHosts(base).size).toBe(0);
    const branch = focusView(model.union, seed.ids.q, { depth: 2, expanded: new Set(), collapsed: new Set([seed.ids.q]) }).visible;
    const hosts = badgeHosts({ ...base, focus: branch });
    expect(hosts.has(seed.ids.q)).toBe(true);
    const scope = { drawn: model.union, lens: lensNodes(model, "changes"), focus: branch, domain: null, revealed: hosts };
    expect(shownNodeIds(scope).has(seed.ids.q)).toBe(true);
    const visibility = computeVisibility({ ...base, ...scope });
    expect(visibilityTotals(visibility).collapsed).toBeGreaterThan(0);
  });

  it("AC9: changes under a collapsed node aggregate to unique ids and reveal clears them", async () => {
    const { seed, model } = await setup();
    const focus = focusView(model.union, seed.ids.q, { depth: 2, expanded: new Set(), collapsed: new Set([seed.ids.q]) }).visible;
    const input = {
      changes: model.changes,
      locations: model.locations,
      union: model.union,
      drawn: model.union,
      lens: lensNodes(model, "changes"),
      focus,
      domain: null,
      revealed: new Set<string>(),
    };
    const hidden = computeVisibility(input);
    const aggregates = collapsedAggregates(model.changes, hidden);
    const counted = [...aggregates.values()].flatMap((a) => a.changeIds);
    expect(counted.length).toBeGreaterThan(0);
    expect(new Set(counted).size).toBe(counted.length);
    expect(counted.length).toBe(visibilityTotals(hidden).collapsed);
    for (const a of aggregates.values()) expect(a.added + a.changed + a.removed).toBe(a.changeIds.length);
    const revealed = computeVisibility({ ...input, revealed: new Set(model.union.nodes.map((n) => n.id)) });
    expect(visibilityTotals(revealed).visible).toBe(model.changes.length);
  });

  it("AC9: offscreen changes get one pointer per region inside the canvas", async () => {
    const { model } = await setup();
    const regions = groupChanges(model);
    const positions = new Map(model.union.nodes.map((n) => [n.id, { x: n.x ?? 0, y: n.y ?? 0 }]));
    const viewport = { x: 50_000, y: 50_000, width: 800, height: 600 };
    const visibility = computeVisibility({ changes: model.changes, locations: model.locations, union: model.union, drawn: model.union, lens: lensNodes(model, "full"), focus: null, domain: null, revealed: new Set(), positions, viewport });
    const indicators = offscreenIndicators(regions, visibility, model.locations, positions, viewport, { width: 800, height: 600 });
    expect(indicators.reduce((sum, i) => sum + i.count, 0)).toBe(model.changes.length);
    expect(indicators.every((i) => i.left >= 0 && i.left <= 800 && i.top >= 0)).toBe(true);
  });
});
