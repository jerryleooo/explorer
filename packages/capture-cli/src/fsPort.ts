import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { DirEntry, FileAccess, StoreAccess } from "./fsTypes.ts";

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

/** Explorer's own folder and the settings file the hooks install edits (#110 D). Same module, so it is still the only importer of the file system. */
export function createStoreAccess(opts: { oNoFollow?: number } = {}): StoreAccess {
  const base = createFileAccess(opts);
  return {
    listDir: base.listDir,
    exists: base.exists,
    readText: base.readText,
    async writeAtomic(path, content, mode = 0o600) {
      let keep = mode;
      try {
        const st = await lstat(path);
        if (st.isSymbolicLink() || !st.isFile()) throw new Error("not a regular file");
        keep = st.mode & 0o777;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
      try {
        await writeFile(tmp, content, { encoding: "utf8", mode: keep, flag: "wx" });
        await chmod(tmp, keep);
        await rename(tmp, path);
      } catch (e) {
        await unlink(tmp).catch(() => undefined);
        throw e;
      }
    },
    async mkdirp(path, mode = 0o700) {
      await mkdir(path, { recursive: true, mode });
    },
    async remove(path) {
      try {
        await unlink(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    },
    async removeDir(path) {
      try {
        await rmdir(path);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw e;
      }
    },
    realPath: (path) => realpath(path),
  };
}
