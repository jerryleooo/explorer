import type { AnchorSel, AttributionSel, NodeMatch, ValueMatch } from "./caseSchema";
import { deepEqual } from "../domain/diff";
import type { ClaimAttribution, ExplorationNode } from "../domain/types";

/** NFC, case-folded, whitespace-collapsed (spec §3.3 `NodeMatch`). Never a similarity score. */
export function normalizeTitle(s: string): string {
  return s.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();
}

const regexCache = new Map<string, RegExp>();
function regexOf(src: string): RegExp {
  let re = regexCache.get(src);
  if (!re) {
    re = new RegExp(src, "u");
    regexCache.set(src, re);
  }
  return re;
}

export function nodeMatches(match: NodeMatch, node: Pick<ExplorationNode, "type" | "title" | "domain">): boolean {
  if (match.type && node.type !== match.type) return false;
  if (match.domain !== undefined && node.domain !== match.domain) return false;
  const title = normalizeTitle(node.title);
  if (match.titles && !match.titles.some((t) => normalizeTitle(t) === title)) return false;
  if (match.titleRegex && !regexOf(match.titleRegex).test(title)) return false;
  return true;
}

/** Subset-equal for objects (every expected key equal), exact otherwise. */
export function subsetEqual(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === "object" && !Array.isArray(expected)) {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected as Record<string, unknown>).every(([k, v]) => subsetEqual((actual as Record<string, unknown>)[k], v));
  }
  return deepEqual(actual, expected);
}

export function valueMatches(match: ValueMatch, before: unknown, after: unknown): boolean {
  if (match === "any") return true;
  if ("equals" in match) return subsetEqual(after, match.equals);
  if ("oneOf" in match) return match.oneOf.some((v) => subsetEqual(after, v));
  return deepEqual(before, match.changedFrom) && !deepEqual(before, after);
}

export function anchorMatches(sel: AnchorSel, resolved: { sourceId: string }, a: { source: string; lineStart: number | null; lineEnd: number | null }): boolean {
  if (a.source !== resolved.sourceId || a.lineStart === null || a.lineEnd === null) return false;
  if (sel.match === "exact") return a.lineStart === sel.lineStart && a.lineEnd === sel.lineEnd;
  return a.lineStart <= sel.lineEnd && a.lineEnd >= sel.lineStart;
}

export function attributionMatches(sel: AttributionSel, a: ClaimAttribution): boolean {
  const origins = Array.isArray(sel.origin) ? sel.origin : [sel.origin];
  if (!origins.includes(a.origin)) return false;
  if (sel.speaker !== undefined && (sel.speaker ?? null) !== (a.speaker ?? null)) return false;
  return true;
}
