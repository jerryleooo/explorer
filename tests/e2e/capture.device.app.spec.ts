/**
 * Browser E2E for the agent device flow (#42 S3): an agent (here, Playwright's HTTP client) starts a request and waits; the person
 * types the code in the Capture panel and approves; the agent exchanges once, uploads, and the draft appears for review without
 * touching the map. Local dev entry and local D1 only (playwright.app.config.ts); no model call, nothing deployed.
 */
import { expect, test, type APIRequestContext } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/capture";
test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);
const envelope = {
  format: "explorer-capture",
  formatVersion: "1.0",
  clientCaptureId: `e2e-${run}-device-0001`,
  title: `Device capture ${run}`,
  client: { name: "e2e-agent", kind: "other" },
  items: [{ id: "i1", kind: "question", title: `Does the device flow ${run} work?`, origin: "unknown" }],
};

async function mapState(request: APIRequestContext) {
  const [graph, head] = await Promise.all([request.get("/api/graph"), request.get("/api/revisions/head")]);
  return JSON.stringify({ nodes: (await graph.json()).nodes.length, head: (await head.json()).seq });
}

test("an agent connects with a typed code, uploads once approved, and nothing enters the map", async ({ page, request }) => {
  const start = await request.post("/capture-api/v1/device", { data: { client: { name: `e2e-agent-${run}`, kind: "other" } } });
  expect(start.ok()).toBeTruthy();
  const { deviceCode, userCode } = await start.json();
  // Before approval there is nothing to exchange and no credential anywhere.
  const pending = await request.post("/capture-api/v1/token", { data: { deviceCode } });
  expect((await pending.json()).error.code).toBe("authorization_pending");

  await page.goto("/");
  const connect = page.getByTestId("agent-connect");
  await expect(connect).toBeVisible();
  await connect.getByLabel("Code from your agent").fill(userCode);
  await connect.getByRole("button", { name: "Find request" }).click();
  const approvalGroup = connect.getByRole("group", { name: "Approve agent upload access" });
  await expect(approvalGroup).toContainText(`e2e-agent-${run}`);
  await expect(approvalGroup).toContainText("not verified");
  await expect(approvalGroup).toContainText("nothing else");
  await connect.getByLabel("Number of uploads").selectOption("3");
  await page.screenshot({ path: `${out}/device-approval.png` });
  const before = await mapState(request);
  await approvalGroup.getByRole("button", { name: "Approve" }).click();
  await expect(connect.getByRole("group", { name: "Approve agent upload access" })).toHaveCount(0);

  // Exchange (respecting the poll interval), then upload.
  let token: { accessToken: string; limits: { maxUploads: number } } | null = null;
  for (let i = 0; i < 4 && !token; i++) {
    await page.waitForTimeout(5_200);
    const res = await request.post("/capture-api/v1/token", { data: { deviceCode } });
    if (res.ok()) token = await res.json();
  }
  expect(token?.limits.maxUploads).toBe(3);
  const bearer = { authorization: `Bearer ${token!.accessToken}` };
  expect((await request.post("/capture-api/v1/token", { data: { deviceCode } })).status()).toBe(409);

  const up = await request.post("/capture-api/v1/captures", { data: envelope, headers: bearer });
  expect(up.status()).toBe(202);
  expect(await up.json()).toMatchObject({ status: "received", inMap: false });
  expect(await mapState(request)).toBe(before);

  await page.reload();
  const panel = page.getByRole("region", { name: "Agent captures" });
  const row = panel.getByRole("list", { name: "Recent captures" }).getByRole("listitem").filter({ hasText: envelope.title });
  await expect(row).toContainText("Draft ready to review · not in your map yet");
  await expect(row).not.toContainText(/saved|remembered|added/i);
  // The connection is listed with its budget and can be revoked from here.
  const connections = page.getByRole("list", { name: "Active agent connections" });
  await expect(connections).toContainText("1/3 uploads");
  await page.screenshot({ path: `${out}/device-connected.png` });
  // The draft is marked in Changes with the declared client name; opening it is an ordinary review.
  const open = (await (await request.get("/api/proposals")).json()) as Array<{ id: string; sourceName: string; capture?: { clientName: string | null } }>;
  const draft = open.find((p) => p.capture && p.sourceName.includes(envelope.title));
  expect(draft?.capture?.clientName).toBe("e2e-agent");
  await page.goto(`/proposals/${draft!.id}`);
  await expect(page.getByTestId("capture-badge").first()).toContainText("from agent capture · e2e-agent");
  await page.screenshot({ path: `${out}/capture-badge.png` });
  await page.goto("/");
  await expect(page.getByRole("link", { name: /Review →/ }).filter({ hasText: envelope.title }).getByTestId("capture-badge")).toBeVisible();
  await connections.getByRole("button", { name: "Revoke" }).click();
  await expect(connections).toHaveCount(0);
  const after = await request.post("/capture-api/v1/captures", { data: { ...envelope, clientCaptureId: `e2e-${run}-device-0002`, title: `${envelope.title} 2` }, headers: bearer });
  expect(after.status()).toBe(401);
  expect((await after.json()).error.code).toBe("GRANT_REVOKED");
  expect(await mapState(request)).toBe(before);

  // Leave the shared test database as found: the draft is discarded through the ordinary capture route.
  const list = await (await request.get("/api/capture/captures")).json();
  const mine = list.captures.find((c: { title: string }) => c.title === envelope.title);
  expect((await request.post(`/api/capture/captures/${mine.id}/discard`)).ok()).toBeTruthy();
});

test("a wrong code is refused and nothing is approved", async ({ page }) => {
  await page.goto("/");
  const connect = page.getByTestId("agent-connect");
  await connect.getByLabel("Code from your agent").fill("ZZZZ-9999");
  await connect.getByRole("button", { name: "Find request" }).click();
  await expect(connect.getByRole("alert")).toContainText("not found");
});

test("Copy instruction puts the guide URL and no secret on the clipboard", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const connect = page.getByTestId("agent-connect");
  await connect.getByLabel("What to focus on").fill("the pricing exploration");
  await connect.getByRole("button", { name: "Copy instruction", exact: true }).click();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain(`${new URL(page.url()).origin}/agents.md`);
  expect(text).toContain("Focus on: the pricing exploration");
  expect(text).not.toMatch(/egt_|edc_|Bearer |[A-Z]{4}-[0-9]{4}/);
  await connect.getByRole("button", { name: "Copy instruction (no web access)" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("explorer-capture.json");
});

test("a copy that works after a refused one clears the fallback box and the warning", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.evaluate(() => {
    const real = navigator.clipboard.writeText.bind(navigator.clipboard);
    (window as unknown as { __real: typeof real }).__real = real;
    navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
  });
  const connect = page.getByTestId("agent-connect");
  await connect.getByRole("button", { name: "Copy instruction", exact: true }).click();
  await expect(connect.getByLabel("Instruction to copy")).toBeVisible();
  await expect(connect.getByRole("alert")).toBeVisible();
  await page.evaluate(() => {
    navigator.clipboard.writeText = (window as unknown as { __real: (t: string) => Promise<void> }).__real;
  });
  await connect.getByRole("button", { name: "Copy instruction (no web access)" }).click();
  await expect(connect.getByLabel("Instruction to copy")).toHaveCount(0);
  await expect(connect.getByRole("alert")).toHaveCount(0);
});
