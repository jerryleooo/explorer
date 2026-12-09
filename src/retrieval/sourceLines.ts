import type { SqlStatement } from "../storage/sql";

/** Line-offset index of a source (§7.1). Offsets are 1-based positions in the UTF-8 bytes; the separator is LF. */
export const LINES_PER_BLOCK = 128;

export interface LineOffsets {
  lineCount: number;
  byteLength: number;
  /** blocks[b] = byte_offset of line 128*b+1; the terminal row is `{ block: blocks.length, offset: byteLength + 1 }`. */
  blocks: number[];
}

export function lineOffsets(content: string | Uint8Array): LineOffsets {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const starts: number[] = [1];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x0a) starts.push(i + 2);
  const lineCount = starts.length;
  const blocks: number[] = [];
  for (let line = 1; line <= lineCount; line += LINES_PER_BLOCK) blocks.push(starts[line - 1]!);
  return { lineCount, byteLength: bytes.length, blocks };
}

/** `block` rows plus the terminal row, as multi-row INSERT OR IGNOREs of at most floor(100 / 4) rows. */
export function indexSourceLines(workspaceId: string, sourceId: string, content: string): SqlStatement[] {
  const { blocks, byteLength } = lineOffsets(content);
  const rows = [...blocks.map((offset, block) => [block, offset] as const), [blocks.length, byteLength + 1] as const];
  const statements: SqlStatement[] = [];
  const per = Math.floor(100 / 4);
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per);
    statements.push({
      sql: `INSERT OR IGNORE INTO graph_source_lines (workspace_id, source_id, block, byte_offset) VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")}`,
      params: chunk.flatMap(([block, offset]) => [workspaceId, sourceId, block, offset]),
    });
  }
  return statements;
}

/** Lines of bytes already sliced at line boundaries: LF-separated, one trailing CR removed per line. */
export function splitLines(text: string): string[] {
  return text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}
