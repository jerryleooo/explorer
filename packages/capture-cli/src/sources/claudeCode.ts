import { join } from "node:path";
import { humanize, parseMemoryFile } from "../frontmatter.ts";
import type { Candidate, MemorySource } from "./types.ts";

const MAX_BYTES = 64 * 1024;

/** `~/.claude/projects/<encoded-cwd>/memory/*.md` (#110 B §2). Discovery reads directory entries only. */
export function claudeCodeSource(claudeDir: string): MemorySource {
  return {
    async list(listing) {
      const projects = join(claudeDir, "projects");
      const out: Candidate[] = [];
      for (const folder of await listing.listDir(projects)) {
        if (!folder.isDir || folder.isSymlink) continue;
        const memoryDir = join(projects, folder.name, "memory");
        // A symlinked memory/ folder would be followed by readdir and reach outside the chosen root: only a real directory counts.
        const inside = await listing.listDir(join(projects, folder.name));
        if (!inside.some((e) => e.name === "memory" && e.isDir && !e.isSymlink)) continue;
        for (const f of await listing.listDir(memoryDir)) {
          if (!f.isFile || f.isSymlink || !/\.md$/i.test(f.name) || f.name === "MEMORY.md") continue;
          out.push({ sourceKind: "claude-code", projectKey: folder.name, projectLabel: folder.name, fileName: f.name, title: humanize(f.name), size: f.size, mtimeMs: f.mtimeMs, path: join(memoryDir, f.name) });
        }
      }
      return out;
    },
    async read(candidate, access) {
      return parseMemoryFile(await access.readText(candidate.path, MAX_BYTES), candidate.fileName);
    },
  };
}
