import { parseMemoryFile } from "../frontmatter.ts";
import type { Candidate, MemorySource } from "./types.ts";

const MAX_BYTES = 64 * 1024;

/**
 * The candidates the hooks drafted (#110 D §7.1). Listing returns what the drafts already say, so discovery reads no memory file;
 * `read` goes through slice B's `FileAccess.readText` (no symlinks, 64 KB cap), and only for files the person ticked.
 */
export function draftsSource(candidates: Candidate[]): MemorySource {
  return {
    async list() {
      return candidates;
    },
    async read(candidate, access) {
      return parseMemoryFile(await access.readText(candidate.path, MAX_BYTES), candidate.fileName);
    },
  };
}
