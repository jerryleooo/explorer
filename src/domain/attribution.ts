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
