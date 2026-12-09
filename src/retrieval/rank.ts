import type { EdgeType } from "../domain/types";
import { compareBytes } from "./tokenize";
import { BASE_FIELD_WEIGHT, type PostingField } from "./postings";
import type { RetrievalPurpose } from "./types";

/** One comparator for the whole service (§3.3): score descending, then node ID by UTF-8 byte order. */
export function compareRank(a: { score: number; nodeId: string }, b: { score: number; nodeId: string }): number {
  return b.score - a.score || compareBytes(a.nodeId, b.nodeId);
}

/** The cursor keeps items strictly after `after` in `compareRank` order. */
export function afterCursor(item: { score: number; nodeId: string }, after: { score: number; nodeId: string }): boolean {
  return compareRank(item, after) > 0;
}

export function fieldWeight(purpose: RetrievalPurpose, field: PostingField): number {
  if (purpose === "qa" && (field === "body" || field === "quote")) return 3;
  if (purpose === "patch_matching" && field === "title") return 10;
  if (purpose === "patch_matching" && field === "domain") return 4;
  return BASE_FIELD_WEIGHT[field];
}

export const FOCUS_SCORE = 1000;
export const OPEN_FRONTIER_BONUS = 50;

export const EDGE_WEIGHT: Record<EdgeType, number> = {
  contradicts: 80,
  supports: 70,
  requires: 60,
  blocked_by: 60,
  derived_from: 60,
  led_to: 50,
  similar_to: 30,
};

/** Priority when a fanout cut has to choose between edge types. */
export const EDGE_PRIORITY: EdgeType[] = ["contradicts", "supports", "requires", "blocked_by", "derived_from", "led_to", "similar_to"];

export function neighbourContribution(parentScore: number, type: EdgeType, hop: number): number {
  return Math.floor((parentScore * EDGE_WEIGHT[type]) / (100 * 2 ** hop));
}

export function compareEdgeOrder(a: { type: EdgeType; id: string }, b: { type: EdgeType; id: string }): number {
  return EDGE_PRIORITY.indexOf(a.type) - EDGE_PRIORITY.indexOf(b.type) || compareBytes(a.id, b.id);
}

export type Cursor = { v: 2; seq: number; revisionId: string; queryHash: string; after: { score: number; nodeId: string } };

export function encodeCursor(c: Cursor): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(c)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(raw: string): Cursor | null {
  try {
    const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const c = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)))) as Cursor;
    if (c?.v !== 2 || !Number.isInteger(c.seq) || typeof c.revisionId !== "string" || typeof c.queryHash !== "string") return null;
    if (!c.after || !Number.isInteger(c.after.score) || typeof c.after.nodeId !== "string") return null;
    return c;
  } catch {
    return null;
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stable JSON: object keys sorted, undefined dropped. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
