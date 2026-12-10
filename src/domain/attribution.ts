import type { ClaimAttribution, ClaimBasis, ClaimOrigin, ExplorationNode, GenerationType, GraphEvent, MergeConflictConfirmation, PerspectiveView, SourceOrigin } from "./types";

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

/** How a perspective reads in a confirmation: "External · Analyst (SemiAnalysis)" or "My thinking". */
export function formatPerspective(view: PerspectiveView): string {
  const base = CLAIM_ORIGIN_LABEL[view.origin];
  return view.speaker ? `${base} · ${view.speaker}` : base;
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

/** Evidence strings the structural importer emits when a line has no speaker cue (kept in sync with migration 0006). */
export const STRUCTURAL_EVIDENCE = [
  "Inherited from personal source",
  "Inherited from external source",
  "Quoted line in external source",
  "Unattributed blockquote",
] as const;

export const RECLASSIFIED_SUFFIX = "; source reclassified by you";

/**
 * Which basis a writer may assert for a given generation type. The importer's own marker is only honoured when it
 * is consistent with who wrote the node, so model output or API input can never claim to be `source`.
 */
export function allowedClaimBasis(generationType: GenerationType, requested: ClaimBasis | undefined): ClaimBasis | undefined {
  switch (generationType) {
    case "import":
      return requested === "source" || requested === "content" ? requested : undefined;
    case "ai_extracted":
    case "ai_transformed":
      return requested === "model" ? "model" : undefined;
    case "ai_generated":
      return requested === "generated" ? "generated" : undefined;
    default:
      return undefined;
  }
}

/**
 * How a producer's claim attribution was determined (spec §5.1): only the structural importer marks `source` or
 * `content`; every model-produced node is `model` or `generated`, so a source reclassification never re-derives it.
 */
export function producerClaimBasis(generationType: GenerationType, marked: ClaimBasis | undefined): ClaimBasis | undefined {
  if (generationType === "import") return marked;
  return generationType === "ai_generated" ? "generated" : "model";
}

/** Attaches a basis to a sanitized attribution only when the writer may assert it. */
export function withClaimBasis(attribution: ClaimAttribution, generationType: GenerationType, requested: ClaimBasis | undefined): ClaimAttribution {
  const basis = allowedClaimBasis(generationType, requested);
  const { basis: _ignored, ...rest } = attribution;
  return basis ? { ...rest, basis } : rest;
}

/**
 * The single server-side rule (spec §5.3.1): an AI-generated claim can never be labelled the user's own thinking.
 * Returns the reason when violated, otherwise null.
 */
export function attributionViolation(
  generationType: GenerationType | null | undefined,
  attribution: Partial<Pick<ClaimAttribution, "origin">> | null | undefined,
): string | null {
  if (generationType === "ai_generated" && attribution?.origin === "personal") {
    return 'an AI-generated claim cannot be labelled "My thinking"; use "Make my own version" to write your own claim linked to it';
  }
  return null;
}

/**
 * What a node was originally extracted as, read from its audit trail: the value before the first human correction.
 * Null when the node was never corrected. Events are in chronological order.
 */
export function originallyExtractedAs(events: readonly GraphEvent[]): ClaimAttribution | null {
  for (const event of events) {
    if (event.entityType !== "node" || event.eventType !== "updated") continue;
    const before = (event.before as { claimAttribution?: ClaimAttribution } | null)?.claimAttribution;
    const after = (event.after as { claimAttribution?: ClaimAttribution } | null)?.claimAttribution;
    if (before && after?.basis === "human" && before.basis !== "human") return before;
  }
  return null;
}

/**
 * True when merging (or attaching) these two claims would blend different perspectives: both origins are known and
 * either differ (`mixed` against anything but `mixed` included) or both are `external` with distinct named speakers.
 */
export function attributionConflict(a: PerspectiveView, b: PerspectiveView): boolean {
  if (a.origin === "unknown" || b.origin === "unknown") return false;
  if (a.origin !== b.origin) return true;
  return a.origin === "external" && a.speaker != null && b.speaker != null && a.speaker !== b.speaker;
}

export function perspectiveOf(attribution: { origin: ClaimOrigin; speaker?: string | null }): PerspectiveView {
  return { origin: attribution.origin, speaker: attribution.speaker ?? null };
}

/** A confirmation authorizes exactly the pair, the op and the attributions the user was shown. */
export function confirmationMatches(
  confirmation: MergeConflictConfirmation | undefined,
  pair: { fromId: string; intoId: string; opId?: string; from: PerspectiveView; into: PerspectiveView },
): boolean {
  if (!confirmation) return false;
  if (confirmation.fromId !== pair.fromId || confirmation.intoId !== pair.intoId) return false;
  if ((confirmation.opId ?? null) !== (pair.opId ?? null)) return false;
  const same = (x: PerspectiveView, y: PerspectiveView) => x.origin === y.origin && (x.speaker ?? null) === (y.speaker ?? null);
  return same(confirmation.from, pair.from) && same(confirmation.into, pair.into);
}
