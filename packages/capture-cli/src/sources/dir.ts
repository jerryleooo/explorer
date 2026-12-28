import { basename, join, resolve } from "node:path";
import { humanize, parseMemoryFile } from "../frontmatter.ts";
import type { Candidate, MemorySource } from "./types.ts";

const MAX_BYTES = 64 * 1024;

/** `--dir <path>`: `*.md`, `*.markdown` and `*.txt` directly inside the folder (not recursive). */
export function dirSource(dir: string): MemorySource {
  const root = resolve(dir);
  return {
    async list(listing) {
      const out: Candidate[] = [];
      for (const f of await listing.listDir(root)) {
        if (!f.isFile || f.isSymlink || !/\.(md|markdown|txt)$/i.test(f.name) || f.name === "MEMORY.md") continue;
        out.push({ sourceKind: "dir", projectKey: root, projectLabel: basename(root) || root, fileName: f.name, title: humanize(f.name), size: f.size, mtimeMs: f.mtimeMs, path: join(root, f.name) });
      }
      return out;
    },
    async read(candidate, access) {
      return parseMemoryFile(await access.readText(candidate.path, MAX_BYTES), candidate.fileName);
    },
  };
}
