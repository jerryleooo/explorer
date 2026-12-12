/**
 * What `Landing` does at `/?intent=capture` (#95 E2), as a pure function so the rule is unit-tested: wait for the graph (or its
 * failure), then go Home with `focus: "agent-code"`, or (after #61 S4, with at least one node) to `/map?intent=capture` on the From an agent tab. A failed load resolves the same way, because approving a device request
 * needs no graph. Other URLs are plain Home.
 */
export type LandingResolution = "home" | "loading" | "home-focus-code" | "map-capture-agent";

export function resolveLanding(input: { intent: string | null | undefined; graphLoaded: boolean; graphError: string | null; nodeCount?: number }): LandingResolution {
  if (input.intent !== "capture") return "home";
  if (!input.graphLoaded && !input.graphError) return "loading";
  // #61 S4: a workspace that already has nodes opens Capture → From an agent on the map; empty or failed loads stay on Home.
  if (input.graphLoaded && (input.nodeCount ?? 0) > 0) return "map-capture-agent";
  return "home-focus-code";
}
