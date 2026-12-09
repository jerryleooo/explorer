import type { ClaimAttribution, ClaimOrigin, ExplorationNode, SourceOrigin } from "./types";

export const SOURCE_ORIGIN_LABEL: Record<SourceOrigin, string> = {
  personal: "My thinking",
  external: "External material",
  mixed: "Mixed",
  unknown: "Unspecified (unknown)",
};

export const CLAIM_ORIGIN_LABEL: Record<ClaimOrigin, string> = {
  personal: "My thinking",
  external: "External",
  ai: "AI suggestion",
  mixed: "Mixed",
  unknown: "Unknown",
};

export function formatClaimAttribution(attr: ClaimAttribution): string {
  const base = CLAIM_ORIGIN_LABEL[attr.origin];
  return attr.speaker ? `${base} · ${attr.speaker}` : base;
}

export const PERSPECTIVE_BUCKETS = ["personal", "external", "ai", "other"] as const; // other = mixed | unknown
export type PerspectiveBucket = (typeof PERSPECTIVE_BUCKETS)[number];
/** The active perspective filter. `null` means no filter. */
export type PerspectiveFilter = ReadonlySet<PerspectiveBucket> | null;

export const PERSPECTIVE_LABEL: Record<PerspectiveBucket, string> = {
  personal: "My thinking",
  external: "External perspectives",
  ai: "AI suggestions",
  other: "Mixed / unknown",
};

/** Compact form for the map status line. */
export const PERSPECTIVE_SHORT_LABEL: Record<PerspectiveBucket, string> = {
  personal: "My thinking",
  external: "External",
  ai: "AI",
  other: "Mixed / unknown",
};

export const PERSPECTIVE_LEGEND: Record<PerspectiveBucket, string> = {
  personal: "Claims you hold yourself",
  external: "Claims from other people or publications",
  ai: "Claims an AI proposed",
  other: "Blended or unattributed claims",
};

export function perspectiveBucket(a: ClaimAttribution): PerspectiveBucket {
  return a.origin === "mixed" || a.origin === "unknown" ? "other" : a.origin;
}

export function sourcePerspectiveBucket(o: SourceOrigin): PerspectiveBucket {
  return o === "mixed" || o === "unknown" ? "other" : o;
}

export function matchesPerspective(a: ClaimAttribution, filter: PerspectiveFilter): boolean {
  return filter === null || filter.has(perspectiveBucket(a));
}

/** Reads the `?perspective=external,ai` URL value. Unknown values are ignored; nothing left means no filter. */
export function parsePerspectiveFilter(value: string | null): PerspectiveFilter {
  const requested = new Set((value ?? "").split(",").map((v) => v.trim()));
  const known = PERSPECTIVE_BUCKETS.filter((b) => requested.has(b));
  return known.length ? new Set(known) : null;
}

export function formatPerspectiveFilter(filter: PerspectiveFilter): string {
  return PERSPECTIVE_BUCKETS.filter((b) => filter?.has(b)).join(",");
}

export function togglePerspective(filter: PerspectiveFilter, bucket: PerspectiveBucket): PerspectiveFilter {
  const next = new Set(filter);
  if (!next.delete(bucket)) next.add(bucket);
  return next.size ? next : null;
}

export interface MergedAnchorNotice {
  heading: string;
  note: string;
}

/**
 * Returns disambiguation metadata whenever a node represents merged claims (across distinct
 * sources OR distinct anchors within the same source where `sourceRefs` deduplicates to 1).
 */
export function describeMergedAnchor(node: Pick<ExplorationNode, "provenance" | "sourceRefs">): MergedAnchorNotice | null {
  const mergedCount = node.provenance.mergedCount ?? 0;
  if (mergedCount <= 0 && node.sourceRefs.length <= 1) return null;
  const claimCount = mergedCount + 1;
  const note =
    node.sourceRefs.length > 1
      ? `Merged from ${node.sourceRefs.length} sources${mergedCount > 0 ? ` (${claimCount} claims)` : ""} · quote shows surviving anchor only; original anchors preserved in event history.`
      : `Merged from ${claimCount} claims in this source · quote shows surviving anchor only; original anchors preserved in event history.`;
  return { heading: "Primary source anchor", note };
}
