/**
 * #110 B2 (`backfill` project, one fresh local D1): the real CLI as a child process against the dev entry, with the fixture home.
 * The person (the browser) types the code and approves. Local only, synthetic memories, no AI. AC-B5 (Ctrl-C), AC-B6 (deny),
 * AC-B7, AC-B8, AC-B9.
 */
import { expect, test } from "@playwright/test";
import { Cli } from "./backfillCli";
import { answerRequest, mapOnly, oracle } from "./onboardingClient";

test.describe.configure({ mode: "serial", timeout: 120_000 });
const captures = async (request: import("@playwright/test").APIRequestContext) => ((await (await request.get("/api/capture/captures")).json()).captures as Array<{ id: string; title: string; status: string; proposal: { id: string; opCounts: { pending: number } } | null }>);
const grants = async (request: import("@playwright/test").APIRequestContext) => ((await (await request.get("/api/capture/grants")).json()).grants as Array<{ state: string }>);

test("AC-B6: Deny in Explorer ends the CLI with exit 1 and creates nothing", async ({ page, request, baseURL }) => {
  const before = await oracle(request);
  const cli = new Cli(baseURL!);
  const code = await cli.toApproval("1");
  await page.goto("/");
  await answerRequest(page, code, "deny");
  expect(await cli.exited).toBe(1);
  expect(cli.stderr).toMatch(/not approved/);
  expect(await oracle(request)).toBe(before);
});

test("AC-B5: Ctrl-C after approval ends the grant and sends nothing", async ({ page, request, baseURL }) => {
  const cli = new Cli(baseURL!);
  const code = await cli.toApproval("1,2");
  await page.goto("/");
  await answerRequest(page, code, "approve", "1");
  await cli.waitFor(/You approved 1 upload for 2 memories/);
  cli.interrupt();
  await cli.exited;
  expect(await captures(request)).toHaveLength(0);
  await expect.poll(async () => (await grants(request)).map((g) => g.state)).toEqual(["revoked"]);
});

test("AC-B7/B8: three memories from two projects become three pending proposals, and only an accept changes the map", async ({ page, request, baseURL }) => {
  const before = await mapOnly(request);
  const cli = new Cli(baseURL!, ["--receipt", "node_modules/.tmp/backfill-receipt.json"]);
  const code = await cli.toApproval("1,2,5", ["k 2 hypothesis"]);
  expect(cli.stdout).toContain('choose "Up to 3 uploads"');
  await page.goto("/");
  await answerRequest(page, code, "approve", "3");
  expect(await cli.exited, cli.stderr).toBe(0);
  expect(cli.stdout.match(/draft ready · not in your map yet/g)).toHaveLength(3);
  expect(cli.stdout + cli.stderr).not.toMatch(/egt_|edc_/);

  const list = await captures(request);
  expect(list).toHaveLength(3);
  for (const c of list) expect(c.proposal?.opCounts.pending, c.title).toBe(1);
  expect(list.map((c) => c.title).sort()).toEqual(["Prefer integration tests", "Launch plan", "Where the docs live"].sort());
  expect(await mapOnly(request)).toBe(before);
  expect((await grants(request)).some((g) => g.state === "active")).toBe(false);

  const link = /(http:\/\/\S+\/\?intent=capture&capture=\S+)/.exec(cli.stdout)![1]!;
  await page.goto(link);
  await expect(page).toHaveURL(/view=diff.*compare=input(%3A|:)/);
  expect(await mapOnly(request)).toBe(before);
});

test("AC-B9: a smaller approval asks to drop memories first; a rerun reports earlier ones as already received", async ({ page, request, baseURL }) => {
  const before = (await captures(request)).length;
  const first = new Cli(baseURL!);
  const code = await first.toApproval("3,4,6,7");
  await page.goto("/");
  await answerRequest(page, code, "approve", "3");
  await first.waitFor(/You approved 3 uploads for 4 memories/);
  expect((await captures(request)).length).toBe(before);
  first.send("x 4");
  expect(await first.exited, first.stderr).toBe(2);
  expect(first.stdout).toContain("not sent");
  expect((await captures(request)).length).toBe(before + 3);

  const again = new Cli(baseURL!);
  const code2 = await again.toApproval("3,4,6,7");
  await page.goto("/");
  await answerRequest(page, code2, "approve", "5");
  expect(await again.exited, again.stderr).toBe(0);
  expect(again.stdout.match(/already received earlier/g)).toHaveLength(3);
  expect(again.stdout.match(/draft ready · not in your map yet/g)).toHaveLength(1);
  expect((await captures(request)).length).toBe(before + 4);
});
