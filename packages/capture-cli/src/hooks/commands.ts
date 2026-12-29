import { parseArgs } from "node:util";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ListingAccess, StoreAccess } from "../fsTypes.ts";
import type { Io } from "../io.ts";
import { clearDrafts, listProjectDraftFiles, scanDrafts } from "./drafts.ts";
import { takeBaseline } from "./hook.ts";
import { loadInstalls, saveInstalls, type InstallRecord } from "./installs.ts";
import { MAX_SETTINGS_BYTES } from "./limits.ts";
import { explorerHome, hookPaths, memoryDirFor, projectId, type HookPaths } from "./paths.ts";
import { addHandlers, findHandlers, hookCommand, removeHandlers, rewriteCommand, SettingsShapeError, stringify } from "./settingsFile.ts";
import { loadState } from "./state.ts";

export interface HooksContext {
  io: Io;
  store: StoreAccess;
  listing: ListingAccess;
  env: Record<string, string | undefined>;
  homeDir: string;
  cwd: string;
  execPath: string;
  /** Absolute path of `packages/capture-cli/bin/explorer-capture.mjs` in this checkout. */
  binPath: string;
  platform?: string;
  now?: () => Date;
}

export const HOOKS_USAGE = `explorer-capture hooks: optional hooks that note which saved memories changed (they never read memory text and never send anything).

Usage:
  explorer-capture hooks install   [--project <path>] [--claude-dir <path>]
  explorer-capture hooks uninstall [--project <path>] [--discard-drafts]
  explorer-capture hooks pause
  explorer-capture hooks resume
  explorer-capture hooks status
  explorer-capture hooks clear     [--project <path>]

Hooks are off until you run "hooks install" and type yes to the exact change. Nothing is uploaded until you run
"explorer-capture --drafts --origin <url>" and confirm.
`;

const yes = (answer: string | null) => answer !== null && answer.trim().toLowerCase() === "yes";

function parseHooksArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: { project: { type: "string" }, "claude-dir": { type: "string" }, "discard-drafts": { type: "boolean" }, help: { type: "boolean", short: "h" } },
  }).values;
}

const hasNewline = (s: string) => /[\r\n]/.test(s);

/** Whether `.claude/settings.local.json` looks git-ignored: a bounded read of `.gitignore` files on the path and `.git/info/exclude`. No `git` process. */
async function gitIgnoreWarning(store: StoreAccess, project: string): Promise<string | null> {
  let root: string | null = null;
  for (let dir = project; ; dir = dirname(dir)) {
    if (await store.exists(join(dir, ".git"))) {
      root = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  if (!root) return null;
  const rel = relative(root, project).split(sep).join("/");
  const prefix = rel ? `${rel}/` : "";
  const target = `${prefix}.claude/settings.local.json`;
  const accepted = new Set([target, `/${target}`, `${prefix}.claude/`, `/${prefix}.claude/`, `${prefix}.claude`, `/${prefix}.claude`, "settings.local.json", ".claude/settings.local.json", "/.claude/settings.local.json", ".claude/", ".claude", "*.local.json", ".claude/*.local.json", ".claude/*", "**/settings.local.json"]);
  const files: string[] = [];
  for (let dir = project; ; dir = dirname(dir)) {
    files.push(join(dir, ".gitignore"));
    if (dir === root) break;
  }
  files.push(join(root, ".git", "info", "exclude"));
  for (const f of files) {
    try {
      const text = await store.readText(f, 256 * 1024);
      if (text.split(/\r?\n/).some((l) => accepted.has(l.trim()))) return null;
    } catch {
      // missing or unreadable: not a match
    }
  }
  return "This file does not appear to be git-ignored here. Add it to .gitignore so the hook's paths are not committed.";
}

async function readSettings(store: StoreAccess, file: string): Promise<{ ok: true; exists: boolean; json: Record<string, unknown> } | { ok: false; message: string }> {
  if (!(await store.exists(file))) return { ok: true, exists: false, json: {} };
  let text: string;
  try {
    text = await store.readText(file, MAX_SETTINGS_BYTES);
  } catch {
    return { ok: false, message: `Could not read ${file}. Fix or move it first.` };
  }
  try {
    const json = JSON.parse(text) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, message: `${file} is not a JSON object. Fix or move it first.` };
    return { ok: true, exists: true, json: json as Record<string, unknown> };
  } catch {
    return { ok: false, message: `${file} is not valid JSON. Fix or move it first.` };
  }
}

async function resolveProject(ctx: HooksContext, given: string | undefined): Promise<{ ok: true; project: string } | { ok: false; message: string }> {
  const raw = given ? resolve(ctx.cwd, given) : ctx.cwd;
  let project: string;
  try {
    project = await ctx.store.realPath(raw);
  } catch {
    return { ok: false, message: `Project folder not found: ${raw}` };
  }
  return { ok: true, project };
}

export async function hooksCommand(argv: string[], ctx: HooksContext): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    ctx.io.write(HOOKS_USAGE);
    return sub ? 0 : 1;
  }
  let values: ReturnType<typeof parseHooksArgs>;
  try {
    values = parseHooksArgs(argv.slice(1));
  } catch (e) {
    ctx.io.error(`${e instanceof Error ? e.message.split("\n")[0] : String(e)}\nRun "hooks --help" for usage.\n`);
    return 1;
  }
  if (values.help) {
    ctx.io.write(HOOKS_USAGE);
    return 0;
  }
  const paths = hookPaths(explorerHome(ctx.env, ctx.homeDir));
  switch (sub) {
    case "install":
      return install(ctx, paths, values);
    case "uninstall":
      return uninstall(ctx, paths, values);
    case "pause":
      await ctx.store.mkdirp(paths.hooksDir);
      await ctx.store.writeAtomic(paths.paused, "");
      ctx.io.write("Hooks are paused on this machine. No new drafts will be written until you run: explorer-capture hooks resume\n");
      return 0;
    case "resume":
      await ctx.store.remove(paths.paused);
      ctx.io.write("Hooks are resumed. The next session end or compaction drafts what changed, including anything that changed while paused.\n");
      return 0;
    case "status":
      return status(ctx, paths);
    case "clear":
      return clear(ctx, paths, values);
    default:
      ctx.io.error(`Unknown hooks command "${sub}".\n${HOOKS_USAGE}`);
      return 1;
  }
}

type Values = ReturnType<typeof parseHooksArgs>;

async function install(ctx: HooksContext, paths: HookPaths, values: Values): Promise<number> {
  const { io, store } = ctx;
  if ((ctx.platform ?? process.platform) === "win32") {
    io.error("hooks install supports macOS and Linux (the hook command runs under sh).\n");
    return 1;
  }
  const resolved = await resolveProject(ctx, values.project);
  if (!resolved.ok) {
    io.error(`${resolved.message}\n`);
    return 1;
  }
  const project = resolved.project;
  let home = ctx.homeDir;
  try {
    home = await store.realPath(ctx.homeDir);
  } catch {
    // keep the given path
  }
  if (project === "/" || project === home || project === ctx.homeDir) {
    io.error("Pick one project folder, not your home directory or /. Run this from the project (or pass --project).\n");
    return 1;
  }
  const claudeDir = resolve(ctx.cwd, values["claude-dir"] ?? ctx.env.CLAUDE_CONFIG_DIR ?? join(ctx.homeDir, ".claude"));
  if (!(await store.exists(join(claudeDir, "projects")))) {
    io.error(`Claude Code has not run here yet: ${join(claudeDir, "projects")} does not exist.\n`);
    return 1;
  }
  if ([project, claudeDir, ctx.execPath, ctx.binPath].some(hasNewline)) {
    io.error("A path contains a line break; not installing.\n");
    return 1;
  }
  const memoryDir = memoryDirFor(claudeDir, project);
  const settingsFile = join(project, ".claude", "settings.local.json");
  const command = hookCommand({ execPath: ctx.execPath, binPath: ctx.binPath, project, claudeDir });
  const settings = await readSettings(store, settingsFile);
  if (!settings.ok) {
    io.error(`${settings.message}\n`);
    return 1;
  }
  const existing = findHandlers(settings.json, project);
  const pid = projectId(project);
  let nextSettings: Record<string, unknown>;
  let created: InstallRecord["created"];
  let confirmed = false;
  if (existing.length) {
    if (existing.every((h) => h.command === command)) {
      io.write(`Hooks are already installed for ${project}.\n`);
      return 0;
    }
    io.write(`Hooks are already installed for ${project}, but with a different command (Node or the checkout moved).\nNew command:\n  ${command}\n`);
    if (!yes(await io.ask("Type yes to rewrite it: "))) {
      io.write("Nothing was changed.\n");
      return 0;
    }
    confirmed = true;
    nextSettings = rewriteCommand(settings.json, project, command);
    const prev = (await loadInstalls(store, paths)).projects[pid]?.created;
    created = prev ?? { settingsFile: false, hooks: false, SessionEnd: false, PreCompact: false };
  } else {
    let added: ReturnType<typeof addHandlers>;
    try {
      added = addHandlers(settings.json, command);
    } catch (e) {
      io.error(`${e instanceof SettingsShapeError ? e.message : "The settings file has an unexpected shape"}. Fix or move it first.\n`);
      return 1;
    }
    nextSettings = added.settings;
    created = { settingsFile: !settings.exists, ...added.created };
    const handler = { type: "command", command, timeout: 10 };
    const preview = JSON.stringify({ hooks: { SessionEnd: [{ hooks: [handler] }], PreCompact: [{ hooks: [handler] }] } }, null, 2);
    io.write(`Install Explorer's optional memory hooks for one project:\n  project:        ${project}\n  memory folder:  ${memoryDir}\n  settings file:  ${settingsFile}${settings.exists ? " (exists; your other settings stay as they are)" : " (will be created)"}\n\nThis will be added:\n${preview}\n\n`);
    io.write(`What the hook does: when a Claude Code session in this project ends or compacts, it notes which saved memories in the memory folder are new or changed: file names, sizes and dates only. It never opens a memory file or your conversation, never sends anything, and prints nothing. Drafts are kept in ${paths.draftsDir} until you run explorer-capture --drafts and confirm.\n`);
    const warning = await gitIgnoreWarning(store, project);
    if (warning) io.write(`\nWarning: ${warning}\n`);
    io.write("\nIt takes effect from your next Claude Code session in this project.\n");
  }
  if (!confirmed && !yes(await io.ask("\nType yes to install: "))) {
    io.write("Nothing was changed.\n");
    return 0;
  }
  try {
    await store.mkdirp(dirname(settingsFile), 0o755);
    await store.writeAtomic(settingsFile, stringify(nextSettings), 0o600);
  } catch {
    io.error(`Could not write ${settingsFile}.\n`);
    return 1;
  }
  await store.mkdirp(paths.root);
  await store.mkdirp(paths.hooksDir);
  const installs = await loadInstalls(store, paths);
  installs.projects[pid] = { path: project, settingsFile, command, claudeDir, memoryDir, created, installedAt: (ctx.now ?? (() => new Date()))().toISOString() };
  await saveInstalls(store, paths, installs);
  const hadState = (await loadState(store, paths, pid)).kind === "ok";
  if (!hadState) {
    const baseline = await takeBaseline({ listing: ctx.listing, store, paths, project, claudeDir });
    io.write(`Installed. ${Object.keys(baseline.files).length} existing memories were noted as the starting point; they are not drafted (use explorer-capture to backfill those).\n`);
  } else io.write("Installed.\n");
  return 0;
}

async function uninstall(ctx: HooksContext, paths: HookPaths, values: Values): Promise<number> {
  const { io, store } = ctx;
  const resolved = await resolveProject(ctx, values.project);
  if (!resolved.ok) {
    io.error(`${resolved.message}\n`);
    return 1;
  }
  const project = resolved.project;
  const pid = projectId(project);
  const installs = await loadInstalls(store, paths);
  const record = installs.projects[pid] ?? null;
  const settingsFile = record?.settingsFile ?? join(project, ".claude", "settings.local.json");
  const settings = await readSettings(store, settingsFile);
  if (!settings.ok) {
    io.error(`${settings.message}\n`);
    return 1;
  }
  const found = findHandlers(settings.json, project);
  if (!found.length && !record) {
    io.write("Nothing to remove: no Explorer hooks are installed for this project.\n");
    return 0;
  }
  if (found.length) {
    io.write(`Remove ${found.length} Explorer hook${found.length === 1 ? "" : "s"} from ${settingsFile}:\n`);
    for (const f of found) io.write(`  ${f.event}: ${f.command}\n`);
    io.write("Everything else in that file stays as it is.\n");
  } else io.write(`The settings file has no Explorer hooks left; this clears Explorer's record for ${project}.\n`);
  if (!yes(await io.ask("Type yes to uninstall: "))) {
    io.write("Nothing was changed.\n");
    return 0;
  }
  if (found.length) {
    const { settings: next } = removeHandlers(settings.json, project, record?.created ?? null);
    await store.writeAtomic(settingsFile, stringify(next));
  }
  if (record) {
    delete installs.projects[pid];
    await saveInstalls(store, paths, installs);
  }
  await store.remove(paths.state(pid));
  let kept = (await listProjectDraftFiles(store, paths, pid)).length;
  if (values["discard-drafts"]) {
    await clearDrafts(store, paths, pid);
    kept = 0;
  }
  io.write(`Uninstalled. ${kept ? `${kept} pending draft${kept === 1 ? " is" : "s are"} kept; run explorer-capture --drafts to confirm them, or hooks clear to delete them.\n` : "No drafts are pending.\n"}`);
  return 0;
}

async function status(ctx: HooksContext, paths: HookPaths): Promise<number> {
  const { io, store } = ctx;
  const installs = await loadInstalls(store, paths);
  const entries = Object.entries(installs.projects);
  if (!entries.length) io.write("Hooks are not installed.\n");
  for (const [pid, rec] of entries) {
    const settings = await readSettings(store, rec.settingsFile);
    const present = settings.ok ? findHandlers(settings.json, rec.path).length > 0 : false;
    const scriptOk = (await store.exists(firstQuoted(rec.command, 0))) && (await store.exists(firstQuoted(rec.command, 1)));
    const drafts = await scanDrafts(store, paths, pid);
    const pending = new Set(drafts.drafts.flatMap((d) => d.draft.files.map((f) => f.fileName))).size;
    const loaded = await loadState(store, paths, pid);
    const state = loaded.kind === "ok" ? loaded.state : null;
    io.write(`Project ${rec.path}\n  settings file: ${rec.settingsFile} (${present ? "entries present" : "ENTRIES MISSING"})\n  command: ${scriptOk ? "Node and script found" : "STALE: Node or the checkout path no longer exists; uninstall, then install again"}\n  pending: ${drafts.drafts.length} draft${drafts.drafts.length === 1 ? "" : "s"}, ${pending} file${pending === 1 ? "" : "s"}\n`);
    io.write(`  last trigger: ${state?.lastTriggerAt ?? "never"}\n  drafts not written because the queue was full: ${state?.counters.overflow ?? 0}\n  files left out because their name looks like a secret: ${state?.counters.skippedSecretNames ?? 0}\n  last error: ${state?.lastError ?? (loaded.kind === "invalid" ? "STATE_INVALID" : "none")}\n`);
  }
  io.write(`Paused: ${(await store.exists(paths.paused)) ? "yes" : "no"}\n`);
  io.write("Claude Code's own disableAllHooks setting or a managed-hooks-only policy can also turn hooks off; this command cannot see those.\n");
  return 0;
}

/** The n-th single-quoted word of a command built by `hookCommand`. */
function firstQuoted(command: string, n: number): string {
  const words: string[] = [];
  const re = /'((?:[^']|'\\'')*)'/g;
  for (let m = re.exec(command); m; m = re.exec(command)) words.push(m[1]!.replace(/'\\''/g, "'"));
  return words[n] ?? "";
}

async function clear(ctx: HooksContext, paths: HookPaths, values: Values): Promise<number> {
  const { io, store } = ctx;
  let pids: string[];
  if (values.project) {
    const resolved = await resolveProject(ctx, values.project);
    if (!resolved.ok) {
      io.error(`${resolved.message}\n`);
      return 1;
    }
    pids = [projectId(resolved.project)];
  } else pids = (await store.listDir(paths.draftsDir)).filter((e) => e.isDir && !e.isSymlink).map((e) => e.name);
  let total = 0;
  for (const pid of pids) total += (await listProjectDraftFiles(store, paths, pid)).length;
  if (!total) {
    io.write("No pending drafts.\n");
    return 0;
  }
  if (!yes(await io.ask(`Delete ${total} pending draft${total === 1 ? "" : "s"}${values.project ? "" : " across all projects"}? They only hold file names. Type yes: `))) {
    io.write("Nothing was deleted.\n");
    return 0;
  }
  for (const pid of pids) await clearDrafts(store, paths, pid);
  io.write(`Deleted ${total} draft${total === 1 ? "" : "s"}.\n`);
  return 0;
}

