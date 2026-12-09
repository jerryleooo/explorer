/**
 * Provisional card size used only to mount cards before they are measured (§4.2).
 * It is never persisted.
 */
import type { NodeBounds } from "./types";

export const CARD_MIN_WIDTH = 156;
export const CARD_MAX_WIDTH = 272;
const PADDING_X = 28;
const PADDING_Y = 22;
const META_HEIGHT = 18;
const LINE_HEIGHT = 20;
const FONT_SIZE = 14;

const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|\p{Extended_Pictographic}/u;

const segmenter = new Intl.Segmenter();

const graphemeWidth = (g: string): number => (WIDE.test(g) ? FONT_SIZE : FONT_SIZE * 0.58);

export function estimateNodeBounds(node: { title: string }): NodeBounds {
  const inner = CARD_MAX_WIDTH - PADDING_X;
  let lines = 1;
  let line = 0;
  let longest = 0;
  // Latin words wrap whole; CJK may break between any two characters.
  for (const token of node.title.match(/[A-Za-z0-9_'-]+|\s+|[^A-Za-z0-9_'\-\s]/gu) ?? []) {
    const graphemes = [...segmenter.segment(token)].map((s) => graphemeWidth(s.segment));
    const width = graphemes.reduce((a, b) => a + b, 0);
    if (line + width > inner && line > 0) {
      lines++;
      line = 0;
    }
    if (width > inner) {
      for (const g of graphemes) {
        if (line + g > inner) {
          lines++;
          line = 0;
        }
        line += g;
      }
    } else {
      line += width;
    }
    longest = Math.max(longest, line);
  }
  const width = lines > 1 ? CARD_MAX_WIDTH : Math.max(CARD_MIN_WIDTH, Math.ceil(longest + PADDING_X));
  return { width, height: PADDING_Y + META_HEIGHT + lines * LINE_HEIGHT };
}
