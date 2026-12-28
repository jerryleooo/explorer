import type { StoreAccess } from "../fsTypes.ts";
import { MAX_STORE_BYTES } from "./limits.ts";
import type { HookPaths } from "./paths.ts";

export type Change = "new" | "changed";
export type HookEvent = "SessionEnd" | "PreCompact";

export interface DraftFile {
  fileName: string;
  size: number;
  mtimeMs: number;
  change: Change;
}

/** `explorer-capture-draft` v1: file names, sizes and dates. No memory text, title, session id or transcript path (#110 D §5.2). */
export interface Draft {
  format: "explorer-capture-draft";
  version: 1;
  createdAt: string;
  trigger: { harness: "claude-code"; event: HookEvent; detail: string };
  project: { path: string; memoryDir: string };
  files: DraftFile[];
  truncated: number;
}

export const DRAFT_KEYS = ["createdAt", "files", "format", "project", "trigger", "truncated", "version"];
export const DRAFT_FILE_KEYS = ["change", "fileName", "mtimeMs", "size"];

const sameKeys = (o: object, keys: string[]) => {
  const have = Object.keys(o).sort();
  return have.length === keys.length && have.every((k, i) => k === keys[i]);
};

export function parseDraft(text: string): Draft | null {
  try {
    const d = JSON.parse(text) as Draft;
    if (!d || typeof d !== "object" || !sameKeys(d, DRAFT_KEYS) || d.format !== "explorer-capture-draft" || d.version !== 1) return null;
    if (typeof d.createdAt !== "string" || Number.isNaN(Date.parse(d.createdAt)) || typeof d.truncated !== "number") return null;
    const t = d.trigger;
    if (!t || t.harness !== "claude-code" || (t.event !== "SessionEnd" && t.event !== "PreCompact") || typeof t.detail !== "string") return null;
    if (!d.project || typeof d.project.path !== "string" || typeof d.project.memoryDir !== "string") return null;
    if (!Array.isArray(d.files)) return null;
    for (const f of d.files) {
      if (!f || typeof f !== "object" || !sameKeys(f, DRAFT_FILE_KEYS) || typeof f.fileName !== "string" || typeof f.size !== "number" || typeof f.mtimeMs !== "number" || (f.change !== "new" && f.change !== "changed")) return null;
      // A draft is read back from disk: a name that could leave the memory folder is never accepted.
      if (!f.fileName || f.fileName.includes("/") || f.fileName.includes("\\") || f.fileName === "." || f.fileName === ".." || f.fileName.includes("\0")) return null;
    }
    return d;
  } catch {
    return null;
  }
}

const compact = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export function draftFileName(createdAtIso: string, event: HookEvent, rand: string): string {
  return `${compact(createdAtIso)}-${event}-${rand}.json`;
}

export async function writeDraft(store: StoreAccess, paths: HookPaths, pid: string, draft: Draft, rand: string): Promise<string> {
  const dir = paths.projectDrafts(pid);
  await store.mkdirp(dir);
  const file = `${dir}/${draftFileName(draft.createdAt, draft.trigger.event, rand)}`;
  await store.writeAtomic(file, `${JSON.stringify(draft)}\n`);
  return file;
}

export interface StoredDraft {
  pid: string;
  file: string;
  draft: Draft;
}

export interface DraftScan {
  drafts: StoredDraft[];
  /** Files in `drafts/` that are not valid drafts. They are left alone and not offered. */
  invalid: number;
}

export async function listProjectDraftFiles(store: StoreAccess, paths: HookPaths, pid: string): Promise<string[]> {
  return (await store.listDir(paths.projectDrafts(pid))).filter((e) => e.isFile && !e.isSymlink && e.name.endsWith(".json")).map((e) => `${paths.projectDrafts(pid)}/${e.name}`);
}

/** Every pending draft on this machine (oldest first), or only one project's. */
export async function scanDrafts(store: StoreAccess, paths: HookPaths, only?: string): Promise<DraftScan> {
  const pids = only ? [only] : (await store.listDir(paths.draftsDir)).filter((e) => e.isDir && !e.isSymlink).map((e) => e.name);
  const drafts: StoredDraft[] = [];
  let invalid = 0;
  for (const pid of pids) {
    for (const file of (await listProjectDraftFiles(store, paths, pid)).sort()) {
      try {
        const draft = parseDraft(await store.readText(file, MAX_STORE_BYTES));
        if (draft) drafts.push({ pid, file, draft });
        else invalid += 1;
      } catch {
        invalid += 1;
      }
    }
  }
  drafts.sort((a, b) => a.draft.createdAt.localeCompare(b.draft.createdAt) || a.file.localeCompare(b.file));
  return { drafts, invalid };
}

export async function countDrafts(store: StoreAccess, paths: HookPaths, pid: string): Promise<{ project: number; machine: number }> {
  const project = (await listProjectDraftFiles(store, paths, pid)).length;
  let machine = 0;
  for (const dir of (await store.listDir(paths.draftsDir)).filter((e) => e.isDir && !e.isSymlink)) machine += (await listProjectDraftFiles(store, paths, dir.name)).length;
  return { project, machine };
}

export interface Pending {
  pid: string;
  projectPath: string;
  memoryDir: string;
  fileName: string;
  size: number;
  mtimeMs: number;
  change: Change;
  trigger: Draft["trigger"];
  createdAt: string;
  /** Every draft file that names this file; they are retired together once it is received. */
  draftFiles: string[];
}

/** One candidate per project and file name, carrying the newest draft's trigger and time (§5.3). */
export function mergePending(scan: DraftScan): Pending[] {
  const byKey = new Map<string, Pending>();
  for (const { pid, file, draft } of scan.drafts) {
    for (const f of draft.files) {
      const key = `${pid}\n${f.fileName}`;
      const prev = byKey.get(key);
      // `scan.drafts` is oldest first, so the last one seen is the newest.
      byKey.set(key, { pid, projectPath: draft.project.path, memoryDir: draft.project.memoryDir, fileName: f.fileName, size: f.size, mtimeMs: f.mtimeMs, change: prev?.change === "new" ? "new" : f.change, trigger: draft.trigger, createdAt: draft.createdAt, draftFiles: [...(prev?.draftFiles ?? []), file] });
    }
  }
  return [...byKey.values()].sort((a, b) => a.projectPath.localeCompare(b.projectPath) || a.fileName.localeCompare(b.fileName));
}

/** Deletes a project's drafts; returns how many were removed. */
export async function clearDrafts(store: StoreAccess, paths: HookPaths, pid: string): Promise<number> {
  const files = await listProjectDraftFiles(store, paths, pid);
  for (const f of files) await store.remove(f);
  await store.removeDir(paths.projectDrafts(pid));
  return files.length;
}
