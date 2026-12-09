import { termFrequencies } from "./tokenize";

export type PostingField = "title" | "domain" | "stop_note" | "body" | "quote";
export type PostingEntityType = "node" | "provenance" | "anchor";

export interface PostingRow {
  term: string;
  entityType: PostingEntityType;
  entityId: string;
  field: PostingField;
  tfw: number;
  w: number;
}

export interface PostingNode {
  id: string;
  title: string;
  domain: string;
  stopNote: string | null;
  body: string;
  /** `provenance.anchor.quote` of the node, if any. */
  provenanceQuote: string | null;
}
export interface PostingAnchor {
  id: string;
  quote: string | null;
}

export const MAX_INDEXED_ANCHORS = 32;
export const MAX_FIELD_CHARS = 8_000;
export const MAX_ENTITY_TERMS = 2_000;

const TFW = [10, 14, 17, 19, 20] as const;
export const tfWeight = (tf: number): number => TFW[Math.min(tf, 5) - 1]!;

export const BASE_FIELD_WEIGHT: Record<PostingField, number> = { title: 8, domain: 3, stop_note: 2, body: 2, quote: 2 };

function cut(text: string): string {
  const n = text.normalize("NFKC");
  return n.length > MAX_FIELD_CHARS ? n.slice(0, MAX_FIELD_CHARS) : n;
}

/**
 * The ONLY source of postings (§5.3): the index writer and the read path's rescoring of dirty nodes both call it.
 * Order is fixed: node (title, domain, stop_note, body), primary provenance quote, then the first 32 anchors by id.
 */
export function postingsOf(node: PostingNode, anchors: readonly PostingAnchor[]): PostingRow[] {
  const rows: PostingRow[] = [];
  const entity = (entityType: PostingEntityType, entityId: string, fields: Array<[PostingField, string | null, boolean]>) => {
    const seen = new Set<string>();
    for (const [field, text, short] of fields) {
      if (!text) continue;
      for (const [term, tf] of termFrequencies(cut(text), { short })) {
        if (!seen.has(term)) {
          if (seen.size >= MAX_ENTITY_TERMS) continue;
          seen.add(term);
        }
        const tfw = tfWeight(tf);
        rows.push({ term, entityType, entityId, field, tfw, w: BASE_FIELD_WEIGHT[field] * tfw });
      }
    }
  };
  entity("node", node.id, [
    ["title", node.title, true],
    ["domain", node.domain, true],
    ["stop_note", node.stopNote, false],
    ["body", node.body, false],
  ]);
  entity("provenance", node.id, [["quote", node.provenanceQuote, false]]);
  for (const a of anchors.slice(0, MAX_INDEXED_ANCHORS)) entity("anchor", a.id, [["quote", a.quote, false]]);
  return rows;
}
