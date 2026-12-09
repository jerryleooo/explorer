import { describe, expect, it } from "vitest";
import { seedSmall } from "../scripts/seed-diff-fixture.mjs";
import { resolvePositions } from "../src/domain/diffPositions";
import { buildDiffView } from "../src/domain/diffView";
import type { Graph } from "../src/domain/types";
import { apiHarness } from "./fixtures/apiHarness";

async function setup() {
  const harness = apiHarness();
  const seed = await seedSmall(harness.api, "s");
  const view = await harness.view(`input:${seed.proposals.b1}`);
  return { ...harness, load: harness.view, seed, view, model: buildDiffView(view) };
}

describe("AC4: positions and coordinate time", () => {
  it("AC4: live time follows deliberate drags; historical comparisons ignore them", async () => {
    const { api, get, load, seed } = await setup();
    await api("PATCH", `/nodes/${seed.ids.h}`, { title: "rev for history" });
    const head = (await get("/revisions/head")).seq;
    const historical = await load(`rev:${seed.baseSeq}..${head}`);
    expect(historical.coordinateTime).toEqual({ seq: head });
    await api("PATCH", `/nodes/${seed.ids.h}`, { x: 4000, y: 4000 });
    expect((await get("/revisions/head")).seq).toBe(head);
    const live = new Map((await get<Graph>("/graph")).nodes.map((n) => [n.id, n]));

    const again = await load(`rev:${seed.baseSeq}..${head}`);
    const model = buildDiffView(again);
    const fixed = resolvePositions({ union: model.union, before: again.before, after: again.after, coordinateTime: again.coordinateTime, live });
    expect(fixed.positions.get(seed.ids.h)).toEqual({ x: 340, y: 0 });

    const current = await load("last_seen");
    expect(current.coordinateTime).toBe("live");
    const liveModel = buildDiffView(current);
    const moved = resolvePositions({ union: liveModel.union, before: current.before, after: current.after, coordinateTime: "live", live });
    expect(moved.positions.get(seed.ids.h)).toEqual({ x: 4000, y: 4000 });
  });

  it("AC4: fallback placement is deterministic, cached and independent of what is filtered", async () => {
    const { view, model } = await setup();
    const bare = (graph: Graph): Graph => ({ nodes: graph.nodes.map((n) => ({ ...n, x: null, y: null })), edges: graph.edges });
    const input = { union: bare(model.union), before: bare(view.before), after: bare(view.after), coordinateTime: "live" as const };
    const first = resolvePositions(input);
    expect(resolvePositions({ ...input, union: { ...input.union, nodes: [...input.union.nodes].reverse() } }).positions).toEqual(
      new Map([...first.positions].reverse()),
    );
    // A later commit only adds positions for new nodes; existing ones stay put.
    const extra = { ...input.union.nodes[0]!, id: "zz-new" };
    const grown = resolvePositions({ ...input, union: { ...input.union, nodes: [...input.union.nodes, extra] }, cache: first.cache });
    for (const [id, point] of first.positions) expect(grown.positions.get(id)).toEqual(point);
    expect(grown.positions.has("zz-new")).toBe(true);
  });

  it("AC4: a node without coordinates is never placed over one that has them", async () => {
    const { view, model } = await setup();
    const input = { union: model.union, before: view.before, after: view.after, coordinateTime: "live" as const };
    const points = [...resolvePositions(input).positions.values()];
    for (const [i, a] of points.entries()) {
      for (const b of points.slice(i + 1)) expect(Math.abs(a.x - b.x) >= 240 || Math.abs(a.y - b.y) >= 92).toBe(true);
    }
  });
});
