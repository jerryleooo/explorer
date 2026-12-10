// Ownership of the sample workspace's local state directory (#29 §3.3). `pnpm demo --reset` deletes recursively, so it may only
// ever delete a directory this script created: inside <repo>/node_modules/.tmp, holding the marker file, never the repo itself.
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MARKER = ".explorer-demo-state";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(repo, "node_modules/.tmp");

/** Resolves and validates a state directory; throws instead of ever returning something outside the managed area. */
export function managedDemoDir(input) {
  const dir = resolve(repo, input);
  const rel = relative(root, dir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`refusing DEMO_STATE_DIR ${dir}: the sample workspace only lives in a subdirectory of ${root}`);
  }
  return dir;
}

/**
 * Prepares the directory for a run. With reset, an existing directory is deleted only when it carries the demo marker.
 * Without reset, an existing non-empty directory must already carry the marker (it is someone else's data otherwise).
 */
export function prepareDemoDir(input, { reset }) {
  const dir = managedDemoDir(input);
  const exists = existsSync(dir);
  const owned = exists && existsSync(resolve(dir, MARKER));
  if (exists && !owned && readdirSync(dir).length > 0) {
    throw new Error(`refusing to use ${dir}: it is not a sample-workspace directory (no ${MARKER} marker) and is not empty, so it is neither reset nor reused`);
  }
  if (exists && reset) {
    // Re-check on the real path so a symlink cannot point the delete outside the managed area.
    if (realpathSync(dir) !== dir && relative(realpathSync(root), realpathSync(dir)).startsWith("..")) throw new Error(`refusing to delete ${dir}: it resolves outside ${root}`);
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, MARKER), "created by `pnpm demo` (scripts/demo.mjs); safe to delete with `pnpm demo --reset`\n");
  return dir;
}
