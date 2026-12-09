/** The directory encoding of an archive (same relative paths as the ZIP; the form #18 will commit to Git). Node only. */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { diag, type Diagnostic } from "../../src/interchange/diagnostics";
import type { InterchangeLimits } from "../../src/interchange/limits";
import { unsafePathReason, type ArchiveFiles } from "../../src/interchange/archive/zip";

/**
 * Reads every file under `root` (no symlinks followed, nothing outside the root, size-capped before reading).
 * Files outside the layout are returned too, so validation reports them as `UNEXPECTED_ENTRY`.
 */
export function readArchiveDir(root: string, limits: InterchangeLimits): { files: ArchiveFiles | null; diagnostics: Diagnostic[] } {
  const realRoot = realpathSync(root);
  const files: ArchiveFiles = new Map();
  let total = 0;
  const walk = (dir: string): Diagnostic | null => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(realRoot, full).split(sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) return diag("UNSAFE_PATH", rel, "symbolic links are not allowed in an archive directory");
      if (stat.isDirectory()) {
        const problem = walk(full);
        if (problem) return problem;
        continue;
      }
      if (!stat.isFile()) return diag("UNSAFE_PATH", rel, "only regular files are allowed in an archive directory");
      if (!realpathSync(full).startsWith(realRoot + sep)) return diag("UNSAFE_PATH", rel, "the file resolves outside the archive directory");
      const why = unsafePathReason(rel);
      if (why) return diag("UNSAFE_PATH", rel.slice(0, 80), why);
      if (stat.size > limits.archiveEntryBytes) return diag("LIMIT_EXCEEDED", rel, `file is ${stat.size} bytes; the limit is ${limits.archiveEntryBytes}`);
      total += stat.size;
      if (total > limits.archiveUncompressedBytes) return diag("LIMIT_EXCEEDED", rel, `the directory exceeds ${limits.archiveUncompressedBytes} bytes`);
      files.set(rel, new Uint8Array(readFileSync(full)));
      if (files.size > 64) return diag("UNEXPECTED_ENTRY", rel, "the directory has more files than any archive layout allows");
    }
    return null;
  };
  const problem = walk(realRoot);
  return problem ? { files: null, diagnostics: [problem] } : { files, diagnostics: [] };
}

/** Writes the files below a new or empty directory; refuses to mix into existing content. */
export function writeArchiveDir(root: string, files: ArchiveFiles): void {
  if (existsSync(root) && readdirSync(root).length > 0) throw new Error(`${root} is not empty; choose a new directory`);
  for (const [path, bytes] of files) {
    const target = join(root, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
}
