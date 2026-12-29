import type { StoreAccess } from "../fsTypes.ts";
import { MAX_STORE_BYTES } from "./limits.ts";
import type { HookPaths } from "./paths.ts";

/** One project with Explorer hooks installed (#110 D §5.2). */
export interface InstallRecord {
  path: string;
  settingsFile: string;
  command: string;
  claudeDir: string;
  memoryDir: string;
  /** Containers the install created itself, so uninstall can remove them again if they end up empty. */
  created: { settingsFile: boolean; hooks: boolean; SessionEnd: boolean; PreCompact: boolean };
  installedAt: string;
}

export interface InstallsFile {
  version: 1;
  projects: Record<string, InstallRecord>;
}

const isRecord = (v: unknown): v is InstallRecord => {
  if (!v || typeof v !== "object") return false;
  const r = v as InstallRecord;
  return typeof r.path === "string" && typeof r.settingsFile === "string" && typeof r.command === "string" && typeof r.claudeDir === "string" && typeof r.memoryDir === "string" && typeof r.installedAt === "string" && !!r.created && typeof r.created === "object";
};

export async function loadInstalls(store: StoreAccess, paths: HookPaths): Promise<InstallsFile> {
  const empty: InstallsFile = { version: 1, projects: {} };
  if (!(await store.exists(paths.installs))) return empty;
  try {
    const raw = JSON.parse(await store.readText(paths.installs, MAX_STORE_BYTES)) as { version?: unknown; projects?: Record<string, unknown> };
    if (raw.version !== 1 || !raw.projects || typeof raw.projects !== "object") return empty;
    const projects: Record<string, InstallRecord> = {};
    for (const [pid, rec] of Object.entries(raw.projects)) if (isRecord(rec)) projects[pid] = rec;
    return { version: 1, projects };
  } catch {
    return empty;
  }
}

export async function saveInstalls(store: StoreAccess, paths: HookPaths, installs: InstallsFile): Promise<void> {
  await store.mkdirp(paths.hooksDir);
  await store.writeAtomic(paths.installs, `${JSON.stringify(installs, null, 2)}\n`);
}
