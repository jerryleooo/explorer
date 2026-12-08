/**
 * §4.1 selection gate: current Dagre LR vs candidate A vs candidate B on the same fixtures.
 * `pnpm vitest run tests/layoutBenchmark.test.ts` prints the table; BENCH_OUT=<file> also saves it.
 */
import { writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";
import dagre from "@dagrejs/dagre";
import { describe, expect, it } from "vitest";
import type { Graph } from "../src/domain/types";
import {
  MARGIN,
  analyzeTopology,
  createLayoutEngine,
  directionalSpine,
  estimateNodeBounds,
  radialSector,
  type Box,
  type LayoutInput,
  type NodePlacement,
  type Point,
} from "../src/layout";
import { SPINE_9, buildGraph, extended, representative, scaleGraph } from "./fixtures/bilingualExplorationFixtures";
import { edgeCrossings, forwardShare, meanEdgeLength, overlapPairs } from "./layoutMetrics";

const engines = { "A spine+fan": createLayoutEngine(directionalSpine), "B radial": createLayoutEngine(radialSector) };

/** The layout GraphCanvas runs today: global Dagre LR over uniform 240x92 boxes. */
function currentDagre(graph: Graph): Map<string, Point> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 28, ranksep: 90 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of graph.nodes) g.setNode(n.id, { width: 240, height: 92 });
  for (const e of graph.edges) g.setEdge(e.sourceId, e.targetId);
  dagre.layout(g);
  return new Map(graph.nodes.map((n) => [n.id, { x: g.node(n.id).x - 120, y: g.node(n.id).y - 46 }]));
}

const input = (graph: Graph, placements?: Map<string, NodePlacement>): LayoutInput => ({
  graph,
  placements: placements ?? new Map(),
  measuredBounds: new Map(graph.nodes.map((n) => [n.id, estimateNodeBounds(n)])),
  movableIds: new Set(graph.nodes.map((n) => n.id)),
  mode: "incremental",
});

const toBoxes = (graph: Graph, positions: ReadonlyMap<string, Point>) =>
  new Map<string, Box>(graph.nodes.map((n) => [n.id, { id: n.id, ...positions.get(n.id)!, ...estimateNodeBounds(n) }]));

function appendTwelve(base: Graph): Graph {
  const extra = buildGraph(
    Array.from({ length: 12 }, (_, i) => [`new${i}`, "evidence", `追加的证据 follow-up evidence ${i}`, base.nodes[0]!.domain]),
    [],
  );
  return {
    nodes: [...base.nodes, ...extra.nodes.map((n) => ({ ...n, createdAt: "2026-02-01T00:00:00.000Z" }))],
    edges: [...base.edges, ...extra.nodes.map((n, i) => ({ ...base.edges[0]!, id: `new-edge-${i}`, sourceId: base.nodes[i % 6]!.id, targetId: n.id }))],
  };
}

/** Settled cards that end up somewhere else after twelve nodes are appended. */
function displaced(name: string, base: Graph, before: ReadonlyMap<string, Point>): { moved: number; mean: number } {
  const next = appendTwelve(base);
  let after: ReadonlyMap<string, Point>;
  if (name === "current Dagre") after = currentDagre(next);
  else {
    const placements = new Map<string, NodePlacement>(
      base.nodes.map((n) => [n.id, { ...before.get(n.id)!, ...estimateNodeBounds(n), pinned: false }]),
    );
    const result = engines[name as keyof typeof engines].layout(input(next, placements));
    after = new Map([...before, ...result.positions]);
  }
  const shifts = base.nodes.map((n) => Math.hypot(after.get(n.id)!.x - before.get(n.id)!.x, after.get(n.id)!.y - before.get(n.id)!.y));
  const moved = shifts.filter((d) => d > 0);
  return { moved: moved.length, mean: moved.length ? Math.round(moved.reduce((a, b) => a + b, 0) / moved.length) : 0 };
}

const run = (name: string, graph: Graph): Map<string, Point> =>
  name === "current Dagre" ? currentDagre(graph) : engines[name as keyof typeof engines].layout(input(graph)).positions;

describe("AC4: layout candidate benchmark", () => {
  const rows: Array<Record<string, string | number>> = [];
  const fixtures = { "42": representative(), "120": extended(), "1050": scaleGraph() };

  for (const [size, graph] of Object.entries(fixtures)) {
    for (const name of ["current Dagre", ...Object.keys(engines)]) {
      it(`AC4: measures ${name} on ${size} nodes`, () => {
        // Median of three runs; the first also checks determinism against the others.
        const times: number[] = [];
        let positions = new Map<string, Point>();
        for (let i = 0; i < 3; i++) {
          const start = performance.now();
          const next = run(name, graph);
          times.push(performance.now() - start);
          if (i > 0) expect(next).toEqual(positions);
          positions = next;
        }
        const boxes = toBoxes(graph, positions);
        const list = [...boxes.values()];
        const { spineEdgeIds } = analyzeTopology(graph);
        const width = Math.max(...list.map((b) => b.x + b.width)) - Math.min(...list.map((b) => b.x));
        const height = Math.max(...list.map((b) => b.y + b.height)) - Math.min(...list.map((b) => b.y));
        const shift = displaced(name, graph, positions);
        rows.push({
          nodes: size,
          layout: name,
          overlaps: overlapPairs(list).length,
          "<16px": overlapPairs(list, MARGIN).length,
          moved: shift.moved,
          "mean shift px": shift.mean,
          crossings: edgeCrossings(graph, boxes),
          "spine forward": `${Math.round(forwardShare(graph, spineEdgeIds, boxes) * 100)}%`,
          "9-level steps forward":
            size === "1050"
              ? "-"
              : `${SPINE_9.slice(1).filter((id, i) => boxes.get(id)!.x > boxes.get(SPINE_9[i]!)!.x).length}/8`,
          "mean edge px": meanEdgeLength(graph, boxes),
          bbox: `${Math.round(width)}x${Math.round(height)}`,
          ms: Math.round(times.sort((a, b) => a - b)[1]!),
        });
        if (name !== "current Dagre") {
          expect(overlapPairs(list, MARGIN)).toEqual([]);
          expect(shift.moved).toBe(0);
        }
      });
    }
  }

  it("AC4: reports the comparison", () => {
    const columns = Object.keys(rows[0]!);
    const table = [
      `${platform()} ${release()}, ${cpus()[0]!.model}, node ${process.version}`,
      "",
      `| ${columns.join(" | ")} |`,
      `| ${columns.map(() => "---").join(" | ")} |`,
      ...rows.map((r) => `| ${columns.map((c) => r[c]).join(" | ")} |`),
    ].join("\n");
    console.log(table);
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${table}\n`);
    const chosen = rows.filter((r) => r.layout === "A spine+fan");
    expect(chosen.every((r) => r["spine forward"] === "100%")).toBe(true);
  });
});
