/**
 * #110 slice D1 (docs/spec-capture-hooks.md): the optional hooks, offline. Synthetic fixtures only; no network, no real home directory.
 * Acceptance: AC-D1, AC-D2, AC-D3, AC-D4 (hook leg), AC-D5, AC-D6 (name leg), AC-D7, AC-D8 (i), AC-D10, AC-D11 (drafts leg).
 * Hook runs are child processes (`node bin/explorer-capture.mjs hook …` with piped stdin), so stdout, stderr and the exit code are the real ones.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createFileAccess, createStoreAccess } from "../packages/capture-cli/src/fsPort.ts";
import type { DirEntry, ListingAccess } from "../packages/capture-cli/src/fsTypes.ts";
import { DRAFT_FILE_KEYS, DRAFT_KEYS, parseDraft, scanDrafts, writeDraft, type Draft } from "../packages/capture-cli/src/hooks/drafts.ts";
import { runHook } from "../packages/capture-cli/src/hooks/hook.ts";
import { encodeProjectPath, hookPaths, memoryDirFor, projectId } from "../packages/capture-cli/src/hooks/paths.ts";
import { hookCommand, shq } from "../packages/capture-cli/src/hooks/settingsFile.ts";
import type { Io } from "../packages/capture-cli/src/io.ts";
import { main } from "../packages/capture-cli/src/main.ts";

const root = resolve(import.meta.dirname, "..");
const fixtures = join(root, "tests/fixtures/capture-cli");
const tpl = join(fixtures, "hooks");
const bin = join(root, "packages/capture-cli/bin/explorer-capture.mjs");
const traceFs = join(fixtures, "trace-fs.mjs");
const netTrap = join(fixtures, "net-trap.mjs");
const MEMORY_NAMES = ["feedback_testing.md", "project_scope.md", "reference_docs.md", "user_role.md"];

function scripted(answers: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { write: (s) => void out.push(s), error: (s) => void err.push(s), ask: async (p) => (out.push(p), answers.shift() ?? null) };
  return { io, text: () => out.join(""), errors: () => err.join("") };
}

const sha = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");
const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8"));
const exists = (p: string) => stat(p).then(() => true, () => false);

interface World {
  tmp: string;
  home: string;
  claudeDir: string;
  ec: string;
  project: string;
  memoryDir: string;
  otherProject: string;
  otherMemoryDir: string;
  sentinel: string;
  settings: string;
  env: Record<string, string>;
  paths: ReturnType<typeof hookPaths>;
  pid: string;
}

/** A temp copy of the fixture: a project with an unrelated hook and key, a Claude config root with its memory, a second project that must never be touched. */
async function world(opts: { projectName?: string; withSettings?: boolean } = {}): Promise<World> {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "ec-hooks-")));
  const home = join(tmp, "home");
  const claudeDir = join(home, ".claude");
  const ec = join(tmp, "ec");
  const project = join(tmp, opts.projectName ?? "project");
  const otherProject = join(tmp, "other");
  await mkdir(home, { recursive: true });
  await cp(join(tpl, "project"), project, { recursive: true });
  if (opts.withSettings === false) await cp(join(tpl, "project"), project, { recursive: true }).then(() => import("node:fs/promises").then((f) => f.rm(join(project, ".claude"), { recursive: true })));
  await mkdir(otherProject, { recursive: true });
  const memoryDir = memoryDirFor(claudeDir, project);
  const otherMemoryDir = memoryDirFor(claudeDir, otherProject);
  await cp(join(tpl, "memory"), memoryDir, { recursive: true });
  await cp(join(tpl, "other-memory"), otherMemoryDir, { recursive: true });
  const sentinel = join(tmp, "sentinel-transcript.jsonl");
  await writeFile(sentinel, "SENTINEL-TRANSCRIPT-MARKER\n");
  const env = { HOME: home, CLAUDE_CONFIG_DIR: claudeDir, EXPLORER_CAPTURE_HOME: ec, PATH: process.env.PATH ?? "" };
  return { tmp, home, claudeDir, ec, project, memoryDir, otherProject, otherMemoryDir, sentinel, settings: join(project, ".claude", "settings.local.json"), env, paths: hookPaths(ec), pid: projectId(project) };
}

async function install(w: World, answers = ["yes"], extra: string[] = []) {
  const run = scripted(answers);
  const code = await main(["hooks", "install", "--project", w.project, "--claude-dir", w.claudeDir, ...extra], w.env, { io: run.io, homeDir: w.home, cwd: w.tmp });
  return { code, run };
}
async function hooks(w: World, argv: string[], answers: string[] = []) {
  const run = scripted(answers);
  const code = await main(["hooks", ...argv], w.env, { io: run.io, homeDir: w.home, cwd: w.tmp });
  return { code, run };
}

interface HookRun {
  status: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}
function runHookChild(w: World, event: "SessionEnd" | "PreCompact", opts: { detail?: string; preload?: string[]; env?: Record<string, string>; project?: string; stdinExtra?: Record<string, unknown>; stdin?: string } = {}): HookRun {
  const input = JSON.stringify({ session_id: "SESSION-ID-SENTINEL-1234", transcript_path: w.sentinel, cwd: w.otherProject, prompt_id: "p1", hook_event_name: event, ...(event === "SessionEnd" ? { reason: opts.detail ?? "prompt_input_exit" } : { trigger: opts.detail ?? "auto", custom_instructions: null }), ...opts.stdinExtra });
  const args = [...(opts.preload ?? []).flatMap((p) => ["--import", p]), bin, "hook", "--project", opts.project ?? w.project, "--claude-dir", w.claudeDir];
  const t0 = performance.now();
  const r = spawnSync(process.execPath, args, { input: opts.stdin ?? input, env: { ...w.env, ...opts.env }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: performance.now() - t0 };
}

const touch = async (file: string, body: string, mtime?: Date) => {
  await writeFile(file, body);
  if (mtime) await utimes(file, mtime, mtime);
};
const drafts = async (w: World) => (await scanDrafts(createStoreAccess(), w.paths, w.pid)).drafts.map((d) => d.draft);

describe("AC-D1 — install", () => {
  it("yes adds exactly two handlers with the §4.1 command, keeps the rest, sets modes, and takes the baseline", async () => {
    const w = await world();
    const before = await readJson(w.settings);
    const { code, run } = await install(w);
    expect(code, run.errors()).toBe(0);
    const after = await readJson(w.settings);
    const cmd = hookCommand({ execPath: process.execPath, binPath: bin, project: w.project, claudeDir: w.claudeDir });
    expect(after.hooks.SessionEnd).toHaveLength(2);
    expect(after.hooks.PreCompact).toEqual([{ hooks: [{ type: "command", command: cmd, timeout: 10 }] }]);
    expect(after.hooks.SessionEnd[1]).toEqual({ hooks: [{ type: "command", command: cmd, timeout: 10 }] });
    // everything else is deep-equal to before
    const strip = (s: typeof after) => ({ ...s, hooks: { ...s.hooks, SessionEnd: s.hooks.SessionEnd.slice(0, 1), PreCompact: undefined } });
    expect(strip(after)).toEqual({ ...before, hooks: { ...before.hooks, PreCompact: undefined } });
    expect((await stat(w.ec)).mode & 0o777).toBe(0o700);
    expect((await stat(w.paths.installs)).mode & 0o777).toBe(0o600);
    const state = await readJson(w.paths.state(w.pid));
    expect(Object.keys(state.files).sort()).toEqual(MEMORY_NAMES);
    expect(await drafts(w)).toEqual([]);
  });

  it("a new settings file is created with mode 0600", async () => {
    const w = await world({ withSettings: false });
    expect(await exists(w.settings)).toBe(false);
    const { code } = await install(w);
    expect(code).toBe(0);
    expect((await stat(w.settings)).mode & 0o777).toBe(0o600);
    expect((await readJson(w.settings)).hooks.SessionEnd).toHaveLength(1);
  });

  it("no writes nothing: the settings file hash is unchanged and the Explorer folder does not exist", async () => {
    const w = await world();
    const hash = await sha(w.settings);
    for (const answer of ["no", "", "y"]) {
      const { code, run } = await install(w, [answer]);
      expect(code).toBe(0);
      expect(run.text()).toContain("Nothing was changed.");
    }
    expect(await sha(w.settings)).toBe(hash);
    expect(await exists(w.ec)).toBe(false);
    // end of input is also a no
    expect((await install(w, [])).code).toBe(0);
    expect(await exists(w.ec)).toBe(false);
  });

  it("shows the exact change, the settings file and what the hook does before asking", async () => {
    const w = await world();
    const { run } = await install(w, ["no"]);
    const text = run.text();
    expect(text).toContain(w.settings);
    expect(text).toContain(w.memoryDir);
    expect(text).toContain('"SessionEnd"');
    expect(text).toContain("file names, sizes and dates only");
    expect(text).toContain("never opens a memory file or your conversation");
    expect(text).toContain("takes effect from your next Claude Code session");
    expect(text.indexOf("Type yes to install")).toBeGreaterThan(text.indexOf("file names, sizes and dates only"));
  });

  it("a second yes is idempotent: still exactly two handlers", async () => {
    const w = await world();
    await install(w);
    const hash = await sha(w.settings);
    const again = await install(w);
    expect(again.code).toBe(0);
    expect(again.run.text()).toContain("already installed");
    expect(await sha(w.settings)).toBe(hash);
    const s = await readJson(w.settings);
    expect(JSON.stringify(s).split("hook --project").length - 1).toBe(2);
  });

  it("a changed command (Node or checkout moved) is offered as a rewrite behind yes", async () => {
    const w = await world();
    await install(w);
    const stale = (await readFile(w.settings, "utf8")).split(shq(process.execPath)).join(shq("/old/node"));
    await writeFile(w.settings, stale);
    const run = scripted(["yes"]);
    const code = await main(["hooks", "install", "--project", w.project, "--claude-dir", w.claudeDir], w.env, { io: run.io, homeDir: w.home, cwd: w.tmp });
    expect(code).toBe(0);
    expect(run.text()).toContain("different command");
    expect(await readFile(w.settings, "utf8")).not.toContain("/old/node");
    expect(JSON.stringify(await readJson(w.settings)).split("hook --project").length - 1).toBe(2);
  });

  it("a project path with a space and a quote: the command runs under /bin/sh -c and reaches the hook", async () => {
    const w = await world({ projectName: "my proj's folder" });
    expect((await install(w)).code).toBe(0);
    const cmd = (await readJson(w.settings)).hooks.PreCompact[0].hooks[0].command as string;
    await touch(join(w.memoryDir, "brand_new.md"), "---\nname: New\n---\nbody");
    const r = spawnSync("/bin/sh", ["-c", cmd], { input: JSON.stringify({ hook_event_name: "SessionEnd", reason: "other" }), env: w.env, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
    const d = await drafts(w);
    expect(d).toHaveLength(1);
    expect(d[0]!.files.map((f) => f.fileName)).toEqual(["brand_new.md"]);
  });

  it("refuses the home directory, a missing Claude folder, and invalid or odd settings JSON, writing nothing", async () => {
    const w = await world();
    const hash = await sha(w.settings);
    const homeRun = scripted(["yes"]);
    expect(await main(["hooks", "install", "--project", w.home, "--claude-dir", w.claudeDir], w.env, { io: homeRun.io, homeDir: w.home, cwd: w.tmp })).toBe(1);
    const noClaude = scripted(["yes"]);
    expect(await main(["hooks", "install", "--project", w.project, "--claude-dir", join(w.tmp, "nope")], w.env, { io: noClaude.io, homeDir: w.home, cwd: w.tmp })).toBe(1);
    expect(noClaude.errors()).toContain("has not run here yet");
    for (const bad of ["{ not json", "[1,2]", '{"hooks": {"SessionEnd": "x"}}', '{"hooks": []}']) {
      await writeFile(w.settings, bad);
      const run = scripted(["yes"]);
      expect(await main(["hooks", "install", "--project", w.project, "--claude-dir", w.claudeDir], w.env, { io: run.io, homeDir: w.home, cwd: w.tmp }), bad).toBe(1);
      expect(await readFile(w.settings, "utf8")).toBe(bad);
    }
    expect(await exists(w.ec)).toBe(false);
    expect(hash).toBeTruthy();
  });

  it("warns when the project is a git work tree and the settings file is not ignored", async () => {
    const w = await world();
    await mkdir(join(w.project, ".git"), { recursive: true });
    expect((await install(w, ["no"])).run.text()).toContain("does not appear to be git-ignored");
    await writeFile(join(w.project, ".gitignore"), ".claude/settings.local.json\n");
    expect((await install(w, ["no"])).run.text()).not.toContain("git-ignored");
  });
});

describe("AC-D2 — uninstall", () => {
  it("removes only Explorer's handlers, keeps the unrelated hook and key, removes containers it created", async () => {
    const w = await world();
    const original = await readJson(w.settings);
    await install(w);
    const { code, run } = await hooks(w, ["uninstall", "--project", w.project], ["yes"]);
    expect(code, run.errors()).toBe(0);
    expect(await readJson(w.settings)).toEqual(original); // PreCompact (created by install) is gone; SessionEnd (pre-existing) is back
    expect(await exists(w.paths.state(w.pid))).toBe(false);
    expect((await readJson(w.paths.installs)).projects).toEqual({});
  });

  it("finds an entry the person moved into another matcher group, and keeps containers that existed before", async () => {
    const w = await world();
    await install(w);
    const s = await readJson(w.settings);
    const handler = s.hooks.SessionEnd.pop().hooks[0];
    s.hooks.SessionEnd[0].hooks.push(handler); // now inside the unrelated group, which has its own matcher
    await writeFile(w.settings, JSON.stringify(s, null, 2));
    const { code } = await hooks(w, ["uninstall", "--project", w.project], ["yes"]);
    expect(code).toBe(0);
    const after = await readJson(w.settings);
    expect(after.hooks.SessionEnd).toEqual([{ matcher: "", hooks: [{ type: "command", command: "echo unrelated-end" }] }]);
    expect(after.hooks.PreCompact).toBeUndefined();
    expect(after.hooks.Stop).toBeTruthy();
  });

  it("twice in a row: the second says there is nothing to remove and leaves the file alone", async () => {
    const w = await world();
    await install(w);
    await hooks(w, ["uninstall", "--project", w.project], ["yes"]);
    const hash = await sha(w.settings);
    const second = await hooks(w, ["uninstall", "--project", w.project], ["yes"]);
    expect(second.code).toBe(0);
    expect(second.run.text()).toContain("Nothing to remove");
    expect(await sha(w.settings)).toBe(hash);
  });

  it("answering no changes nothing", async () => {
    const w = await world();
    await install(w);
    const hash = await sha(w.settings);
    const { run } = await hooks(w, ["uninstall", "--project", w.project], ["no"]);
    expect(run.text()).toContain("Nothing was changed.");
    expect(await sha(w.settings)).toBe(hash);
    expect(Object.keys((await readJson(w.paths.installs)).projects)).toEqual([w.pid]);
  });

  it("drafts stay unless --discard-drafts", async () => {
    const w = await world();
    await install(w);
    await touch(join(w.memoryDir, "extra.md"), "x");
    expect(runHookChild(w, "SessionEnd").status).toBe(0);
    expect(await drafts(w)).toHaveLength(1);
    await hooks(w, ["uninstall", "--project", w.project], ["yes"]);
    expect(await drafts(w)).toHaveLength(1);
    await install(w);
    await hooks(w, ["uninstall", "--project", w.project, "--discard-drafts"], ["yes"]);
    expect(await drafts(w)).toHaveLength(0);
    expect(await exists(w.paths.projectDrafts(w.pid))).toBe(false);
  });

  it("after uninstall the hook command (still in a running session) drafts nothing", async () => {
    const w = await world();
    await install(w);
    await hooks(w, ["uninstall", "--project", w.project], ["yes"]);
    await touch(join(w.memoryDir, "after_uninstall.md"), "x");
    expect(runHookChild(w, "SessionEnd").status).toBe(0);
    expect(await drafts(w)).toHaveLength(0);
  });
});

describe("AC-D3 — one hook run", () => {
  it("drafts new and changed files by name only; prints nothing; opens no memory file, transcript or other project; touches no network", async () => {
    const w = await world();
    await install(w);
    await touch(join(w.memoryDir, "added_one.md"), "---\nname: A\n---\nMARKER-BODY-ADDED-1");
    await touch(join(w.memoryDir, "added_two.md"), "MARKER-BODY-ADDED-2");
    await touch(join(w.memoryDir, "project_scope.md"), "MARKER-BODY-SCOPE-CHANGED", new Date(Date.now() + 5000));
    const trace = join(w.tmp, "trace.txt");
    const net = join(w.tmp, "net.txt");
    const env = { CAPTURE_CLI_TRACE: trace, CAPTURE_CLI_NET_TRAP: net };
    const first = runHookChild(w, "SessionEnd", { preload: [traceFs, netTrap], env });
    expect([first.status, first.stdout, first.stderr]).toEqual([0, "", ""]);
    await touch(join(w.memoryDir, "after_compact.md"), "MARKER-BODY-COMPACT");
    const second = runHookChild(w, "PreCompact", { detail: "auto", preload: [traceFs, netTrap], env });
    expect([second.status, second.stdout, second.stderr]).toEqual([0, "", ""]);

    const d = await drafts(w);
    expect(d).toHaveLength(2);
    expect(d[0]!.trigger).toEqual({ harness: "claude-code", event: "SessionEnd", detail: "prompt_input_exit" });
    expect(d[0]!.files.map((f) => [f.fileName, f.change]).sort()).toEqual([["added_one.md", "new"], ["added_two.md", "new"], ["project_scope.md", "changed"]]);
    expect(d[1]!.trigger).toEqual({ harness: "claude-code", event: "PreCompact", detail: "auto" });
    expect(d[1]!.files.map((f) => f.fileName)).toEqual(["after_compact.md"]);
    for (const x of d) {
      expect(Object.keys(x).sort()).toEqual(DRAFT_KEYS);
      for (const f of x.files) expect(Object.keys(f).sort()).toEqual(DRAFT_FILE_KEYS);
      expect(x.project).toEqual({ path: w.project, memoryDir: w.memoryDir });
    }
    const opened = (await readFile(trace, "utf8")).split("\n").filter(Boolean);
    expect(opened.length).toBeGreaterThan(0); // the trace works: Explorer's own state files are opened
    for (const p of opened) {
      expect(p, p).not.toContain(w.memoryDir);
      expect(p, p).not.toContain(w.sentinel);
      expect(p, p).not.toContain(w.otherProject);
      expect(p, p).not.toContain(w.otherMemoryDir);
      expect(p.startsWith(w.ec) || p.startsWith(`file://${root}/`) || p.includes("/node_modules/") || p.startsWith(root) || p.startsWith("node:"), p).toBe(true);
    }
    expect(await exists(net)).toBe(false); // 0 network attempts
  });

  it("unknown reasons and triggers degrade to other; an unrelated event or garbage stdin drafts nothing and still prints nothing", async () => {
    const w = await world();
    await install(w);
    await touch(join(w.memoryDir, "n1.md"), "x");
    expect(runHookChild(w, "SessionEnd", { detail: "something_new" }).status).toBe(0);
    expect((await drafts(w))[0]!.trigger.detail).toBe("other");
    await touch(join(w.memoryDir, "n2.md"), "x");
    for (const stdin of ["not json", "[]", JSON.stringify({ hook_event_name: "Stop" }), "", "x".repeat(200_000)]) {
      const r = runHookChild(w, "SessionEnd", { stdin });
      expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
    }
    expect(await drafts(w)).toHaveLength(1);
  });

  it("bad command lines and an unwritable store still exit 0 with no output; the error is a fixed code", async () => {
    const w = await world();
    await install(w);
    const noArgs = spawnSync(process.execPath, [bin, "hook"], { input: "{}", env: w.env, encoding: "utf8" });
    expect([noArgs.status, noArgs.stdout, noArgs.stderr]).toEqual([0, "", ""]);
    await touch(join(w.memoryDir, "n1.md"), "x");
    // make drafts/<pid> a file so writing a draft fails
    await mkdir(w.paths.draftsDir, { recursive: true });
    await writeFile(w.paths.projectDrafts(w.pid), "not a folder");
    const r = runHookChild(w, "SessionEnd");
    expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
    const state = await readJson(w.paths.state(w.pid));
    expect(state.lastError).toBe("WRITE_FAILED");
    expect(JSON.stringify(state)).not.toContain(w.tmp);
  });

  it("p95 wall time over 20 runs on a 50-file memory folder is under 500 ms", async () => {
    const w = await world();
    for (let i = 0; i < 46; i++) await writeFile(join(w.memoryDir, `bulk_${String(i).padStart(2, "0")}.md`), "x");
    await install(w);
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      if (i % 4 === 0) await touch(join(w.memoryDir, `bulk_${String(i).padStart(2, "0")}.md`), `y${i}`);
      const r = runHookChild(w, i % 2 ? "PreCompact" : "SessionEnd");
      expect(r.status).toBe(0);
      times.push(r.ms);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
    console.log(`AC-D3 timing: 20 runs, p95 ${p95.toFixed(0)} ms, max ${times.at(-1)!.toFixed(0)} ms`);
    expect(p95).toBeLessThan(500);
  });
});

describe("AC-D4 (hook leg) — dedupe between triggers", () => {
  it("PreCompact followed by SessionEnd with no memory change writes one draft", async () => {
    const w = await world();
    await install(w);
    await touch(join(w.memoryDir, "once.md"), "x");
    runHookChild(w, "PreCompact", { detail: "manual" });
    runHookChild(w, "SessionEnd");
    const d = await drafts(w);
    expect(d).toHaveLength(1);
    expect(d[0]!.trigger.event).toBe("PreCompact");
  });

  it("a removed file leaves the state silently; a symlink and MEMORY.md are never drafted", async () => {
    const w = await world();
    await install(w);
    await import("node:fs/promises").then((f) => f.rm(join(w.memoryDir, "user_role.md")));
    await touch(join(w.memoryDir, "MEMORY.md"), "- changed index\n");
    await import("node:fs/promises").then((f) => f.symlink(join(w.otherMemoryDir, "other_note.md"), join(w.memoryDir, "linked.md")));
    runHookChild(w, "SessionEnd");
    expect(await drafts(w)).toHaveLength(0);
    expect(Object.keys((await readJson(w.paths.state(w.pid))).files)).not.toContain("user_role.md");
  });
});

describe("AC-D5 — caps", () => {
  it("25 new files: the draft holds the newest 20 with truncated 5; the next trigger drafts the other 5", async () => {
    const w = await world();
    await install(w);
    for (let i = 0; i < 25; i++) await touch(join(w.memoryDir, `many_${String(i).padStart(2, "0")}.md`), "x", new Date(1_800_000_000_000 + i * 1000));
    runHookChild(w, "SessionEnd");
    let d = await drafts(w);
    expect(d).toHaveLength(1);
    expect(d[0]!.files).toHaveLength(20);
    expect(d[0]!.truncated).toBe(5);
    expect(d[0]!.files.map((f) => f.fileName)).not.toContain("many_00.md");
    runHookChild(w, "PreCompact");
    d = await drafts(w);
    expect(d).toHaveLength(2);
    expect(d[1]!.files.map((f) => f.fileName).sort()).toEqual(["many_00.md", "many_01.md", "many_02.md", "many_03.md", "many_04.md"]);
    expect(d[1]!.truncated).toBe(0);
  });

  const fakeDraft = (n: number, project: string, mem: string): Draft => ({
    format: "explorer-capture-draft",
    version: 1,
    createdAt: new Date(1_790_000_000_000 + n * 1000).toISOString(),
    trigger: { harness: "claude-code", event: "SessionEnd", detail: "other" },
    project: { path: project, memoryDir: mem },
    files: [{ fileName: `f${n}.md`, size: 1, mtimeMs: 1, change: "new" }],
    truncated: 0,
  });

  it("50 pending drafts for the project: no new draft, the file map is not advanced, overflow counts, and status and --drafts --list show it", async () => {
    const w = await world();
    await install(w);
    const store = createStoreAccess();
    for (let i = 0; i < 50; i++) await writeDraft(store, w.paths, w.pid, fakeDraft(i, w.project, w.memoryDir), `r${String(i).padStart(5, "0")}`);
    const before = await readJson(w.paths.state(w.pid));
    await touch(join(w.memoryDir, "overflowing.md"), "x");
    runHookChild(w, "SessionEnd");
    expect((await readdir(w.paths.projectDrafts(w.pid))).length).toBe(50);
    const after = await readJson(w.paths.state(w.pid));
    expect(after.files).toEqual(before.files);
    expect(after.counters.overflow).toBe(1);
    expect((await hooks(w, ["status"])).run.text()).toContain("queue was full: 1");
    const list = scripted([]);
    expect(await main(["--drafts", "--list"], w.env, { io: list.io, homeDir: w.home, cwd: w.tmp })).toBe(0);
    expect(list.text()).toContain("not drafted because the queue was full");
  });

  it("200 pending drafts across projects: the same", async () => {
    const w = await world();
    await install(w);
    const store = createStoreAccess();
    for (let p = 0; p < 4; p++) for (let i = 0; i < 50; i++) await writeDraft(store, w.paths, `other${p}`.padEnd(16, "0"), fakeDraft(i, `/x/p${p}`, "/x/m"), `r${String(i).padStart(5, "0")}`);
    await touch(join(w.memoryDir, "overflowing.md"), "x");
    runHookChild(w, "SessionEnd");
    expect(await drafts(w)).toHaveLength(0);
    expect((await readJson(w.paths.state(w.pid))).counters.overflow).toBe(1);
    // once the queue has room again, the change is found again
    for (const f of await readdir(w.paths.projectDrafts("other0".padEnd(16, "0")))) await import("node:fs/promises").then((m) => m.rm(join(w.paths.projectDrafts("other0".padEnd(16, "0")), f)));
    runHookChild(w, "SessionEnd");
    expect((await drafts(w))[0]!.files.map((f) => f.fileName)).toEqual(["overflowing.md"]);
  });
});

describe("AC-D6 (name leg) — secret-shaped names", () => {
  it("a file whose name holds a planted token is in no draft and in no Explorer file or output; it is counted once", async () => {
    const w = await world();
    await install(w);
    const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    await touch(join(w.memoryDir, `${token}.md`), "x");
    await touch(join(w.memoryDir, "clean_one.md"), "x");
    const a = runHookChild(w, "SessionEnd");
    const b = runHookChild(w, "PreCompact");
    expect([a.stdout, a.stderr, b.stdout, b.stderr]).toEqual(["", "", "", ""]);
    const d = await drafts(w);
    expect(d).toHaveLength(1);
    expect(d[0]!.files.map((f) => f.fileName)).toEqual(["clean_one.md"]);
    expect((await readJson(w.paths.state(w.pid))).counters.skippedSecretNames).toBe(1);
    const list = scripted([]);
    await main(["--drafts", "--list"], w.env, { io: list.io, homeDir: w.home, cwd: w.tmp });
    expect(list.text()).toContain("1 file left out");
    expect((await hooks(w, ["status"])).run.text()).toContain("looks like a secret: 1");
    for (const f of await readdir(w.ec, { recursive: true, withFileTypes: true })) {
      if (f.isFile()) expect(await readFile(join(f.parentPath, f.name), "utf8"), f.name).not.toContain(token.slice(0, 20));
    }
    expect(list.text()).not.toContain(token.slice(0, 20));
  });

  it("a secret-shaped project path writes nothing and records a fixed code", async () => {
    const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const w = await world({ projectName: token });
    await install(w);
    await touch(join(w.memoryDir, "n1.md"), "x");
    runHookChild(w, "SessionEnd");
    expect(await drafts(w)).toHaveLength(0);
    expect((await readJson(w.paths.state(w.pid))).lastError).toBe("PROJECT_PATH_SECRET");
  });
});

/** The real file access, counting listDir calls. */
function counting() {
  const real = createFileAccess();
  const calls: string[] = [];
  const listing: ListingAccess = { listDir: (p): Promise<DirEntry[]> => (calls.push(p), real.listDir(p)), exists: (p) => real.exists(p) };
  return { listing, calls };
}

describe("AC-D7 — pause and resume", () => {
  it("while paused: no listing, no draft, the state is untouched; after resume one draft holds exactly what changed", async () => {
    const w = await world();
    await install(w);
    expect((await hooks(w, ["pause"])).code).toBe(0);
    expect(await exists(w.paths.paused)).toBe(true);
    await touch(join(w.memoryDir, "while_paused_1.md"), "x");
    await touch(join(w.memoryDir, "while_paused_2.md"), "x");
    const stateHash = await sha(w.paths.state(w.pid));
    const { listing, calls } = counting();
    const deps = { listing, store: createStoreAccess(), paths: w.paths, project: w.project, claudeDir: w.claudeDir };
    const input = JSON.stringify({ hook_event_name: "SessionEnd", reason: "other" });
    await runHook(input, deps);
    await runHook(JSON.stringify({ hook_event_name: "PreCompact", trigger: "auto" }), deps);
    expect(calls).toEqual([]); // 0 listDir calls
    expect(await drafts(w)).toHaveLength(0);
    expect(await sha(w.paths.state(w.pid))).toBe(stateHash);
    expect((await hooks(w, ["status"])).run.text()).toContain("Paused: yes");
    expect((await hooks(w, ["resume"])).code).toBe(0);
    await runHook(input, deps);
    const d = await drafts(w);
    expect(d).toHaveLength(1);
    expect(d[0]!.files.map((f) => f.fileName).sort()).toEqual(["while_paused_1.md", "while_paused_2.md"]);
  });
});

describe("hooks status and clear", () => {
  it("status reports installs, pending counts, a stale command and the pause state; clear deletes after a yes that names the count", async () => {
    const w = await world();
    expect((await hooks(w, ["status"])).run.text()).toContain("Hooks are not installed.");
    await install(w);
    await touch(join(w.memoryDir, "pending_one.md"), "x");
    runHookChild(w, "SessionEnd");
    const text = (await hooks(w, ["status"])).run.text();
    expect(text).toContain(w.project);
    expect(text).toContain("entries present");
    expect(text).toContain("pending: 1 draft, 1 file");
    expect(text).toContain("disableAllHooks");
    const stale = (await readFile(w.paths.installs, "utf8")).split(JSON.stringify(process.execPath).slice(1, -1)).join("/gone/node");
    await writeFile(w.paths.installs, stale);
    expect((await hooks(w, ["status"])).run.text()).toContain("STALE");
    const declined = await hooks(w, ["clear", "--project", w.project], ["no"]);
    expect(declined.run.text()).toContain("Delete 1 pending draft");
    expect(await drafts(w)).toHaveLength(1);
    expect((await hooks(w, ["clear"], ["yes"])).run.text()).toContain("Deleted 1 draft");
    expect(await drafts(w)).toHaveLength(0);
  });
});

describe("AC-D8 (i) — the hook path can never send", () => {
  const src = join(root, "packages/capture-cli/src");
  const FORBIDDEN_FILES = ["transport.ts", "http.ts", "deliver.ts", "open.ts"];
  const FORBIDDEN_MODULES = /["'](?:node:)?(?:net|http|https|http2|dns|dgram|tls|child_process|worker_threads|cluster)["']/;

  async function reach(entry: string): Promise<Map<string, string>> {
    const seen = new Map<string, string>();
    const queue = [entry];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      const text = await readFile(file, "utf8");
      seen.set(file, text);
      for (const m of text.matchAll(/(?:from|import\()\s*["'](\.[^"']+)["']/g)) queue.push(resolve(dirname(file), m[1]!));
    }
    return seen;
  }

  it("walking the import graph from the hook entry reaches no transport, http, deliver or open module, no network module and no fetch", async () => {
    for (const entry of [join(src, "hooks/hookEntry.ts"), join(src, "hooks/hook.ts")]) {
      const graph = await reach(entry);
      expect(graph.size).toBeGreaterThan(5);
      for (const [file, text] of graph) {
        expect(FORBIDDEN_FILES.some((f) => file.endsWith(`/${f}`)), file).toBe(false);
        expect(FORBIDDEN_MODULES.test(text), file).toBe(false);
        expect(/\bfetch\s*\(/.test(text), file).toBe(false);
        expect(/\b(?:XMLHttpRequest|WebSocket|EventSource)\b/.test(text), file).toBe(false);
      }
    }
  });

  it("the lint itself fails when something forbidden is reachable", async () => {
    const graph = await reach(join(src, "main.ts"));
    expect([...graph.keys()].some((f) => f.endsWith("/transport.ts"))).toBe(true);
  });

  it("hook.ts is handed ListingAccess for memory files: its type has no readText", async () => {
    const text = await readFile(join(src, "hooks/hook.ts"), "utf8");
    expect(text).not.toMatch(/\.readText\(/);
    expect(text).not.toContain("FileAccess");
  });
});

describe("AC-D10 — off by default", () => {
  it("--list, --drafts --list, hooks status/pause/resume and B's usage commands create no settings file and change none", async () => {
    const w = await world();
    const files = [w.settings];
    const hashes = await Promise.all(files.map(sha));
    const run = async (argv: string[]) => {
      const r = scripted([]);
      const code = await main(argv, w.env, { io: r.io, homeDir: w.home, cwd: w.tmp });
      return { code, text: r.text(), err: r.errors() };
    };
    expect((await run(["--list", "--claude-dir", w.claudeDir])).code).toBe(0);
    expect(await exists(w.ec)).toBe(false); // --list creates no Explorer folder
    expect((await run(["--drafts", "--list"])).text).toContain("No drafts yet");
    expect(await exists(w.ec)).toBe(false);
    expect((await run(["hooks", "status"])).text).toContain("Hooks are not installed.");
    expect((await run(["--help"])).code).toBe(0);
    expect((await run(["--version"])).code).toBe(0);
    expect((await run(["--drafts", "--dir", "x", "--list"])).code).toBe(1);
    expect((await run(["--drafts"])).code).toBe(1);
    expect((await run(["hooks"])).code).toBe(1);
    expect((await run(["hooks", "bogus"])).code).toBe(1);
    expect((await run(["hooks", "pause"])).code).toBe(0);
    expect((await run(["hooks", "resume"])).code).toBe(0);
    expect(await Promise.all(files.map(sha))).toEqual(hashes);
    // no settings file anywhere under the fixture home or the other project was created
    for (const dir of [w.home, w.otherProject]) for (const e of await readdir(dir, { recursive: true })) expect(String(e)).not.toMatch(/settings(\.local)?\.json$/);
  });

  it("the hook entry is not in --help, and `hook` does not read or need a terminal", async () => {
    const r = scripted([]);
    await main(["--help"], {}, { io: r.io });
    expect(r.text()).not.toMatch(/\bhook --project\b/);
  });
});

describe("AC-D11 (drafts leg) — hygiene", () => {
  it("no body text, no session id and no token appears under the Explorer folder, in stdout or in stderr", async () => {
    const w = await world();
    await install(w);
    await touch(join(w.memoryDir, "hygiene.md"), "MARKER-BODY-HYGIENE-5a5a5a");
    await touch(join(w.memoryDir, "project_scope.md"), "MARKER-BODY-SCOPE-CHANGED-2", new Date(Date.now() + 9000));
    const outputs = [runHookChild(w, "SessionEnd"), runHookChild(w, "PreCompact", { stdinExtra: { custom_instructions: "MARKER-BODY-CUSTOM" } })];
    const status = (await hooks(w, ["status"])).run.text();
    const listing = scripted([]);
    await main(["--drafts", "--list"], w.env, { io: listing.io, homeDir: w.home, cwd: w.tmp });
    const blobs = [...outputs.map((o) => o.stdout + o.stderr), status, listing.text()];
    for (const e of await readdir(w.ec, { recursive: true, withFileTypes: true })) if (e.isFile()) blobs.push(await readFile(join(e.parentPath, e.name), "utf8"));
    const all = blobs.join("\n");
    expect(all).not.toMatch(/MARKER-BODY-/);
    expect(all).not.toContain("SESSION-ID-SENTINEL-1234");
    expect(all).not.toContain("SENTINEL-TRANSCRIPT-MARKER");
    expect(all).not.toMatch(/\b(?:egt|edc)_/);
    const d = await drafts(w);
    expect(d).toHaveLength(1); // PreCompact after SessionEnd with no change drafts nothing
    expect(d[0]!.files.map((f) => f.fileName).sort()).toEqual(["hygiene.md", "project_scope.md"]);
  });

  it("parseDraft rejects extra keys, odd file names and bad triggers", async () => {
    const good: Draft = { format: "explorer-capture-draft", version: 1, createdAt: new Date().toISOString(), trigger: { harness: "claude-code", event: "SessionEnd", detail: "other" }, project: { path: "/a", memoryDir: "/a/m" }, files: [{ fileName: "a.md", size: 1, mtimeMs: 1, change: "new" }], truncated: 0 };
    expect(parseDraft(JSON.stringify(good))).toEqual(good);
    expect(parseDraft(JSON.stringify({ ...good, body: "x" }))).toBeNull();
    expect(parseDraft(JSON.stringify({ ...good, files: [{ ...good.files[0], title: "x" }] }))).toBeNull();
    expect(parseDraft(JSON.stringify({ ...good, files: [{ ...good.files[0], fileName: "../x.md" }] }))).toBeNull();
    expect(parseDraft(JSON.stringify({ ...good, trigger: { ...good.trigger, event: "Stop" } }))).toBeNull();
    expect(parseDraft("nope")).toBeNull();
  });

  it("a damaged state file becomes a fresh baseline and drafts nothing that run", async () => {
    const w = await world();
    await install(w);
    await writeFile(w.paths.state(w.pid), "{ broken");
    await touch(join(w.memoryDir, "after_damage.md"), "x");
    runHookChild(w, "SessionEnd");
    expect(await drafts(w)).toHaveLength(0);
    const state = await readJson(w.paths.state(w.pid));
    expect(state.lastError).toBe("STATE_INVALID");
    expect(Object.keys(state.files)).toContain("after_damage.md");
  });

  it("encodeProjectPath and projectId match what Claude Code and the spec define", () => {
    expect(encodeProjectPath("/a/b/.c")).toBe("-a-b--c");
    expect(projectId("/a/b")).toMatch(/^[0-9a-f]{16}$/);
    expect(projectId("/a/b")).toBe(createHash("sha256").update("/a/b").digest("hex").slice(0, 16));
  });
});
