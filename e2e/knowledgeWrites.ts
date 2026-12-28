/**
 * #61 §5: which non-GET `/api/` requests count as knowledge writes.
 *
 * Fail-closed: every non-GET request under `/api/` is a knowledge write unless it matches an exact method + route
 * pattern below. Each allowed entry names the issue that owns it. A new route is a knowledge write until someone adds it
 * here on purpose, by exact route, never by prefix.
 */
export interface AllowedWrite {
  method: string;
  /** Matches the whole pathname. */
  pattern: RegExp;
  owner: string;
}

export const PRESENTATION_WRITES: readonly AllowedWrite[] = [
  { method: "PATCH", pattern: /^\/api\/layout$/, owner: "#8 layout store" },
  { method: "PATCH", pattern: /^\/api\/nodes\/[^/]+\/layout$/, owner: "#8 layout store" },
];

export function isKnowledgeWrite(method: string, pathname: string): boolean {
  if (method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD" || method.toUpperCase() === "OPTIONS") return false;
  if (!pathname.startsWith("/api/")) return false;
  return !PRESENTATION_WRITES.some((a) => a.method === method.toUpperCase() && a.pattern.test(pathname));
}
