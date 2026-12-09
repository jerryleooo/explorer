import type { BranchLayout } from "./branch";
import { directionalSpine } from "./directionalSpine";
import { assertUsableBox, compareIds } from "./geometry";
import { planTargets } from "./plan";
import { resolveOverlaps, type Movable } from "./resolve";
import { analyzeTopology } from "./topology";
import { MissingMeasurementError, type Box, type LayoutEngine, type LayoutInput, type NodeBounds, type Point } from "./types";

export function createLayoutEngine(branchLayout: BranchLayout): LayoutEngine {
  return {
    name: branchLayout.name,
    layout(input: LayoutInput) {
      const { graph, placements, measuredBounds, movableIds, mode } = input;
      const analysis = analyzeTopology(graph);

      const isMovable = (id: string) => {
        const placement = placements.get(id);
        if (!movableIds.has(id) || !analysis.nodes.has(id) || placement?.pinned) return false;
        // Settled coordinates are only ever changed by an explicit Tidy (invariant I1).
        return mode !== "incremental" || placement?.x == null || placement.y == null;
      };

      const missing: string[] = [];
      const movable = new Map<string, NodeBounds>();
      for (const id of analysis.order) {
        if (!isMovable(id)) continue;
        const bounds = measuredBounds.get(id);
        if (bounds) {
          assertUsableBox({ id, x: 0, y: 0, width: bounds.width, height: bounds.height });
          movable.set(id, { width: bounds.width, height: bounds.height });
        } else missing.push(id);
      }

      const fixed = new Map<string, Box>();
      const previous = new Map<string, Point>();
      for (const [id, p] of [...placements].sort(([a], [b]) => compareIds(a, b))) {
        if (p.x == null || p.y == null) continue;
        if (movable.has(id)) {
          previous.set(id, { x: p.x, y: p.y });
          continue;
        }
        if (isMovable(id)) continue; // already reported as missing
        const width = p.width ?? measuredBounds.get(id)?.width;
        const height = p.height ?? measuredBounds.get(id)?.height;
        if (width == null || height == null) {
          missing.push(id);
          continue;
        }
        const box = { id, x: p.x, y: p.y, width, height };
        assertUsableBox(box);
        fixed.set(id, box);
      }
      if (missing.length > 0) throw new MissingMeasurementError(missing);

      const targets = planTargets({
        analysis,
        layout: branchLayout,
        mode,
        movable,
        fixed,
        previous,
        branchRootId: input.branchRootId,
      });
      const cohort: Movable[] = [...movable].map(([id, bounds]) => ({
        id,
        ...bounds,
        target: targets.get(id)!,
        rank: analysis.rank.get(id)!,
      }));
      const { positions } = resolveOverlaps(cohort, [...fixed.values()]);
      const movedIds = [...positions]
        .filter(([id, p]) => previous.get(id)?.x !== p.x || previous.get(id)?.y !== p.y)
        .map(([id]) => id)
        .sort(compareIds);
      return { positions, movedIds, spineEdgeIds: analysis.spineEdgeIds };
    },
  };
}

/** The shipped engine: candidate A won the §4.1 comparison (see the benchmark). */
export const layoutEngine: LayoutEngine = createLayoutEngine(directionalSpine);
