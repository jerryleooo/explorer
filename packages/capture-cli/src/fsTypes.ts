/** Types only. The one module that touches the file system is `fsPort.ts`; everything else sees these (#110 B §5.1). */
export interface DirEntry {
  name: string;
  isDir: boolean;
  isFile: boolean;
  isSymlink: boolean;
  size: number;
  mtimeMs: number;
}

/** What discovery gets: names, sizes and dates. There is no way to read content through it. */
export interface ListingAccess {
  /** `readdir` + `lstat` only. A missing folder is an empty list. */
  listDir(path: string): Promise<DirEntry[]>;
  /** `lstat` only. */
  exists(path: string): Promise<boolean>;
}

/** What the read step gets. `readText` is the only place file content is ever read. */
export interface FileAccess extends ListingAccess {
  /** Refuses symlinks, non-regular files and files over `maxBytes`. */
  readText(path: string, maxBytes: number): Promise<string>;
  /** The only write: the optional `--receipt` file (titles, statuses and links; never a token or memory text). */
  writeText(path: string, content: string): Promise<void>;
}

/**
 * What the hooks code gets for Explorer's own files (state, drafts, install records) and Claude Code's settings file.
 * Not a way to read memory files: the hook is handed `ListingAccess` for those (#110 D §1).
 */
export interface StoreAccess extends ListingAccess {
  /** Refuses symlinks, non-regular files and files over `maxBytes`. */
  readText(path: string, maxBytes: number): Promise<string>;
  /** Write to a temporary sibling, then rename over `path`. Refuses a symlink at `path`. An existing file keeps its mode; a new one gets `mode` (default 0600). */
  writeAtomic(path: string, content: string, mode?: number): Promise<void>;
  /** Creates the folder and its parents, `mode` (0700) on the ones it creates. */
  mkdirp(path: string, mode?: number): Promise<void>;
  /** Deletes one file. A missing file is fine. */
  remove(path: string): Promise<void>;
  /** Deletes one empty folder. A missing or non-empty folder is left alone. */
  removeDir(path: string): Promise<void>;
  /** `realpath`. */
  realPath(path: string): Promise<string>;
}
