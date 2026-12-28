/**
 * #110 D2 (`hooks-drafts` project, one fresh local D1): AC-D9. The real CLI, as child processes, against the dev entry:
 * `hooks install` (typed yes), the hook run twice (SessionEnd, PreCompact) over a synthetic memory folder, then `--drafts` with
 * scripted stdin. The person (the browser) approves. Local only, synthetic memories, no AI, no real home directory.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { Cli } from "./backfillCli";
import { answerRequest, mapOnly } from "./onboardingClient";

test.describe.configure({ mode: "serial", timeout: 120_000 });

const root = resolve(import.meta.dirname, "../..");
const bin = resolve(root, "packages/capture-cli/bin/explorer-capture.mjs");

/** A temp project with a Claude config root whose memory folder starts with one baseline file; hooks installed through the real CLI. */
function setup() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ec-hooks-e2e-")));
  const home = join(tmp, "home");
  const claudeDir = join(home, ".claude");
  const ec = join(tmp, "ec");
  const project = join(tmp, "project");
  mkdirSync(project, { recursive: true });
  const memoryDir = join(claudeDir, "projects", project.replace(/[^A-Za-z0-9-]/g, "-"), "memory");
  mkdirSync(memoryDir, { recursive: true });
  writeFileSync(join(memoryDir, "baseline.md"), "---\nname: Baseline\n---\nalready there");
  const env = { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: claudeDir, EXPLORER_CAPTURE_HOME: ec };
  const installed = spawnSync(process.execPath, [bin, "hooks", "install", "--project", project, "--claude-dir", claudeDir], { input: "yes\n", env, encoding: "utf8" });
  expect(installed.status, installed.stderr).toBe(0);
  const hook = (event: "SessionEnd" | "PreCompact", detail: string) => {
    const r = spawnSync(process.execPath, [bin, "hook", "--project", project, "--claude-dir", claudeDir], { input: JSON.stringify(event === "SessionEnd" ? { hook_event_name: event, reason: detail } : { hook_event_name: event, trigger: detail }), env, encoding: "utf8" });
    expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
  };
  return { tmp, env, memoryDir, ec, hook };
}

type Capture = { id: string; title: string; proposal: { id: string; opCounts: { pending: number } } | null };
const captures = async (request: import("@playwright/test").APIRequestContext) => (await (await request.get("/api/capture/captures")).json()).captures as Capture[];

test("AC-D9: two drafts from two triggers become two pending proposals that name their trigger; the map is unchanged; a declined run leaves nothing behind", async ({ page, request, baseURL }) => {
  const w = setup();
  writeFileSync(join(w.memoryDir, "from_session_end.md"), "---\nname: Plan from the session\nmetadata:\n  type: project\n---\nThe session produced a plan.");
  w.hook("SessionEnd", "prompt_input_exit");
  writeFileSync(join(w.memoryDir, "from_compact.md"), "---\nname: Rule from the compaction\nmetadata:\n  type: feedback\n---\nKeep the review queue small.");
  w.hook("PreCompact", "auto");

  // Declining first: `no` at the preview makes no request and keeps the queue.
  const before = await mapOnly(request);
  const capturesBefore = (await captures(request)).length;
  const declined = new Cli(baseURL!, [], { args: ["--drafts", "--origin", baseURL!], env: w.env });
  await declined.waitFor(/Select \(/);
  expect(declined.stdout).toMatch(/session end ·/);
  expect(declined.stdout).toMatch(/pre-compact \(auto\) ·/);
  declined.send("1,2");
  await declined.waitFor(/Type yes to continue: /);
  declined.send("no");
  expect(await declined.exited, declined.stderr).toBe(0);
  expect(await captures(request)).toHaveLength(capturesBefore);
  const grantsDuring = ((await (await request.get("/api/capture/grants")).json()).grants as unknown[]).length;
  expect(grantsDuring).toBe(0); // no device request was created
  expect(readdirSync(join(w.ec, "drafts")).length).toBe(1);

  // Confirming: the browser approves "Up to 3".
  const cli = new Cli(baseURL!, ["--receipt", join(w.tmp, "receipt.json")], { args: ["--drafts", "--origin", baseURL!], env: w.env });
  const code = await cli.toApproval("1,2");
  await page.goto("/");
  await answerRequest(page, code, "approve", "3");
  expect(await cli.exited, cli.stderr).toBe(0);
  expect(cli.stdout.match(/draft ready · not in your map yet/g)).toHaveLength(2);
  expect(cli.stdout + cli.stderr).not.toMatch(/egt_|edc_/);

  const list = (await captures(request)).filter((c) => /Plan from the session|Rule from the compaction/.test(c.title));
  expect(list).toHaveLength(2);
  for (const c of list) expect(c.proposal?.opCounts.pending, c.title).toBe(1);
  expect(await mapOnly(request)).toBe(before);

  // The trigger is on the pending proposal: the badge, and the receipt's client.
  const byTitle = Object.fromEntries(list.map((c) => [c.title, c]));
  const names: Record<string, string> = { "Plan from the session": "Explorer capture CLI (hook: session end)", "Rule from the compaction": "Explorer capture CLI (hook: pre-compact)" };
  const refs: Record<string, RegExp> = { "Plan from the session": /^hook:SessionEnd:prompt_input_exit:/, "Rule from the compaction": /^hook:PreCompact:auto:/ };
  for (const title of Object.keys(names)) {
    const c = byTitle[title]!;
    await page.goto(`/proposals/${c.proposal!.id}`);
    // The note under the selected input's header carries that input's own badge (the navigator lists every input's).
    await expect(page.locator("p").filter({ hasText: "Review it like any other draft" }).getByTestId("capture-badge")).toContainText(`from agent capture · ${names[title]}`);
    const detail = await (await request.get(`/api/capture/captures/${c.id}`)).json();
    expect(detail.capture.receipts[0].client.sessionRef, title).toMatch(refs[title]!);
  }
  await page.screenshot({ path: "node_modules/.tmp/hooks-drafts-badge.png" });
  expect(await mapOnly(request)).toBe(before);

  // Both files left the queue and both ids are in the ledger; the grant is revoked.
  expect(existsSync(join(w.ec, "drafts"))).toBe(true);
  expect(readdirSync(join(w.ec, "drafts")).flatMap((d) => readdirSync(join(w.ec, "drafts", d)))).toHaveLength(0);
  expect(JSON.parse(readFileSync(join(w.ec, "sent.json"), "utf8")).ids).toHaveLength(2);
  await expect.poll(async () => ((await (await request.get("/api/capture/grants")).json()).grants as { state: string }[]).map((g) => g.state)).toEqual(["revoked"]);
});
