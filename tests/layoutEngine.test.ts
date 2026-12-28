import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Graph } from "../src/domain/types";
import {
  LayoutInvariantError,
  MARGIN,
  MissingMeasurementError,
  analyzeTopology,
  assertZeroOverlap,
  createLayoutEngine,
  directionalSpine,
  estimateNodeBounds,
  layoutEngine,
  radialSector,
  resolveOverlaps,
  type Box,
  type LayoutInput,
  type NodeBounds,
  type NodePlacement,
  type Point,
} from "../src/layout";
import { BoxIndex, collides } from "../src/layout/geometry";
import { nearestFreeSlot } from "../src/layout/resolve";
import { SPINE_9, buildGraph, compactSingleDomain, extended, representative, scaleGraph } from "./fixtures/bilingualExplorationFixtures";
import { overlapPairs } from "./layoutMetrics";

const engines = [createLayoutEngine(directionalSpine), createLayoutEngine(radialSector)];

const bounds = (graph: Graph) => new Map<string, NodeBounds>(graph.nodes.map((n) => [n.id, estimateNodeBounds(n)]));

const unplaced = (graph: Graph) =>
  new Map<string, NodePlacement>(graph.nodes.map((n) => [n.id, { x: null, y: null, pinned: false }]));

function input(graph: Graph, overrides: Partial<LayoutInput> = {}): LayoutInput {
  return {
    graph,
    placements: unplaced(graph),
    measuredBounds: bounds(graph),
    movableIds: new Set(graph.nodes.map((n) => n.id)),
    mode: "incremental",
    ...overrides,
  };
}

const boxesOf = (positions: ReadonlyMap<string, Point>, sizes: ReadonlyMap<string, NodeBounds>): Box[] =>
  [...positions].map(([id, p]) => ({ id, ...p, ...sizes.get(id)! }));

/** Placements as they would be persisted after a settle. */
function settled(graph: Graph, engine = layoutEngine): Map<string, NodePlacement> {
  const sizes = bounds(graph);
  const { positions } = engine.layout(input(graph));
  return new Map([...positions].map(([id, p]) => [id, { ...p, ...sizes.get(id)!, pinned: false }]));
}

function expectValid(positions: ReadonlyMap<string, Point>, sizes: ReadonlyMap<string, NodeBounds>): void {
  for (const p of positions.values()) {
    expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
    expect(Math.abs(p.x % 4)).toBe(0);
    expect(Math.abs(p.y % 4)).toBe(0);
  }
  expect(overlapPairs(boxesOf(positions, sizes), MARGIN)).toEqual([]);
}

/** A batch of variably sized bilingual nodes hanging off an existing branch. */
function appended(base: Graph): { graph: Graph; ids: string[] } {
  const titles = [
    "追加",
    "A follow-up question that wraps over several lines because it is deliberately long and detailed",
    "新的证据：多行中文标题需要完整显示，不能被裁剪，也不能压住已经摆好的卡片",
    "Short",
  ];
  const extra = buildGraph(
    Array.from({ length: 12 }, (_, i) => [`n${String(i).padStart(2, "0")}`, "evidence", `${titles[i % 4]!} ${i}`, base.nodes[3]!.domain]),
    [],
  );
  const parents = ["i4", "i4", "i4", "i4", "n00", "n01", "i7", "i9", "n07", "i2", "i2", "n10"];
  const edges = extra.nodes.map((n, i) => ({ ...base.edges[0]!, id: `new-${n.id}`, sourceId: parents[i]!, targetId: n.id }));
  edges.push({ ...base.edges[0]!, id: "new-cross", sourceId: "n05", targetId: "p4", type: "requires" });
  return {
    graph: {
      nodes: [...base.nodes, ...extra.nodes.map((n) => ({ ...n, createdAt: "2026-02-01T00:00:00.000Z" }))],
      edges: [...base.edges, ...edges],
    },
    ids: extra.nodes.map((n) => n.id),
  };
}

describe("AC1: readable bilingual maps", () => {
  for (const [name, make] of [
    ["8-node", compactSingleDomain],
    ["42-node", representative],
    ["120-node", extended],
  ] as const) {
    for (const engine of engines) {
      it(`AC1: ${name} fixture has no overlaps with ${engine.name}`, () => {
        const graph = make();
        const result = engine.layout(input(graph));
        expect(result.positions.size).toBe(graph.nodes.length);
        expectValid(result.positions, bounds(graph));
      });
    }
  }

  it("AC1: the 9-level causal spine reads monotonically forward", () => {
    const graph = representative();
    const { positions, spineEdgeIds } = layoutEngine.layout(input(graph));
    const xs = SPINE_9.map((id) => positions.get(id)!.x);
    for (let i = 1; i < xs.length; i++) expect(xs[i]!).toBeGreaterThan(xs[i - 1]!);
    // Every non-root has exactly one primary edge; extra parents and cycles stay in the graph as cross-links.
    const targets = graph.edges.filter((e) => spineEdgeIds.has(e.id)).map((e) => e.targetId);
    expect(new Set(targets).size).toBe(targets.length);
    const incomingI9 = graph.edges.filter((e) => e.targetId === "i9");
    expect(incomingI9).toHaveLength(2);
    expect(incomingI9.filter((e) => spineEdgeIds.has(e.id))).toHaveLength(1);
  });

  it("AC1: similar_to and cross-domain links never join the reasoning spine", () => {
    const graph = representative();
    const { spineEdgeIds } = analyzeTopology(graph);
    const domain = new Map(graph.nodes.map((n) => [n.id, n.domain]));
    for (const e of graph.edges.filter((edge) => spineEdgeIds.has(edge.id))) {
      expect(e.type).not.toBe("similar_to");
      expect(domain.get(e.sourceId)).toBe(domain.get(e.targetId));
    }
  });
});

describe("AC2: incremental placement keeps the settled map", () => {
  for (const engine of engines) {
    it(`AC2: appends around pinned and dragged cards without moving them (${engine.name})`, () => {
      const base = representative();
      const placements = settled(base, engine);
      const parent = placements.get("i4")!;
      // Drag one card on top of another (intentional) and pin one right where children would go.
      placements.set("i17", { ...placements.get("i17")!, x: placements.get("i18")!.x! + 8, y: placements.get("i18")!.y });
      placements.set("i12", { ...placements.get("i12")!, x: parent.x! + parent.width! + 96, y: parent.y, pinned: true });
      const before = structuredClone(placements);

      const { graph, ids } = appended(base);
      const sizes = bounds(graph);
      const result = engine.layout(input(graph, { placements, measuredBounds: sizes, movableIds: new Set(graph.nodes.map((n) => n.id)) }));

      expect([...result.positions.keys()].sort()).toEqual(ids);
      expect(result.movedIds).toEqual(ids);
      expect(placements).toEqual(before);
      const fixed = [...placements].map(([id, p]) => ({ id, x: p.x!, y: p.y!, width: p.width!, height: p.height! }));
      expect(() => assertZeroOverlap(boxesOf(result.positions, sizes), fixed)).not.toThrow();
      expect(overlapPairs(fixed.filter((b) => b.id === "i17" || b.id === "i18"))).toHaveLength(1);
    });
  }

  it("AC2: new children land forward of, and near, their parent", () => {
    const base = representative();
    const placements = settled(base);
    const extra = buildGraph([["child", "evidence", "新分支", base.nodes[0]!.domain]], []);
    const graph: Graph = {
      nodes: [...base.nodes, ...extra.nodes],
      edges: [...base.edges, { ...base.edges[0]!, id: "new", sourceId: "i9", targetId: "child" }],
    };
    const { positions } = layoutEngine.layout(input(graph, { placements, movableIds: new Set(["child"]) }));
    const parent = placements.get("i9")!;
    const child = positions.get("child")!;
    expect(child.x).toBeGreaterThanOrEqual(parent.x! + parent.width! + MARGIN);
    expect(Math.hypot(child.x - parent.x!, child.y - parent.y!)).toBeLessThan(600);
  });

  it("AC2: a parent enclosed by a ring of pinned cards still gets a finite, clear slot", () => {
    const graph = buildGraph(
      [
        ["hub", "question", "被围住的节点", "d"],
        ...Array.from({ length: 6 }, (_, i): [string, "evidence", string, string] => [`new${i}`, "evidence", `新增 ${i}`, "d"]),
      ],
      Array.from({ length: 6 }, (_, i): [string, string] => ["hub", `new${i}`]),
    );
    const sizes = bounds(graph);
    const placements = new Map<string, NodePlacement>([["hub", { x: 0, y: 0, width: 200, height: 80, pinned: true }]]);
    // Solid walls of pinned cards for ~2000px around the hub, leaving no gap big enough for a card.
    let wall = 0;
    for (let x = -2000; x <= 2000; x += 270) {
      for (let y = -1000; y <= 1000; y += 108) {
        if (x < 300 && x + 260 > -100 && y < 180 && y + 100 > -100) continue;
        placements.set(`wall${wall++}`, { x, y, width: 260, height: 100, pinned: true });
      }
    }
    const measured = new Map(sizes);
    const result = layoutEngine.layout(input(graph, { placements, measuredBounds: measured, movableIds: new Set(graph.nodes.map((n) => n.id)) }));
    expect(result.positions.size).toBe(6);
    const fixed = [...placements].map(([id, p]) => ({ id, x: p.x!, y: p.y!, width: p.width!, height: p.height! }));
    expect(() => assertZeroOverlap(boxesOf(result.positions, sizes), fixed)).not.toThrow();
  });

  it("AC2: saved envelopes, not fresh measurements, bound fixed cards", () => {
    const graph = buildGraph(
      [
        ["a", "question", "a", "d"],
        ["b", "finding", "b", "d"],
      ],
      [["a", "b"]],
    );
    const placements = new Map<string, NodePlacement>([
      ["a", { x: 0, y: 0, width: 600, height: 400, pinned: false }],
      ["b", { x: null, y: null, pinned: false }],
    ]);
    const sizes = new Map<string, NodeBounds>([
      ["a", { width: 10, height: 10 }],
      ["b", { width: 160, height: 60 }],
    ]);
    const { positions } = layoutEngine.layout(input(graph, { placements, measuredBounds: sizes, movableIds: new Set(["b"]) }));
    expect(positions.get("b")!.x).toBeGreaterThanOrEqual(616);
  });

  it("AC2: an unavailable measurement leaves the whole cohort pending", () => {
    const graph = representative();
    const sizes = bounds(graph);
    sizes.delete("i3");
    expect(() => layoutEngine.layout(input(graph, { measuredBounds: sizes }))).toThrow(MissingMeasurementError);

    const placements = settled(graph);
    placements.set("i1", { x: 0, y: 0, pinned: false });
    sizes.delete("i1");
    expect(() => layoutEngine.layout(input(graph, { placements, measuredBounds: sizes, movableIds: new Set() }))).toThrow(MissingMeasurementError);
  });

  it("AC2: non-finite geometry is rejected before anything is placed", () => {
    const graph = compactSingleDomain();
    const placements = unplaced(graph);
    placements.set("c1", { x: Number.NaN, y: 0, width: 100, height: 100, pinned: true });
    expect(() => layoutEngine.layout(input(graph, { placements }))).toThrow(LayoutInvariantError);
  });
});

describe("AC3: explicit re-layout and degenerate topologies", () => {
  for (const engine of engines) {
    it(`AC3: tidy_full holds pinned cards and never places over them (${engine.name})`, () => {
      const graph = representative();
      const placements = settled(graph, engine);
      for (const id of ["i4", "p2", "w1"]) placements.set(id, { ...placements.get(id)!, pinned: true });
      const sizes = bounds(graph);
      const result = engine.layout(input(graph, { placements, measuredBounds: sizes, mode: "tidy_full" }));
      for (const id of ["i4", "p2", "w1"]) {
        expect(result.positions.has(id)).toBe(false);
        expect(result.movedIds).not.toContain(id);
      }
      const fixed = ["i4", "p2", "w1"].map((id) => ({ id, ...(placements.get(id) as Point), ...sizes.get(id)! }));
      expect(() => assertZeroOverlap(boxesOf(result.positions, sizes), fixed)).not.toThrow();
    });
  }

  it("AC3: tidy_branch moves only the branch cohort", () => {
    const graph = representative();
    const placements = settled(graph);
    const branch = new Set(["i2", "i10", "i11"]);
    placements.set("i11", { ...placements.get("i11")!, x: 40000, y: 40000 });
    const sizes = bounds(graph);
    const result = layoutEngine.layout(
      input(graph, { placements, measuredBounds: sizes, movableIds: branch, mode: "tidy_branch", branchRootId: "i2" }),
    );
    expect([...result.positions.keys()].sort()).toEqual([...branch].sort());
    expect(result.positions.get("i11")!.x).toBeLessThan(10000);
    const fixed = [...placements]
      .filter(([id]) => !branch.has(id))
      .map(([id, p]) => ({ id, x: p.x!, y: p.y!, width: p.width!, height: p.height! }));
    expect(() => assertZeroOverlap(boxesOf(result.positions, sizes), fixed)).not.toThrow();
  });

  it("AC3: a local tidy keeps its root in place and ignores long cross-links", () => {
    const graph = buildGraph(
      [
        ["far", "question", "另一个领域", "other"],
        ["root", "question", "本地分支根", "here"],
        ["leaf", "evidence", "leaf", "here"],
      ],
      [
        ["root", "leaf"],
        ["far", "root", "requires"],
      ],
    );
    const placements = new Map<string, NodePlacement>([
      ["far", { x: 20000, y: 20000, width: 200, height: 80, pinned: false }],
      ["root", { x: 400, y: 800, width: 200, height: 80, pinned: false }],
      ["leaf", { x: -900, y: 100, width: 200, height: 80, pinned: false }],
    ]);
    const local = layoutEngine.layout(
      input(graph, { placements, movableIds: new Set(["root", "leaf"]), mode: "tidy_branch", branchRootId: "root" }),
    );
    expect(local.positions.get("root")).toEqual({ x: 400, y: 800 });
    expect(local.positions.get("leaf")!.x).toBeGreaterThan(400);
    expect(local.movedIds).toEqual(["leaf"]);
  });

  it("AC3: pure cycles, self-loops, disconnected nodes and dangling edges stay finite", () => {
    const graph = buildGraph(
      [
        ["a", "question", "a", "d"],
        ["b", "hypothesis", "b", "d"],
        ["c", "evidence", "c", "d"],
        ["alone", "finding", "alone", ""],
        ["self", "finding", "self", "d"],
      ],
      [
        ["a", "b"],
        ["b", "c"],
        ["c", "a"],
        ["self", "self"],
        ["a", "ghost"],
      ],
    );
    for (const engine of engines) {
      const { positions } = engine.layout(input(graph));
      expect(positions.size).toBe(5);
      expectValid(positions, bounds(graph));
    }
    expect(analyzeTopology(graph).backEdgeIds.size).toBe(2);
  });

  it("AC3: a 5,000-node chain does not overflow the stack", () => {
    const graph = buildGraph(
      Array.from({ length: 5000 }, (_, i) => [`k${i}`, "evidence", "链", "d"]),
      Array.from({ length: 4999 }, (_, i): [string, string] => [`k${i}`, `k${i + 1}`]),
    );
    const { positions } = layoutEngine.layout(input(graph));
    expect(positions.size).toBe(5000);
  });

  it("AC3: 1,000 isolated nodes pack into a block instead of a single column", () => {
    const graph = buildGraph(
      Array.from({ length: 1000 }, (_, i) => [`k${i}`, "evidence", `孤立节点 ${i}`, "d"]),
      [],
    );
    const { positions } = layoutEngine.layout(input(graph));
    expectValid(positions, bounds(graph));
    const xs = [...positions.values()].map((p) => p.x);
    const ys = [...positions.values()].map((p) => p.y);
    const aspect = (Math.max(...xs) - Math.min(...xs)) / (Math.max(...ys) - Math.min(...ys));
    expect(aspect).toBeGreaterThan(0.5);
    expect(aspect).toBeLessThan(4);
  });
});

describe("AC4: determinism and the batch resolver", () => {
  for (const engine of engines) {
    it(`AC4: identical inputs in any array order give identical coordinates (${engine.name})`, () => {
      const graph = extended();
      const reversed: Graph = { nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() };
      const a = engine.layout(input(graph));
      const b = engine.layout(input(graph));
      const c = engine.layout(input(reversed));
      expect(b).toEqual(a);
      expect(Object.fromEntries(c.positions)).toEqual(Object.fromEntries(a.positions));
      expect(c.movedIds).toEqual(a.movedIds);
    });
  }

  it("AC4: 1,050 nodes settle without overlap", () => {
    const graph = scaleGraph();
    const { positions } = layoutEngine.layout(input(graph));
    expect(positions.size).toBe(1050);
    expectValid(positions, bounds(graph));
  });

  it("AC4: heavily piled targets still terminate with zero overlap", () => {
    const cohort = Array.from({ length: 300 }, (_, i) => ({
      id: `m${i}`,
      width: 156 + (i % 5) * 29,
      height: 60 + (i % 4) * 20,
      target: { x: 0, y: 0 },
      rank: i % 3,
    }));
    const fixed = [{ id: "pin", x: -50, y: -50, width: 300, height: 200 }];
    const a = resolveOverlaps(cohort, fixed);
    expect(a.passes).toBeLessThanOrEqual(64);
    expect(overlapPairs([...boxesOf(a.positions, new Map(cohort.map((m) => [m.id, m]))), ...fixed], MARGIN)).toEqual([]);
    expect(resolveOverlaps([...cohort].reverse(), fixed).positions).toEqual(a.positions);
    // Two 300-card resolutions; a loaded CI machine running the whole suite needs more than the 5 s default.
  }, 60_000);

  it("AC4: ring placement finds the nearest free grid slot", () => {
    // Seeded linear congruential generator: reproducible obstacle fields.
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    for (let trial = 0; trial < 40; trial++) {
      const obstacles = Array.from({ length: 1 + next(7) }, (_, i) => ({
        id: `o${i}`,
        x: next(121) - 80,
        y: next(121) - 80,
        width: 8 + next(48),
        height: 8 + next(48),
      }));
      const size = { width: 8 + next(32), height: 8 + next(32) };
      const found = nearestFreeSlot({ x: 0, y: 0 }, size, new BoxIndex(obstacles));
      const free = (x: number, y: number) => obstacles.every((o) => !collides({ id: "probe", x, y, ...size }, o));
      expect(free(found.x, found.y)).toBe(true);
      let best = Infinity;
      for (let x = -240; x <= 240; x += 4) for (let y = -240; y <= 240; y += 4) if (free(x, y)) best = Math.min(best, Math.max(Math.abs(x), Math.abs(y)));
      expect(Math.max(Math.abs(found.x), Math.abs(found.y))).toBe(best);
    }
  });

  it("AC4: layout code uses no randomness or UI/runtime dependencies", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
    for (const file of files("src/layout")) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/Math\.random|Date\.now|performance\.now/);
      for (const [, from] of source.matchAll(/from\s+"([^"]+)"/g)) {
        expect(from!.startsWith("./") || from === "../domain/types", `${file} imports ${from}`).toBe(true);
      }
    }
    for (const file of files("web")) expect(readFileSync(file, "utf8"), file).not.toMatch(/Math\.random/);
  });
});
