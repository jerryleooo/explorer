import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DirEntry, FileAccess } from "./fsTypes.ts";

/** The ONLY module that imports the file system (a unit test greps for any other). */
export function createFileAccess(): FileAccess {
  return {
    async listDir(path) {
      let names: string[];
      try {
        names = await readdir(path);
      } catch {
        return [];
      }
      const out: DirEntry[] = [];
      for (const name of names.sort()) {
        try {
          const st = await lstat(join(path, name));
          out.push({ name, isDir: st.isDirectory(), isFile: st.isFile(), isSymlink: st.isSymbolicLink(), size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // vanished between readdir and lstat: not offered
        }
      }
      return out;
    },
    async exists(path) {
      try {
        await lstat(path);
        return true;
      } catch {
        return false;
      }
    },
    async readText(path, maxBytes) {
      const st = await lstat(path);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error("not a regular file");
      if (st.size > maxBytes) throw new Error(`file is larger than ${maxBytes} bytes`);
      return readFile(path, "utf8");
    },
  };
}
