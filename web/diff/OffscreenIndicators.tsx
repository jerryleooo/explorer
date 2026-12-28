import { useStore as useFlowStore } from "@xyflow/react";
import type { DiffRegion } from "../../src/domain/diffRegions";
import { useMessages } from "../messages";
import { offscreenIndicators, type Point, type Visibility } from "../../src/domain/diffVisibility";

/** Pointers at the canvas edge towards changes that are drawn but out of view. */
export function OffscreenIndicators(props: {
  regions: DiffRegion[];
  visibility: Map<string, Visibility>;
  locations: Map<string, string[]>;
  positions: Map<string, Point>;
  onJump: (region: DiffRegion) => void;
}) {
  const m = useMessages();
  const [tx, ty, zoom] = useFlowStore((s) => s.transform);
  const width = useFlowStore((s) => s.width);
  const height = useFlowStore((s) => s.height);
  if (!width || !height) return null;
  const viewport = { x: -tx / zoom, y: -ty / zoom, width: width / zoom, height: height / zoom };
  const indicators = offscreenIndicators(props.regions, props.visibility, props.locations, props.positions, viewport, { width, height }, 56);
  return (
    <>
      {indicators.map((indicator) => {
        const region = props.regions.find((r) => r.id === indicator.regionId)!;
        return (
          <button
            key={indicator.regionId}
            type="button"
            className="offscreen-indicator nopan nodrag"
            data-region-id={indicator.regionId}
            style={{ left: indicator.left, top: indicator.top }}
            onClick={() => props.onJump(region)}
          >
            <span aria-hidden="true" style={{ display: "inline-block", transform: `rotate(${indicator.angle}rad)` }}>➤</span>{" "}
            {indicator.count}{" "}
            <span className="offscreen-name">{region.anchorTitle}</span>
            <span className="sr-only">{m.offscreenChange(indicator.count)}</span>
          </button>
        );
      })}
    </>
  );
}
