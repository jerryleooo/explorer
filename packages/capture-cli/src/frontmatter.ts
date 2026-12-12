import type { Memory } from "./sources/types.ts";

/** Readable title from a file name: extension dropped, `_` and `-` turned into spaces. */
export function humanize(fileName: string): string {
  return fileName.replace(/\.(md|markdown|txt)$/i, "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

const unquote = (raw: string): string => {
  const v = raw.trim();
  return v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) ? v.slice(1, -1) : v;
};

/**
 * A strict, minimal YAML subset: top-level `key: value` lines and one level of indented keys under `metadata:`. Anything else
 * (anchors, tags, block scalars, nesting) is ignored and never evaluated. Without a closed `---` block the whole file is body text.
 */
export function parseMemoryFile(text: string, fileName: string): Memory {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let close = -1;
  if (lines[0]?.trim() === "---") close = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (close < 0) return { title: humanize(fileName), body: text.replace(/\r\n?/g, "\n").trim() };

  const top: Record<string, string> = {};
  const meta: Record<string, string> = {};
  let inMeta = false;
  for (const line of lines.slice(1, close)) {
    const nested = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (nested && inMeta) {
      if (!/^[|>]/.test(nested[2]!.trim())) meta[nested[1]!] = unquote(nested[2]!);
      continue;
    }
    const key = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!key) continue;
    inMeta = key[1] === "metadata" && key[2]!.trim() === "";
    if (!inMeta && !/^[|>]/.test(key[2]!.trim())) top[key[1]!] = unquote(key[2]!);
  }
  const body = lines.slice(close + 1).join("\n").trim();
  const memory: Memory = { title: top.name?.trim() || humanize(fileName), body };
  if (top.description?.trim()) memory.description = top.description.trim();
  const type = (meta.type ?? top.type)?.trim();
  if (type) memory.memoryType = type;
  return memory;
}
