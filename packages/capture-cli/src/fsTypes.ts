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
