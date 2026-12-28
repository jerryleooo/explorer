/**
 * #110 slice B1 (docs/spec-capture-backfill-cli.md): the offline core of the local backfill CLI. Synthetic fixtures only;
 * no network, no real home directory. Acceptance: AC-B1, AC-B2, AC-B3, AC-B4, AC-B5 (no / q legs), AC-B10.
 */
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkNodeVersion } from "../packages/capture-cli/bin/nodeCheck.mjs";
import { parseCliArgs, normalizeOrigin } from "../packages/capture-cli/src/args.ts";
import { parseMemoryFile, humanize } from "../packages/capture-cli/src/frontmatter.ts";
import { createFileAccess } from "../packages/capture-cli/src/fsPort.ts";
import type { FileAccess } from "../packages/capture-cli/src/fsTypes.ts";
import type { Io } from "../packages/capture-cli/src/io.ts";
import { buildListing, trimHome } from "../packages/capture-cli/src/listing.ts";
import { buildPayload, KIND_BY_TYPE, proposeKind, type Envelope } from "../packages/capture-cli/src/payload.ts";
import { exitCodeFor, receiptJson, renderReceipt, type ReceiptRow } from "../packages/capture-cli/src/receipt.ts";
import { discover, runBackfill, type Outgoing } from "../packages/capture-cli/src/run.ts";
import { parseSelection } from "../packages/capture-cli/src/selection.ts";
import { claudeCodeSource } from "../packages/capture-cli/src/sources/claudeCode.ts";
import { dirSource } from "../packages/capture-cli/src/sources/dir.ts";
import { VERSION } from "../packages/capture-cli/src/version.ts";
import { validateCapture } from "../src/capture/validate";

const root = resolve(import.meta.dirname, "..");
const fixtures = join(root, "tests/fixtures/capture-cli");
const home = join(fixtures, "home");
const claudeDir = join(home, ".claude");
const notes = join(fixtures, "notes");
const bin = join(root, "packages/capture-cli/bin/explorer-capture.mjs");
const traceFs = join(fixtures, "trace-fs.mjs");
const ORIGIN = "http://127.0.0.1:5173";

function scripted(answers: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { write: (s) => void out.push(s), error: (s) => void err.push(s), ask: async (p) => (out.push(p), answers.shift() ?? null) };
  return { io, text: () => out.join(""), errors: () => err.join("") };
}

/** The real file access, recording every call. */
function instrumented() {
  const real = createFileAccess();
  const reads: string[] = [];
  const listed: string[] = [];
  const files: FileAccess = {
    listDir: (p) => (listed.push(p), real.listDir(p)),
    exists: (p) => real.exists(p),
    readText: (p, max) => (reads.push(p), real.readText(p, max)),
    writeText: (p, c) => real.writeText(p, c),
  };
  return { files, reads, listed };
}

const sources = (dirs: string[] = []) => [claudeCodeSource(claudeDir), ...dirs.map(dirSource)];
const deps = (io: Io, files: FileAccess, extra: Partial<Parameters<typeof runBackfill>[0]> = {}) => ({ io, files, sources: sources([notes]), origin: ORIGIN, homeDir: home, ...extra });

/** A private copy of the fixture home, for tests that plant files. Secrets are assembled at run time, never committed. */
async function tempHome() {
  const dir = await mkdtemp(join(tmpdir(), "capture-cli-"));
  await cp(home, join(dir, "home"), { recursive: true, verbatimSymlinks: true });
  return { home: join(dir, "home"), claudeDir: join(dir, "home", ".claude"), alpha: join(dir, "home", ".claude", "projects", "-Users-test-alpha", "memory") };
}
const GITHUB_TOKEN = ["ghp", "_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");

function cli(args: string[], input = "", options: { cwd?: string; env?: Record<string, string>; preload?: boolean } = {}) {
  const r = spawnSync(process.execPath, [...(options.preload ? ["--import", traceFs] : []), bin, ...args], {
    input,
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: home, ...options.env },
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("AC-B1 — runs, offline, with the right Node", () => {
  it("--help and --version from the repo root and from another folder, with no origin and no network", async () => {
    for (const cwd of [root, await mkdtemp(join(tmpdir(), "capture-cli-cwd-"))]) {
      const help = cli(["--help"], "", { cwd });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("Usage:");
      expect(help.stdout).not.toMatch(/--yes/);
      expect(cli(["--version"], "", { cwd }).stdout.trim()).toBe(VERSION);
    }
  });

  it("--list prints project and file names without --origin, and reads nothing", async () => {
    const trace = join(await mkdtemp(join(tmpdir(), "capture-cli-trace-")), "trace.txt");
    await writeFile(trace, "");
    const r = cli(["--list", "--claude-dir", claudeDir, "--dir", notes], "", { preload: true, env: { CAPTURE_CLI_TRACE: trace } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("-Users-test-alpha");
    expect(r.stdout).toContain("feedback testing");
    const opened = (await readFile(trace, "utf8")).split("\n").filter((p) => p.startsWith(fixtures));
    expect(opened).toEqual([]);
  });

  it("an upload run needs a valid origin; unknown flags (there is no --yes) are refused", () => {
    expect(cli([]).status).toBe(1);
    expect(cli(["--origin", "http://example.com"]).stderr).toMatch(/https/);
    expect(cli(["--origin", ORIGIN, "--yes"]).status).toBe(1);
    expect(parseCliArgs(["--all"]).ok).toBe(false);
    expect(normalizeOrigin("https://explorer.example/").ok).toBe(true);
    for (const local of ["http://localhost:5173", "http://127.0.0.1:1", "http://[::1]:5173"]) expect(normalizeOrigin(local).ok).toBe(true);
    for (const bad of ["ftp://x.test", "http://evil.test", "https://u:p@x.test", "nope"]) expect(normalizeOrigin(bad).ok).toBe(false);
  });

  it("the Node check names the minimum below 22.18 and passes at and above it", () => {
    expect(checkNodeVersion("22.17.9")).toMatchObject({ ok: false });
    expect(checkNodeVersion("20.11.0").message).toContain("22.18");
    for (const ok of ["22.18.0", "22.20.1", "24.0.0", "26.11.1"]) expect(checkNodeVersion(ok).ok).toBe(true);
  });

  it("the two shared server files stay importable under plain node (type stripping, no imports)", () => {
    for (const file of ["secrets.ts", "limits.ts"]) {
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(join(root, "src/capture", file))}); console.log(Object.keys(m).length);`], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      expect(Number(r.stdout)).toBeGreaterThan(0);
    }
  });

  it("the package version constant matches package.json; the package is private with no dependencies", async () => {
    const pkg = JSON.parse(await readFile(join(root, "packages/capture-cli/package.json"), "utf8"));
    expect(pkg.version).toBe(VERSION);
    expect(pkg.private).toBe(true);
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.engines.node).toBe(">=22.18");
  });

  it("only fsPort.ts imports the file system", async () => {
    const dir = join(root, "packages/capture-cli/src");
    const files = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(8);
    for (const f of files) {
      const text = await readFile(join(dir, f), "utf8");
      const importsFs = /from\s+["'](?:node:)?fs(?:\/promises)?["']|require\(["'](?:node:)?fs/.test(text);
      expect(importsFs, f).toBe(f === "fsPort.ts");
    }
  });
});

describe("AC-B2 — only the ticked files are ever read", () => {
  it("in process: listing reads nothing; ticking two reads exactly those two; the symlink, index, sessions and empty project are never touched", async () => {
    const { files, reads } = instrumented();
    const listing = await discover(sources([notes]), files, home);
    expect(reads).toEqual([]);
    expect(listing.items.map((i) => i.fileName)).toEqual([
      "feedback_testing.md", "project_launch-plan.md", "user_role.md", "plain-note.md", "reference_docs-links.md", "feedback_review-style.md", "project_pricing.md", "reading-list.md", "weekly_sync.md",
    ]);
    expect(listing.projects.map((p) => p.label)).toEqual(["-Users-test-alpha", "-Users-test-beta--app", "-Users-test-gamma", "notes"]);
    const delivered: Outgoing[][] = [];
    const run = scripted(["2 8", "yes"]);
    const result = await runBackfill(deps(run.io, files, { deliver: async (b) => (delivered.push(b), b.map((o): ReceiptRow => ({ title: o.title, status: "draft-ready", captureId: "cap_1" }))) }));
    expect(result.outcome).toBe("delivered");
    expect(result.exitCode).toBe(0);
    expect(reads.sort()).toEqual([join(claudeDir, "projects/-Users-test-alpha/memory/project_launch-plan.md"), join(notes, "reading-list.md")].sort());
    expect(delivered[0]).toHaveLength(2);
    expect(run.text()).not.toMatch(/MEMORY\.md|sessions?\b|linked-note|delta/i);
  });

  it("as a child process under a trace preload: the opened set is exactly the ticked files", async () => {
    const trace = join(await mkdtemp(join(tmpdir(), "capture-cli-trace-")), "trace.txt");
    await writeFile(trace, "");
    const r = cli(["--origin", ORIGIN, "--claude-dir", claudeDir, "--dir", notes], "2 8\nno\n", { preload: true, env: { CAPTURE_CLI_TRACE: trace } });
    expect(r.status, r.stderr).toBe(0);
    const opened = new Set((await readFile(trace, "utf8")).split("\n").filter((p) => p.startsWith(fixtures)));
    expect([...opened].sort()).toEqual([join(claudeDir, "projects/-Users-test-alpha/memory/project_launch-plan.md"), join(notes, "reading-list.md")].sort());
    expect(r.stdout).toContain("Nothing was sent.");
  });

  it("the file port refuses symlinks and oversized files, and lists them as links", async () => {
    const access = createFileAccess();
    const memory = join(claudeDir, "projects/-Users-test-alpha/memory");
    const link = (await access.listDir(memory)).find((e) => e.name === "linked-note.md");
    expect(link?.isSymlink).toBe(true);
    await expect(access.readText(join(memory, "linked-note.md"), 64 * 1024)).rejects.toThrow();
    await expect(access.readText(join(memory, "feedback_testing.md"), 10)).rejects.toThrow(/larger/);
    expect(await access.listDir(join(claudeDir, "projects/missing"))).toEqual([]);
  });
});

describe("AC-B2 — symlinked folders are not followed", () => {
  it("a symlinked memory/ directory is neither listed nor read, even under the trace preload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capture-cli-link-"));
    const outside = join(dir, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "escaped.md"), "Must never be read.\n");
    const claude = join(dir, "home", ".claude");
    await mkdir(join(claude, "projects", "-Users-x-linked"), { recursive: true });
    await symlink(outside, join(claude, "projects", "-Users-x-linked", "memory"));
    await mkdir(join(claude, "projects", "-Users-x-real", "memory"), { recursive: true });
    await writeFile(join(claude, "projects", "-Users-x-real", "memory", "ok.md"), "A real note.\n");
    const trace = join(dir, "trace.txt");
    await writeFile(trace, "");
    const r = cli(["--origin", ORIGIN, "--claude-dir", claude], "1\nno\n", { preload: true, env: { CAPTURE_CLI_TRACE: trace, HOME: join(dir, "home") } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("ok");
    expect(r.stdout).not.toMatch(/escaped|linked/);
    const opened = (await readFile(trace, "utf8")).split("\n").filter((p) => p.startsWith(dir));
    expect(opened.some((p) => p.includes("escaped"))).toBe(false);
    expect(opened.filter((p) => p.endsWith(".md"))).toEqual([join(claude, "projects", "-Users-x-real", "memory", "ok.md")]);
  });

  it("a file swapped for a link after discovery is refused by the open itself", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capture-cli-swap-"));
    await writeFile(join(dir, "target.md"), "secret-ish outside file\n");
    await symlink(join(dir, "target.md"), join(dir, "swapped.md"));
    await expect(createFileAccess().readText(join(dir, "swapped.md"), 1024)).rejects.toThrow();
  });

  it("Windows fallback (O_NOFOLLOW undefined) uses lstat to refuse symlinks while still reading regular files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capture-cli-win-"));
    await writeFile(join(dir, "real.md"), "regular content\n");
    await symlink(join(dir, "real.md"), join(dir, "link.md"));
    const access = createFileAccess({ oNoFollow: undefined });
    await expect(access.readText(join(dir, "link.md"), 1024)).rejects.toThrow(/not a regular file/);
    expect(await access.readText(join(dir, "real.md"), 1024)).toBe("regular content\n");
    await expect(access.readText(join(dir, "real.md"), 5)).rejects.toThrow(/larger/);
  });

  it("a secret-shaped project folder name is masked in the list and in the citation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capture-cli-label-"));
    const folder = join(dir, `proj-${GITHUB_TOKEN}`);
    await mkdir(folder);
    await writeFile(join(folder, "n.md"), "A note.\n");
    const run = scripted(["1", "yes"]);
    const delivered: Outgoing[][] = [];
    await runBackfill({ io: run.io, files: createFileAccess(), sources: [dirSource(folder)], origin: ORIGIN, homeDir: home, deliver: async (b) => (delivered.push(b), []) });
    expect(run.text()).not.toContain(GITHUB_TOKEN.slice(4, 20));
    expect(run.text()).toContain("project name hidden: possible github-token");
    expect(delivered[0]![0]!.json).not.toContain(GITHUB_TOKEN.slice(4, 20));
  });
});

describe("AC-B3 — local secret screening", () => {
  it("a secret in a body and one in a file name are excluded with path and kind only, and are not previewed or delivered", async () => {
    const t = await tempHome();
    await writeFile(join(t.alpha, "zz-leaky-body.md"), `---\nname: Leaky\ndescription: has a token\nmetadata:\n  type: project\n---\nThe deploy token is ${GITHUB_TOKEN} in this note.\n`);
    await writeFile(join(t.alpha, `note-${GITHUB_TOKEN}.md`), "A harmless body.\n");
    const delivered: Outgoing[][] = [];
    const run = scripted(["p1", "yes"]);
    const result = await runBackfill({ io: run.io, files: createFileAccess(), sources: [claudeCodeSource(t.claudeDir)], origin: ORIGIN, homeDir: t.home, deliver: async (b) => (delivered.push(b), []) });
    const text = run.text();
    expect(text).toContain("possible github-token at items[0].body");
    expect(text).toContain("possible github-token at items[0].references[0].citation");
    expect(text).not.toContain(GITHUB_TOKEN.slice(4, 20));
    expect(text).toContain("(file name hidden: possible github-token)");
    expect(delivered[0]!.map((o) => o.fileName).sort()).toEqual(["feedback_testing.md", "project_launch-plan.md", "user_role.md"]);
    expect(delivered[0]!.every((o) => !o.json.includes(GITHUB_TOKEN))).toBe(true);
    expect(result.rows.filter((r) => r.status === "excluded")).toHaveLength(2);
    expect(result.exitCode).toBe(2);
  });

  it("the server's validator reports the same path and kind for the same envelope", async () => {
    const t = await tempHome();
    const memory = parseMemoryFile(`---\nname: Leaky\n---\nToken ${GITHUB_TOKEN} here.\n`, "leaky.md");
    const candidate = { sourceKind: "claude-code" as const, projectKey: "k", projectLabel: "alpha", fileName: "leaky.md", title: "leaky", size: 1, mtimeMs: 0, path: join(t.alpha, "leaky.md") };
    const built = buildPayload(candidate, memory, "finding");
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    await expect(validateCapture(built.json)).rejects.toMatchObject({ code: "POSSIBLE_SECRET", details: [{ path: "items[0].body", kind: "github-token" }] });
  });

  it("when everything ticked is excluded the run ends with exit 2 and no preview", async () => {
    const t = await tempHome();
    await writeFile(join(t.alpha, "zz-leaky.md"), `Token ${GITHUB_TOKEN}\n`);
    const run = scripted(["4"]);
    const result = await runBackfill({ io: run.io, files: createFileAccess(), sources: [claudeCodeSource(t.claudeDir)], origin: ORIGIN, homeDir: t.home });
    expect(result.outcome).toBe("all-excluded");
    expect(result.exitCode).toBe(2);
    expect(run.text()).not.toContain("Ready to upload");
  });
});

describe("AC-B4 / AC-B10 — the payload is the real envelope", () => {
  const candidateOf = (fileName: string, projectLabel = "alpha", sourceKind: "claude-code" | "dir" = "claude-code") => ({ sourceKind, projectKey: projectLabel, projectLabel, fileName, title: humanize(fileName), size: 1, mtimeMs: 0, path: `/x/${fileName}` });

  it("every fixture memory passes the real validateCapture, with no session id, absolute path or home in it", async () => {
    const files = createFileAccess();
    const listing = await discover(sources([notes]), files, home);
    expect(listing.items).toHaveLength(9);
    for (const c of listing.items) {
      const memory = await sources([notes])[c.sourceIndex ?? 0]!.read(c, files);
      const built = buildPayload(c, memory, proposeKind(memory.memoryType));
      expect(built.ok, c.fileName).toBe(true);
      if (!built.ok) continue;
      const validated = await validateCapture(built.json, { contentType: "application/json" });
      expect(validated.itemCount).toBe(1);
      expect(built.json).not.toMatch(/originSessionId|00000000-0000-4000|\/Users\/|capture-cli\/home/);
      expect(built.envelope.items[0]!.references[0]!.label).toBe(c.sourceKind === "dir" ? "Local note" : "Claude Code memory");
    }
  });

  it("hostile titles and bodies round-trip as data", async () => {
    const titles = ["> quoted", "true", "a, b", "{x}", 'say "hi"', "日本語のメモ", "- [ ] item: colon", "# heading", "line one\nline two"];
    for (const title of titles) {
      const built = buildPayload(candidateOf("hostile.md"), { title, body: `---\nkey: value\n---\n${title}\n"quotes" and \\ backslash` }, "finding");
      expect(built.ok, title).toBe(true);
      if (!built.ok) continue;
      const validated = await validateCapture(built.json);
      expect(validated.submitted.items?.[0]?.title).toBe(title);
    }
  });

  it("an over-limit title or body is excluded locally and is a 413 at the server", async () => {
    const long = buildPayload(candidateOf("t.md"), { title: "t".repeat(161), body: "ok" }, "finding");
    expect(long).toMatchObject({ ok: false });
    expect(!long.ok && long.reason).toMatch(/too long \(161 > 160\)/);
    const huge = buildPayload(candidateOf("b.md"), { title: "t", body: "b".repeat(8001) }, "finding");
    expect(!huge.ok && huge.reason).toMatch(/too long \(8001 > 8000\)/);
    const edge = buildPayload(candidateOf("b.md"), { title: "t", body: "b".repeat(8000) }, "finding");
    expect(edge.ok).toBe(true);
    const base = buildPayload(candidateOf("b.md"), { title: "t", body: "ok" }, "finding");
    if (!base.ok) throw new Error("setup");
    const oversize: Envelope = { ...base.envelope, items: [{ ...base.envelope.items[0]!, body: "b".repeat(8001) }] };
    await expect(validateCapture(JSON.stringify(oversize))).rejects.toMatchObject({ status: 413, code: "INPUT_TOO_LARGE" });
  });

  it("clientCaptureId is stable across runs and changes with the body; empty memories are excluded", () => {
    const a = buildPayload(candidateOf("x.md"), { title: "t", body: "one" }, "finding");
    const b = buildPayload(candidateOf("x.md"), { title: "t", body: "one" }, "decision");
    const c = buildPayload(candidateOf("x.md"), { title: "t", body: "two" }, "finding");
    const id = (r: ReturnType<typeof buildPayload>) => (r.ok ? r.envelope.clientCaptureId : "");
    expect(id(a)).toBe(id(b));
    expect(id(a)).not.toBe(id(c));
    expect(id(a)).toMatch(/^cli-[0-9a-f]{32}$/);
    expect(buildPayload(candidateOf("x.md"), { title: "t", body: "  " }, "finding")).toMatchObject({ ok: false, reason: "empty" });
  });

  it("kinds come from a visible table, and k <n> <kind> changes exactly that item; v <n> shows the bytes that are sent", async () => {
    expect(KIND_BY_TYPE).toEqual({ feedback: "decision", project: "finding", reference: "evidence", user: "finding" });
    expect(proposeKind(undefined)).toBe("finding");
    const run = scripted(["1,4", "k 1 question", "v 1", "x 2", "yes"]);
    const delivered: Outgoing[][] = [];
    await runBackfill(deps(run.io, createFileAccess(), { deliver: async (b) => (delivered.push(b), []) }));
    const batch = delivered[0]!;
    expect(batch).toHaveLength(1);
    const sent = JSON.parse(batch[0]!.json);
    expect(sent.items[0].kind).toBe("question");
    expect(run.text()).toContain(batch[0]!.json);
    expect(run.text()).toMatch(/1\. Prefer integration tests.*kind: decision/);
  });

  it("an invalid kind or memory number changes nothing", async () => {
    const run = scripted(["1", "k 1 wizard", "k 9 finding", "yes"]);
    const delivered: Outgoing[][] = [];
    await runBackfill(deps(run.io, createFileAccess(), { deliver: async (b) => (delivered.push(b), []) }));
    expect(JSON.parse(delivered[0]![0]!.json).items[0].kind).toBe("decision");
    expect(run.text()).toMatch(/Usage: k 1/);
    expect(run.text()).toMatch(/no memory 9/);
  });

  it("selecting 21 is refused with the J6 message and nothing is read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capture-cli-many-"));
    for (let i = 1; i <= 21; i++) await writeFile(join(dir, `note-${String(i).padStart(2, "0")}.md`), `Note ${i}\n`);
    const { files, reads } = instrumented();
    const run = scripted(["1-21"]);
    const result = await runBackfill({ io: run.io, files, sources: [dirSource(dir)], origin: ORIGIN, homeDir: home });
    expect(result.exitCode).toBe(1);
    expect(run.errors()).toContain("Pick at most 20 per approval (you picked 21). Run again for the rest.");
    expect(reads).toEqual([]);
    const twenty = scripted(["1-20", "no"]);
    expect((await runBackfill({ io: twenty.io, files, sources: [dirSource(dir)], origin: ORIGIN, homeDir: home })).outcome).toBe("cancelled");
  });

  it("--dir notes and a file without frontmatter are listed by file name; the humaniser handles _ and -", async () => {
    expect(humanize("feedback_testing.md")).toBe("feedback testing");
    expect(humanize("prefer-squash-merges.md")).toBe("prefer squash merges");
    expect(humanize("A__b--c.markdown")).toBe("A b c");
    const files = createFileAccess();
    const listing = await discover(sources([notes]), files, home);
    const plain = listing.items.find((i) => i.fileName === "plain-note.md")!;
    expect(plain.title).toBe("plain note");
    const memory = await claudeCodeSource(claudeDir).read(plain, files);
    expect(memory.title).toBe("plain note");
    expect(memory.memoryType).toBeUndefined();
    const built = buildPayload(plain, memory, proposeKind(memory.memoryType));
    expect(built.ok && built.envelope.items[0]!.references[0]).toEqual({ label: "Claude Code memory", citation: "-Users-test-beta--app · plain-note.md" });
    const note = listing.items.find((i) => i.fileName === "weekly_sync.md")!;
    const noteMemory = await dirSource(notes).read(note, files);
    const noteBuilt = buildPayload(note, noteMemory, "finding");
    expect(noteBuilt.ok && noteBuilt.envelope.items[0]!.references[0]!.label).toBe("Local note");
  });
});

describe("AC-B5 — cancelling creates no request", () => {
  async function counting() {
    const requests: string[] = [];
    const server = createServer((req: IncomingMessage, res) => (requests.push(`${req.method} ${req.url}`), res.end("{}")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close: () => server.close() };
  }

  it("answering no, a stray answer, q at selection, and end of input all send nothing", async () => {
    const fake = await counting();
    try {
      for (const input of ["2 8\nno\n", "2\nmaybe\n", "q\n", "", "2\n"]) {
        const r = cli(["--origin", fake.origin, "--claude-dir", claudeDir, "--dir", notes], input);
        expect(r.status, `${JSON.stringify(input)} ${r.stderr}`).toBe(0);
      }
      expect(fake.requests).toEqual([]);
    } finally {
      fake.close();
    }
  });

  it("a confirmed run against an Explorer that cannot be reached sends nothing and names the files", () => {
    const r = cli(["--origin", "http://127.0.0.1:9", "--claude-dir", claudeDir], "2\nyes\n");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Nothing was sent");
    expect(r.stderr).toContain("project_launch-plan.md");
  });
});

describe("selection, listing and receipts", () => {
  it("parses numbers, ranges, p<n>, quit, and rejects unknown numbers", async () => {
    const listing = await discover(sources([notes]), createFileAccess(), home);
    expect(parseSelection("1-3, 7", listing)).toEqual({ kind: "picked", numbers: [1, 2, 3, 7] });
    expect(parseSelection("p2 1", listing)).toEqual({ kind: "picked", numbers: [1, 4, 5] });
    expect(parseSelection("3,3,1", listing)).toEqual({ kind: "picked", numbers: [1, 3] });
    expect(parseSelection("Q", listing)).toEqual({ kind: "quit" });
    expect(parseSelection("  ", listing)).toEqual({ kind: "empty" });
    for (const bad of ["0", "10", "p9", "3-1", "x", "1-99"]) expect(parseSelection(bad, listing).kind, bad).toBe("error");
  });

  it("labels drop the encoded home prefix and stay unique", () => {
    expect(trimHome("-Users-me-dev-side-projects-explorer", "/Users/me")).toBe("dev-side-projects-explorer");
    expect(trimHome("-Users-other-x", "/Users/me")).toBe("-Users-other-x");
    const mk = (projectKey: string, fileName: string) => ({ sourceKind: "dir" as const, projectKey, projectLabel: "notes", fileName, title: fileName, size: 1, mtimeMs: 0, path: `/${projectKey}/${fileName}` });
    const listing = buildListing([mk("/a/notes", "1.md"), mk("/b/notes", "2.md"), mk("/c/notes", "3.md")], "/Users/me");
    expect(listing.projects.map((p) => p.label)).toEqual(["notes", "notes #2", "notes #3"]);
  });

  it("the empty project has no row and a missing config folder is just an empty list", async () => {
    const listing = await discover([claudeCodeSource(claudeDir)], createFileAccess(), home);
    expect(listing.projects.map((p) => p.label)).not.toContain("-Users-test-delta");
    expect((await discover([claudeCodeSource(join(tmpdir(), "no-such-claude-dir"))], createFileAccess(), home)).items).toEqual([]);
    const none = scripted([]);
    expect((await runBackfill({ io: none.io, files: createFileAccess(), sources: [claudeCodeSource(join(tmpdir(), "no-such-claude-dir"))], origin: ORIGIN, homeDir: home })).outcome).toBe("nothing-found");
  });

  it("frontmatter is a strict subset: unknown shapes are ignored, an unclosed block is body text", () => {
    const m = parseMemoryFile("---\nname: &anchor Hello\nfoo: !!tag x\ndescription: >\n  folded\nmetadata:\n  type: 'feedback'\n  nested:\n    deep: 1\n---\nBody\n", "f.md");
    expect(m).toMatchObject({ title: "&anchor Hello", memoryType: "feedback", body: "Body" });
    expect(m.description).toBeUndefined();
    const open = parseMemoryFile("---\nname: X\nno closing marker\n", "open_file.md");
    expect(open.title).toBe("open file");
    expect(open.body).toContain("no closing marker");
  });

  it("receipt rows render with links, exit codes and a JSON form that has no content", () => {
    const rows: ReceiptRow[] = [
      { title: "A", status: "draft-ready", captureId: "cap_1" },
      { title: "B", status: "excluded", detail: "possible github-token at items[0].body" },
      { title: "C", status: "failed", detail: "NETWORK" },
      { title: "D", status: "not-sent" },
    ];
    const text = renderReceipt(rows, "https://x.test/");
    expect(text).toContain("draft ready · not in your map yet");
    expect(text).toContain("https://x.test/?intent=capture&capture=cap_1");
    expect(text).toContain("failed: NETWORK");
    expect(text).toContain("Nothing is in your map until you accept it in Explorer.");
    expect(exitCodeFor(rows)).toBe(2);
    expect(exitCodeFor([rows[0]!, { title: "E", status: "already-received" }])).toBe(0);
    expect(receiptJson(rows, "https://x.test")).not.toMatch(/egt_|edc_|"body"/);
  });
});

describe("the CLI never leaves anything behind", () => {
  it("a full cancelled run writes nothing under the fixture", async () => {
    const before = (await readdir(fixtures, { recursive: true })).sort();
    cli(["--origin", ORIGIN, "--claude-dir", claudeDir, "--dir", notes], "2 8\nno\n");
    expect((await readdir(fixtures, { recursive: true })).sort()).toEqual(before);
    await mkdir(join(tmpdir(), "capture-cli-noop"), { recursive: true });
  });
});
