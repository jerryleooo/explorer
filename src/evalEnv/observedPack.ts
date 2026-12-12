import type { EvidenceRef } from "../retrieval/types";
import type { Pack } from "../retrieval/pack";

export interface ObservedExcerpt extends EvidenceRef {
  lineStart: number;
  lineEnd: number;
  quote?: string;
}

type PackRecord =
  | { t: "edge"; id: string }
  | { t: "evidence"; ref: EvidenceRef; lines: [number, number]; quote: string; verified: boolean }
  | { t: "node" | "body" };

/** Read the serialized #20 pack. The service's pre-budget selection also includes data the agent never received. */
export function observePack(pack: Pack) {
  const edgeIds: string[] = [];
  const excerpts: ObservedExcerpt[] = [];
  for (const line of pack.text.split("\n").slice(1)) {
    const record = JSON.parse(line) as PackRecord;
    if (record.t === "edge") edgeIds.push(record.id);
    if (record.t === "evidence" && record.verified) {
      excerpts.push({ ...record.ref, lineStart: record.lines[0], lineEnd: record.lines[1], quote: record.quote });
    }
  }
  return { nodeIds: [...pack.nodeIds], edgeIds, excerpts, sourceIds: [...new Set(excerpts.map((item) => item.sourceId))], anchorIds: [...new Set(excerpts.flatMap((item) => item.anchorId ? [item.anchorId] : []))], chars: pack.chars, bytes: pack.bytes, estimatedTokens: pack.estimatedTokens };
}

export type ObservedPack = ReturnType<typeof observePack>;
