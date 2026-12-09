import { sourceLines } from "../import/extraction";

/** Same cap as `src/import/extraction.ts` (`MAX_QUOTE`); #20 extracts one shared `quoteOfLines` from that rule. */
export const MAX_QUOTE = 600;
export const MAX_ANCHOR_LINES = 200;

/** The rule production extraction uses to build anchor quotes: cited lines joined with `\n`, trimmed, capped. */
export function quoteOfLines(lines: readonly string[]): string {
  return lines.join("\n").trim().slice(0, MAX_QUOTE);
}

export type AnchorCheck = { ok: true } | { ok: false; code: "ANCHOR_OUT_OF_RANGE" | "ANCHOR_QUOTE_MISMATCH" };

/** #21 §5.5 step 4: `1 ≤ lineStart ≤ lineEnd ≤ lineCount`, ≤ 200 lines, `quote = quoteOfLines(lines)`. */
export function checkAnchorExact(content: string, anchor: { lineStart: number; lineEnd: number; quote: string }): AnchorCheck {
  const lines = sourceLines(content);
  const { lineStart, lineEnd } = anchor;
  if (!Number.isInteger(lineStart) || !Number.isInteger(lineEnd) || lineStart < 1 || lineStart > lineEnd || lineEnd > lines.length) {
    return { ok: false, code: "ANCHOR_OUT_OF_RANGE" };
  }
  if (lineEnd - lineStart + 1 > MAX_ANCHOR_LINES) return { ok: false, code: "ANCHOR_OUT_OF_RANGE" };
  if (anchor.quote !== quoteOfLines(lines.slice(lineStart - 1, lineEnd))) return { ok: false, code: "ANCHOR_QUOTE_MISMATCH" };
  return { ok: true };
}
