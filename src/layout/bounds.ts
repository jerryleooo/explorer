import type { ExplorationNode } from "../domain/types";
import type { NodeBounds, SemanticZoomLevel } from "./types";

export const NODE_MIN_WIDTH = 156;
export const NODE_MAX_WIDTH = 272;
export const NODE_PADDING_X = 28;
export const NODE_PADDING_Y = 20;
export const COLLISION_PADDING = 16;

/**
 * Estimates visual grapheme width in "em units" (1.0 ≈ full-width CJK ideograph,
 * 0.56 ≈ Latin letter, 0.32 ≈ narrow punctuation/space). Deterministic & pure.
 */
export function estimateTextUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x3000 && code <= 0x303f)
    ) {
      units += 1.02;
    } else if (ch === " " || ch === "." || ch === "," || ch === ":" || ch === ";" || ch === "i" || ch === "l" || ch === "I") {
      units += 0.34;
    } else if (code >= 0x41 && code <= 0x5a) {
      units += 0.66;
    } else {
      units += 0.56;
    }
  }
  return units;
}

/**
 * Deterministic, CJK/Latin-aware pre-paint bounding box estimator for a node.
 * Ensures unclipped wrapping across 1–4 lines without uniform 240x92 monotony.
 */
export function estimateNodeBounds(
  node: Pick<ExplorationNode, "title" | "type" | "frontier" | "status" | "stopNote">,
  level: SemanticZoomLevel = "L3_branch",
): NodeBounds {
  if (level === "L1_global") {
    return { width: 256, height: 112 };
  }
  if (level === "L2_cluster") {
    return { width: 224, height: 84 };
  }

  const fontSize = node.type === "question" ? 13.5 : 13;
  const lineHeight = 19;
  const titleUnits = estimateTextUnits(node.title.trim() || "Untitled");
  const rawTitlePx = titleUnits * fontSize;

  // Choose content-aware width within [NODE_MIN_WIDTH, NODE_MAX_WIDTH].
  // Short claims stay compact; longer claims widen up to 272px before wrapping.
  const roleBonus = node.type === "question" || node.frontier ? 16 : 0;
  const targetWidth = Math.max(NODE_MIN_WIDTH, Math.min(NODE_MAX_WIDTH, Math.ceil((rawTitlePx + NODE_PADDING_X + roleBonus) / 8) * 8));
  const innerWidth = Math.max(100, targetWidth - NODE_PADDING_X);
  const estimatedLines = Math.max(1, Math.min(5, Math.ceil((rawTitlePx * 1.08) / innerWidth)));

  // Header micro-row (18px) + title lines + optional L4 detail rows
  let height = NODE_PADDING_Y + 18 + estimatedLines * lineHeight;
  if (level === "L4_detail") {
    if (node.frontier?.nextAction) height += 20;
    if (node.frontier?.blockedBy) height += 18;
    if (node.status !== "open" && node.stopNote) height += 18;
  }

  return {
    width: Math.round(targetWidth / 4) * 4,
    height: Math.round(Math.max(56, height) / 4) * 4,
  };
}

export function resolveBounds(
  node: ExplorationNode,
  measuredBounds?: ReadonlyMap<string, NodeBounds>,
  level: SemanticZoomLevel = "L3_branch",
): NodeBounds {
  const m = measuredBounds?.get(node.id);
  if (m && Number.isFinite(m.width) && Number.isFinite(m.height) && m.width > 0 && m.height > 0) {
    return { width: Math.ceil(m.width), height: Math.ceil(m.height) };
  }
  return estimateNodeBounds(node, level);
}
