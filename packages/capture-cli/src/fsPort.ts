import { constants } from "node:fs";
import { lstat, open, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DirEntry, FileAccess } from "./fsTypes.ts";

/** The ONLY module that imports the file system (a unit test greps for any other). */
export function createFileAccess(opts: { oNoFollow?: number } = {}): FileAccess {
  const oNoFollow = "oNoFollow" in opts ? opts.oNoFollow : constants.O_NOFOLLOW;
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
    async writeText(path, content) {
      await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
    },
    async readText(path, maxBytes) {
      // O_NOFOLLOW: a link swapped in after discovery is refused by the open itself, then the checks run on the open handle.
      // On platforms without O_NOFOLLOW (Windows), fall back to an lstat check before opening (best-effort; not atomic against a concurrent swap).
      if (!oNoFollow) {
        const lst = await lstat(path);
        if (lst.isSymbolicLink() || !lst.isFile()) throw new Error("not a regular file");
      }
      const handle = await open(path, constants.O_RDONLY | (oNoFollow ?? 0));
      try {
        const st = await handle.stat();
        if (!st.isFile()) throw new Error("not a regular file");
        if (st.size > maxBytes) throw new Error(`file is larger than ${maxBytes} bytes`);
        return await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    },
  };
}
