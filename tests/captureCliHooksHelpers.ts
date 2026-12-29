/** Shared fixtures for the hooks tests (#110 slice D): a temp copy of tests/fixtures/capture-cli/hooks, scripted I/O, child-process hook runs. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scanDrafts } from "../packages/capture-cli/src/hooks/drafts.ts";
import { hookPaths, memoryDirFor, projectId } from "../packages/capture-cli/src/hooks/paths.ts";
import { createStoreAccess } from "../packages/capture-cli/src/fsPort.ts";
import type { Io } from "../packages/capture-cli/src/io.ts";
import { main } from "../packages/capture-cli/src/main.ts";

export const root = resolve(import.meta.dirname, "..");
export const fixtures = join(root, "tests/fixtures/capture-cli");
export const tpl = join(fixtures, "hooks");
export const bin = join(root, "packages/capture-cli/bin/explorer-capture.mjs");
export const traceFs = join(fixtures, "trace-fs.mjs");
export const netTrap = join(fixtures, "net-trap.mjs");
export const MEMORY_NAMES = ["feedback_testing.md", "project_scope.md", "reference_docs.md", "user_role.md"];

export function scripted(answers: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { write: (s) => void out.push(s), error: (s) => void err.push(s), ask: async (p) => (out.push(p), answers.shift() ?? null) };
  return { io, text: () => out.join(""), errors: () => err.join("") };
}

export const sha = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");
export const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8"));
export const exists = (p: string) => stat(p).then(() => true, () => false);

export interface World {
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
export async function world(opts: { projectName?: string; withSettings?: boolean } = {}): Promise<World> {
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

export async function install(w: World, answers = ["yes"], extra: string[] = []) {
  const run = scripted(answers);
  const code = await main(["hooks", "install", "--project", w.project, "--claude-dir", w.claudeDir, ...extra], w.env, { io: run.io, homeDir: w.home, cwd: w.tmp });
  return { code, run };
}
export async function hooks(w: World, argv: string[], answers: string[] = []) {
  const run = scripted(answers);
  const code = await main(["hooks", ...argv], w.env, { io: run.io, homeDir: w.home, cwd: w.tmp });
  return { code, run };
}

export interface HookRun {
  status: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}
export function runHookChild(w: World, event: "SessionEnd" | "PreCompact", opts: { detail?: string; preload?: string[]; env?: Record<string, string>; project?: string; stdinExtra?: Record<string, unknown>; stdin?: string } = {}): HookRun {
  const input = JSON.stringify({ session_id: "SESSION-ID-SENTINEL-1234", transcript_path: w.sentinel, cwd: w.otherProject, prompt_id: "p1", hook_event_name: event, ...(event === "SessionEnd" ? { reason: opts.detail ?? "prompt_input_exit" } : { trigger: opts.detail ?? "auto", custom_instructions: null }), ...opts.stdinExtra });
  const args = [...(opts.preload ?? []).flatMap((p) => ["--import", p]), bin, "hook", "--project", opts.project ?? w.project, "--claude-dir", w.claudeDir];
  const t0 = performance.now();
  const r = spawnSync(process.execPath, args, { input: opts.stdin ?? input, env: { ...w.env, ...opts.env }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: performance.now() - t0 };
}

export const touch = async (file: string, body: string, mtime?: Date) => {
  await writeFile(file, body);
  if (mtime) await utimes(file, mtime, mtime);
};
export const drafts = async (w: World) => (await scanDrafts(createStoreAccess(), w.paths, w.pid)).drafts.map((d) => d.draft);

