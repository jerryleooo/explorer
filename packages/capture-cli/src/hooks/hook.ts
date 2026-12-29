// The hook path. It must never import a network, browser or upload module (a test walks this file's import graph).
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { scanText } from "../../../../src/capture/secrets.ts";
import type { ListingAccess, StoreAccess } from "../fsTypes.ts";
import { countDrafts, writeDraft, type Change, type Draft, type DraftFile, type HookEvent } from "./drafts.ts";
import { loadInstalls } from "./installs.ts";
import { MAX_DRAFTS_PER_MACHINE, MAX_DRAFTS_PER_PROJECT, MAX_FILES_PER_DRAFT, MAX_STDIN_BYTES } from "./limits.ts";
import { encodeProjectPath, memoryDirFor, projectId, type HookPaths } from "./paths.ts";
import { emptyState, loadState, saveState, type FileStamp, type ProjectState } from "./state.ts";

const SESSION_END_REASONS = new Set(["clear", "resume", "logout", "prompt_input_exit", "other"]);
const PRE_COMPACT_TRIGGERS = new Set(["manual", "auto"]);

export interface HookInput {
  event: HookEvent;
  detail: string;
}

/** Keeps only `hook_event_name` and `reason` / `trigger`. Everything else Claude Code sends (session id, transcript path, cwd …) is dropped unread. */
export function parseHookInput(stdin: string): HookInput | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(stdin.slice(0, MAX_STDIN_BYTES)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  if (raw.hook_event_name === "SessionEnd") return { event: "SessionEnd", detail: typeof raw.reason === "string" && SESSION_END_REASONS.has(raw.reason) ? raw.reason : "other" };
  if (raw.hook_event_name === "PreCompact") return { event: "PreCompact", detail: typeof raw.trigger === "string" && PRE_COMPACT_TRIGGERS.has(raw.trigger) ? raw.trigger : "other" };
  return null;
}

export interface HookDeps {
  listing: ListingAccess;
  store: StoreAccess;
  paths: HookPaths;
  /** Fixed at install time and passed on the command line; never taken from the hook's input. */
  project: string;
  claudeDir: string;
  now?: () => Date;
  rand?: () => string;
}

export const nameHash = (name: string) => createHash("sha256").update(name).digest("hex").slice(0, 16);
const sameStamp = (a: FileStamp | undefined, b: FileStamp) => !!a && a.size === b.size && a.mtimeMs === b.mtimeMs;

/** Lists one folder's `*.md` files the way slice B's discovery does: regular files only, no symlinks, not `MEMORY.md`. */
export async function listMemoryFiles(listing: ListingAccess, claudeDir: string, project: string): Promise<{ memoryDir: string; files: (FileStamp & { name: string })[] }> {
  const memoryDir = memoryDirFor(claudeDir, project);
  const parent = join(claudeDir, "projects", encodeProjectPath(project));
  // A symlinked or missing `memory/` lists nothing.
  const inside = await listing.listDir(parent);
  if (!inside.some((e) => e.name === "memory" && e.isDir && !e.isSymlink)) return { memoryDir, files: [] };
  const files = (await listing.listDir(memoryDir)).filter((f) => f.isFile && !f.isSymlink && /\.md$/i.test(f.name) && f.name !== "MEMORY.md").map((f) => ({ name: f.name, size: f.size, mtimeMs: f.mtimeMs }));
  return { memoryDir, files };
}

/** The install's baseline: what exists now is slice B's backfill, not a draft. */
export async function takeBaseline(deps: Pick<HookDeps, "listing" | "store" | "paths" | "project" | "claudeDir">): Promise<ProjectState> {
  const { files } = await listMemoryFiles(deps.listing, deps.claudeDir, deps.project);
  const state = emptyState();
  for (const f of files) {
    if (scanText(f.name).length) state.skipped[nameHash(f.name)] = { size: f.size, mtimeMs: f.mtimeMs };
    else state.files[f.name] = { size: f.size, mtimeMs: f.mtimeMs };
  }
  await saveState(deps.store, deps.paths, projectId(deps.project), state);
  return state;
}

/** One hook run (#110 D §5.1). Never throws, never prints; the caller exits 0. */
export async function runHook(stdin: string, deps: HookDeps): Promise<void> {
  const pid = projectId(deps.project);
  let state: ProjectState | null = null;
  try {
    const input = parseHookInput(stdin);
    if (!input) return;
    if (await deps.store.exists(deps.paths.paused)) return;
    // Uninstalled projects (or a stray command line) draft nothing.
    const installs = await loadInstalls(deps.store, deps.paths);
    if (!installs.projects[pid] || installs.projects[pid]!.path !== deps.project) return;

    const loaded = await loadState(deps.store, deps.paths, pid);
    const { memoryDir, files } = await listMemoryFiles(deps.listing, deps.claudeDir, deps.project);
    if (loaded.kind === "invalid") {
      // A damaged state file becomes a fresh baseline and drafts nothing this time, so it cannot flood the queue.
      const fresh = emptyState();
      for (const f of files) (scanText(f.name).length ? (fresh.skipped[nameHash(f.name)] = { size: f.size, mtimeMs: f.mtimeMs }) : (fresh.files[f.name] = { size: f.size, mtimeMs: f.mtimeMs }));
      fresh.lastError = "STATE_INVALID";
      await saveState(deps.store, deps.paths, pid, fresh);
      return;
    }
    state = loaded.kind === "ok" ? loaded.state : emptyState();
    const now = (deps.now ?? (() => new Date()))();
    state.lastTriggerAt = now.toISOString();

    if (scanText(deps.project).length) {
      state.lastError = "PROJECT_PATH_SECRET";
      await saveState(deps.store, deps.paths, pid, state);
      return;
    }

    const present = new Set(files.map((f) => f.name));
    for (const name of Object.keys(state.files)) if (!present.has(name)) delete state.files[name];
    const presentHashes = new Set(files.map((f) => nameHash(f.name)));
    for (const h of Object.keys(state.skipped)) if (!presentHashes.has(h)) delete state.skipped[h];

    const candidates: DraftFile[] = [];
    for (const f of files) {
      const stamp = { size: f.size, mtimeMs: f.mtimeMs };
      if (scanText(f.name).length) {
        // Content cannot be screened here (the hook reads none), but a name can: it never enters a draft, and is counted once.
        const h = nameHash(f.name);
        if (!sameStamp(state.skipped[h], stamp)) {
          state.skipped[h] = stamp;
          state.counters.skippedSecretNames += 1;
        }
        continue;
      }
      const seen = state.files[f.name];
      if (sameStamp(seen, stamp)) continue;
      const change: Change = seen ? "changed" : "new";
      candidates.push({ fileName: f.name, size: f.size, mtimeMs: f.mtimeMs, change });
    }

    if (!candidates.length) {
      state.lastError = null;
      await saveState(deps.store, deps.paths, pid, state);
      return;
    }

    const counts = await countDrafts(deps.store, deps.paths, pid);
    if (counts.project >= MAX_DRAFTS_PER_PROJECT || counts.machine >= MAX_DRAFTS_PER_MACHINE) {
      // Nothing is dropped silently: the state's file map is not advanced, so the changes are found again once drafts are confirmed.
      state.counters.overflow += 1;
      state.lastError = null;
      await saveState(deps.store, deps.paths, pid, state);
      return;
    }

    // Newest first; the rest wait for the next trigger (they stay out of the draft AND the state).
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.fileName.localeCompare(b.fileName));
    const kept = candidates.slice(0, MAX_FILES_PER_DRAFT);
    const draft: Draft = {
      format: "explorer-capture-draft",
      version: 1,
      createdAt: now.toISOString(),
      trigger: { harness: "claude-code", event: input.event, detail: input.detail },
      project: { path: deps.project, memoryDir },
      files: kept,
      truncated: candidates.length - kept.length,
    };
    await writeDraft(deps.store, deps.paths, pid, draft, (deps.rand ?? (() => randomBytes(3).toString("hex")))());
    for (const f of kept) state.files[f.fileName] = { size: f.size, mtimeMs: f.mtimeMs };
    state.lastError = null;
    await saveState(deps.store, deps.paths, pid, state);
  } catch (e) {
    // A fixed code, never a message or a path.
    try {
      const s = state ?? emptyState();
      s.lastError = e instanceof SyntaxError ? "STATE_INVALID" : "WRITE_FAILED";
      await saveState(deps.store, deps.paths, pid, s);
    } catch {
      // nothing more can be done, and a hook must never get in the way
    }
  }
}
