// Ownership of the sample workspace's local state directory (#29 §3.3). `pnpm demo --reset` deletes recursively, so on every
// start (not only reset) the directory must (1) really live inside <repo>/node_modules/.tmp once symlinks are resolved,
// (2) be empty or carry the demo marker, and (3) hold no D1 database other than the one this script created and recorded
// in the marker. Anything else is refused and left untouched.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MARKER = ".explorer-demo-state";
const D1_SUBDIR = "v3/d1/miniflare-D1DatabaseObject";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(repo, "node_modules/.tmp");

const inside = (parent, child) => {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** Lexical and real-path validation. Nothing is created here; the nearest existing ancestor is what gets resolved. */
export function managedDemoDir(input) {
  const dir = resolve(repo, input);
  if (!inside(root, dir)) throw new Error(`refusing DEMO_STATE_DIR ${dir}: the sample workspace only lives in a subdirectory of ${root}`);
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  let probe = dir;
  while (!existsSync(probe) && !isSymlink(probe)) probe = dirname(probe);
  // A dangling symlink would be created through on mkdir, so it counts as existing and fails realpath below.
  const realProbe = realpathSyncOr(probe);
  if (realProbe === null || !(realProbe === realRoot || inside(realRoot, realProbe))) {
    throw new Error(`refusing DEMO_STATE_DIR ${dir}: it resolves outside ${realRoot} (a symlink on the path?)`);
  }
  return dir;
}
const isSymlink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const realpathSyncOr = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

const d1Dir = (dir) => join(dir, D1_SUBDIR);
/** The per-database files (`<id-hash>.sqlite`), not Miniflare's own `metadata.sqlite`. */
const databaseFiles = (dir) => {
  try {
    return readdirSync(d1Dir(dir)).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
  } catch {
    return [];
  }
};
const readMarker = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, MARKER), "utf8"));
  } catch {
    return {};
  }
};

function assertOnlyDemoDatabase(dir) {
  const own = readMarker(dir).d1;
  const foreign = databaseFiles(dir).filter((f) => f !== own);
  if (foreign.length > 0) {
    throw new Error(`refusing to use ${dir}: it holds a D1 database that is not the sample's (${foreign.join(", ")}); it is neither reset nor reused`);
  }
}

/**
 * Validates and prepares the directory for a run; with reset, deletes it only after every check above passed.
 */
export function prepareDemoDir(input, { reset }) {
  const dir = managedDemoDir(input);
  const exists = existsSync(dir);
  const owned = exists && existsSync(join(dir, MARKER));
  if (exists && !owned && readdirSync(dir).length > 0) {
    throw new Error(`refusing to use ${dir}: it is not a sample-workspace directory (no ${MARKER} marker) and is not empty, so it is neither reset nor reused`);
  }
  if (owned) assertOnlyDemoDatabase(dir);
  if (exists && reset) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, MARKER))) writeMarker(dir, {});
  return dir;
}

function writeMarker(dir, extra) {
  writeFileSync(join(dir, MARKER), JSON.stringify({ note: "created by `pnpm demo` (scripts/demo.mjs); safe to delete with `pnpm demo --reset`", ...extra }, null, 2) + "\n");
}

/** After the demo config migrated this directory: record which single database file is the sample's, or refuse. */
export function recordDemoDatabase(dir) {
  const marker = readMarker(dir);
  const files = databaseFiles(dir);
  if (marker.d1) {
    assertOnlyDemoDatabase(dir);
    return marker.d1;
  }
  if (files.length !== 1) throw new Error(`refusing to adopt ${dir}: expected exactly one D1 database after migration, found ${files.length}`);
  writeMarker(dir, { d1: files[0] });
  return files[0];
}
