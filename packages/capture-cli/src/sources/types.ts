import type { FileAccess, ListingAccess } from "../fsTypes.ts";

export type SourceKind = "claude-code" | "dir";

/** One file the person could tick. Everything here comes from directory entries, never from file content. */
export interface Candidate {
  sourceKind: SourceKind;
  /** The raw folder name (or directory path): used to tell projects apart. */
  projectKey: string;
  /** What the person sees; made unique by the caller. */
  projectLabel: string;
  fileName: string;
  /** Humanised file name. */
  title: string;
  size: number;
  mtimeMs: number;
  path: string;
  /** Which source listed it; set by discovery. */
  sourceIndex?: number;
}

export interface Memory {
  title: string;
  description?: string;
  body: string;
  /** Claude Code's `metadata.type`, when the file has one. */
  memoryType?: string;
}

/** The seam for slices C and D (#110 B §5.2, §10). */
export interface MemorySource {
  list(listing: ListingAccess): Promise<Candidate[]>;
  read(candidate: Candidate, access: FileAccess): Promise<Memory>;
}
