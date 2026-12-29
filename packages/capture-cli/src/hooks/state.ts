import type { StoreAccess } from "../fsTypes.ts";
import { MAX_STORE_BYTES } from "./limits.ts";
import type { HookPaths } from "./paths.ts";

export interface FileStamp {
  size: number;
  mtimeMs: number;
}

/** What one project's hook remembers between runs (#110 D §5.2). File names appear only for files that passed the name screen. */
export interface ProjectState {
  version: 1;
  /** Last drafted (or baseline) size and date per file name. */
  files: Record<string, FileStamp>;
  /** Files left out because their NAME looks like a secret: keyed by a hash of the name, so the name is never stored. */
  skipped: Record<string, FileStamp>;
  counters: { overflow: number; skippedSecretNames: number };
  lastError: string | null;
  lastTriggerAt: string | null;
}

export const emptyState = (): ProjectState => ({ version: 1, files: {}, skipped: {}, counters: { overflow: 0, skippedSecretNames: 0 }, lastError: null, lastTriggerAt: null });

const isStamp = (v: unknown): v is FileStamp => !!v && typeof v === "object" && typeof (v as FileStamp).size === "number" && typeof (v as FileStamp).mtimeMs === "number";
const stampMap = (v: unknown): Record<string, FileStamp> | null => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, FileStamp> = {};
  for (const [k, s] of Object.entries(v)) {
    if (!isStamp(s)) return null;
    out[k] = { size: s.size, mtimeMs: s.mtimeMs };
  }
  return out;
};

export function parseState(text: string): ProjectState | null {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const files = stampMap(raw.files);
    const skipped = stampMap(raw.skipped);
    const counters = raw.counters as { overflow?: unknown; skippedSecretNames?: unknown } | undefined;
    if (raw.version !== 1 || !files || !skipped || !counters || typeof counters.overflow !== "number" || typeof counters.skippedSecretNames !== "number") return null;
    const lastError = typeof raw.lastError === "string" ? raw.lastError : null;
    const lastTriggerAt = typeof raw.lastTriggerAt === "string" ? raw.lastTriggerAt : null;
    return { version: 1, files, skipped, counters: { overflow: counters.overflow, skippedSecretNames: counters.skippedSecretNames }, lastError, lastTriggerAt };
  } catch {
    return null;
  }
}

export type LoadedState = { kind: "ok"; state: ProjectState } | { kind: "missing" } | { kind: "invalid" };

export async function loadState(store: StoreAccess, paths: HookPaths, pid: string): Promise<LoadedState> {
  const file = paths.state(pid);
  if (!(await store.exists(file))) return { kind: "missing" };
  try {
    const state = parseState(await store.readText(file, MAX_STORE_BYTES));
    return state ? { kind: "ok", state } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

export async function saveState(store: StoreAccess, paths: HookPaths, pid: string, state: ProjectState): Promise<void> {
  await store.mkdirp(paths.stateDir);
  await store.writeAtomic(paths.state(pid), `${JSON.stringify(state)}\n`);
}
