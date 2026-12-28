/**
 * What `Landing` does at `/?intent=capture` (#95 E2), as a pure function so the rule is unit-tested: wait for the graph (or its
 * failure), then go Home with `focus: "agent-code"`, or (after #61 S4, with at least one node) to `/map?intent=capture` on the From an agent tab. A failed load resolves the same way, because approving a device request
 * needs no graph. Other URLs are plain Home.
 *
 * #110 B3: with `capture=<id>` as well, it first resolves to "capture-lookup": the page fetches that capture and
 * `resolveCaptureLink` decides where the person lands. `capture=` without `intent=capture` is ignored.
 */
export type LandingResolution = "home" | "loading" | "home-focus-code" | "map-capture-agent" | "capture-lookup";

export function resolveLanding(input: { intent: string | null | undefined; graphLoaded: boolean; graphError: string | null; nodeCount?: number; captureId?: string | null }): LandingResolution {
  if (input.intent !== "capture") return "home";
  if (!input.graphLoaded && !input.graphError) return "loading";
  if (input.captureId) return "capture-lookup";
  // #61 S4: a workspace that already has nodes opens Capture → From an agent on the map; empty or failed loads stay on Home.
  if (input.graphLoaded && (input.nodeCount ?? 0) > 0) return "map-capture-agent";
  return "home-focus-code";
}

export interface CaptureLinkInput {
  id: string;
  status: "received" | "processing" | "ready" | "no_change" | "failed" | "discarded";
  proposal: { id: string; status: string; opCounts: { pending: number; conflict: number; accepted: number; rejected: number } } | null;
}

/** Where a capture link lands (#110 spec §8). `recent` = Capture → From an agent with that row highlighted; `home-card` = the Home first-memory card. */
export type CaptureLinkTarget = { kind: "diff"; proposalId: string } | { kind: "recent"; captureId: string } | { kind: "home-card"; captureId: string } | { kind: "map" };

export function resolveCaptureLink(capture: CaptureLinkInput, nodeCount: number): CaptureLinkTarget {
  const fallback: CaptureLinkTarget = nodeCount > 0 ? { kind: "recent", captureId: capture.id } : { kind: "home-card", captureId: capture.id };
  const p = capture.proposal;
  if (capture.status !== "ready" || !p) return fallback;
  if (p.status === "open" && p.opCounts.pending + p.opCounts.conflict > 0) return { kind: "diff", proposalId: p.id };
  if (p.opCounts.accepted > 0 || p.status === "accepted") return { kind: "map" };
  return fallback;
}
