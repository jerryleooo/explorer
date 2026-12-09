/** Readability measures used to compare layout candidates (spec §4.1 selection gate). */
import type { Box, LayoutTopology, Point } from "../src/layout";

export function overlapPairs(boxes: readonly Box[], margin = 0): Array<[string, string]> {
  const sorted = [...boxes].sort((a, b) => a.x - b.x);
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      if (b.x >= a.x + a.width + margin) break;
      if (a.y < b.y + b.height + margin && b.y < a.y + a.height + margin) pairs.push([a.id, b.id]);
    }
  }
  return pairs;
}

const centre = (b: Box): Point => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const side = (p: Point, q: Point, r: Point) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}

/** Proper crossings between straight centre-to-centre segments of edges that share no endpoint. */
export function edgeCrossings(graph: LayoutTopology, boxes: ReadonlyMap<string, Box>): number {
  const segments = graph.edges.map((e) => ({ e, a: centre(boxes.get(e.sourceId)!), b: centre(boxes.get(e.targetId)!) }));
  let crossings = 0;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    for (let j = i + 1; j < segments.length; j++) {
      const t = segments[j]!;
      if ([t.e.sourceId, t.e.targetId].some((id) => id === s.e.sourceId || id === s.e.targetId)) continue;
      if (segmentsCross(s.a, s.b, t.a, t.b)) crossings++;
    }
  }
  return crossings;
}

/** Share of the given edges whose target reads to the right of its source. */
export function forwardShare(graph: LayoutTopology, edgeIds: ReadonlySet<string>, boxes: ReadonlyMap<string, Box>): number {
  const edges = graph.edges.filter((e) => edgeIds.has(e.id));
  const forward = edges.filter((e) => centre(boxes.get(e.targetId)!).x > centre(boxes.get(e.sourceId)!).x);
  return edges.length === 0 ? 1 : forward.length / edges.length;
}

export function meanEdgeLength(graph: LayoutTopology, boxes: ReadonlyMap<string, Box>): number {
  const total = graph.edges.reduce((sum, e) => {
    const a = centre(boxes.get(e.sourceId)!);
    const b = centre(boxes.get(e.targetId)!);
    return sum + Math.hypot(a.x - b.x, a.y - b.y);
  }, 0);
  return Math.round(total / graph.edges.length);
}
