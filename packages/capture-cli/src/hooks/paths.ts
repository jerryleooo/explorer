import { createHash } from "node:crypto";
import { join } from "node:path";

/** Claude Code's folder name for a project: every character outside `[A-Za-z0-9-]` becomes `-` (#110 B §2). */
export const encodeProjectPath = (projectPath: string) => projectPath.replace(/[^A-Za-z0-9-]/g, "-");

/** First 16 hex characters of the project path's SHA-256: file names carry no project name. */
export const projectId = (projectPath: string) => createHash("sha256").update(projectPath).digest("hex").slice(0, 16);

export function explorerHome(env: Record<string, string | undefined>, homeDir: string): string {
  return env.EXPLORER_CAPTURE_HOME || join(homeDir, ".explorer-capture");
}

export interface HookPaths {
  root: string;
  hooksDir: string;
  installs: string;
  paused: string;
  stateDir: string;
  draftsDir: string;
  sent: string;
  state(pid: string): string;
  projectDrafts(pid: string): string;
}

export function hookPaths(root: string): HookPaths {
  return {
    root,
    hooksDir: join(root, "hooks"),
    installs: join(root, "hooks", "installs.json"),
    paused: join(root, "hooks", "paused"),
    stateDir: join(root, "hooks", "state"),
    draftsDir: join(root, "drafts"),
    sent: join(root, "sent.json"),
    state: (pid) => join(root, "hooks", "state", `${pid}.json`),
    projectDrafts: (pid) => join(root, "drafts", pid),
  };
}

/** `<claudeDir>/projects/<encoded project path>/memory` */
export const memoryDirFor = (claudeDir: string, projectPath: string) => join(claudeDir, "projects", encodeProjectPath(projectPath), "memory");
