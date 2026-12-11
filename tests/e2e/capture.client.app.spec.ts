/**
 * S4 acceptance (#42): a scripted agent client does what /agents.md tells it to, against the local dev entry and local D1 only.
 * It reads the public guide and schema (no model is called), starts the device flow, waits for the person to approve in the UI,
 * uploads a typed capture, and the person reviews the draft and accepts it in the browser. The map changes only at that last step.
 */
import { expect, test, type APIRequestContext } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/capture";
test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });

const run = Date.now().toString(36);

async function mapState(request: APIRequestContext) {
  const [graph, head] = await Promise.all([request.get("/api/graph"), request.get("/api/revisions/head")]);
  return JSON.stringify({ nodes: (await graph.json()).nodes.length, head: (await head.json()).seq });
}

test("an agent reads the guide, is authorized by the person, uploads, and the draft waits for review", async ({ page, request }) => {
  // 1. The agent reads the guide and the schema from the public paths, with no credential.
  const guide = await request.get("/agents.md");
  expect(guide.ok()).toBeTruthy();
  const guideText = await guide.text();
  expect(guideText).toContain("/capture-api/v1/device");
  expect(guideText).not.toMatch(/egt_[A-Za-z0-9_-]{8,}|edc_[A-Za-z0-9_-]{8,}/);
  const schema = await (await request.get("/agents/capture/v1/memory.schema.json")).json();
  expect(JSON.stringify(schema)).toContain("clientCaptureId");
  const openapi = await (await request.get("/agents/capture/v1/openapi.json")).json();
  expect(Object.keys(openapi.paths)).toEqual(expect.arrayContaining(["/capture-api/v1/device", "/capture-api/v1/token", "/capture-api/v1/captures"]));

  // 2. The agent asks for a connection and shows the person a code. It holds no credential yet.
  const start = await (await request.post("/capture-api/v1/device", { data: { client: { name: `scripted-agent-${run}`, kind: "other", version: "0.0.1" } } })).json();
  expect(start.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const before = await mapState(request);

  // 3. The person types the code in the app and approves a small budget.
  await page.goto("/");
  const connect = page.getByTestId("agent-connect");
  await connect.getByLabel("Code from your agent").fill(start.userCode);
  await connect.getByRole("button", { name: "Find request" }).click();
  const approval = connect.getByRole("group", { name: "Approve agent upload access" });
  await expect(approval).toContainText(`scripted-agent-${run}`);
  await connect.getByLabel("Number of uploads").selectOption("1");
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(connect.getByRole("group", { name: "Approve agent upload access" })).toHaveCount(0);

  // 4. The agent collects its token (once) and uploads a typed capture.
  let token: { accessToken: string } | null = null;
  for (let i = 0; i < 4 && !token; i++) {
    await page.waitForTimeout(5_200);
    const res = await request.post("/capture-api/v1/token", { data: { deviceCode: start.deviceCode } });
    if (res.ok()) token = await res.json();
  }
  expect(token).not.toBeNull();
  const bearer = { authorization: `Bearer ${token!.accessToken}` };
  const title = `Scripted client capture ${run}`;
  const envelope = {
    format: "explorer-capture",
    formatVersion: "1.0",
    clientCaptureId: `s4-${run}-0001`,
    title,
    client: { name: `scripted-agent-${run}`, kind: "other", version: "0.0.1" },
    items: [
      { id: "q1", kind: "question", title: `Which pricing tier does ${run} target?`, origin: "unknown" },
      { id: "f1", kind: "finding", title: `Teams over ten seats churn less (${run})`, body: "Observed in the exported usage summary.", origin: "ai", relations: [{ type: "led_to", to: "q1" }] },
    ],
  };
  const up = await request.post("/capture-api/v1/captures", { data: envelope, headers: bearer });
  expect(up.status()).toBe(202);
  const receipt = await up.json();
  expect(receipt).toMatchObject({ status: "received", inMap: false });
  expect(await mapState(request)).toBe(before);

  // The same upload again is a replay, not a second draft. A budget of one means a new upload is refused.
  const replay = await request.post("/capture-api/v1/captures", { data: envelope, headers: bearer });
  expect([200, 202]).toContain(replay.status());
  expect((await replay.json()).captureId).toBe(receipt.captureId);

  // 5. The draft is in Changes with the badge; the map is still unchanged.
  await page.reload();
  const panel = page.getByRole("region", { name: "Agent captures" });
  const row = panel.getByRole("list", { name: "Recent captures" }).getByRole("listitem").filter({ hasText: title });
  await expect(row).toContainText("Draft ready to review · not in your map yet");
  await row.getByRole("link", { name: /Review/ }).click();
  await expect(page).toHaveURL(/\/map\?view=diff/);
  await expect(page.getByTestId("capture-badge").first()).toContainText(`from agent capture · scripted-agent-${run}`);
  expect(await mapState(request)).toBe(before);
  await page.screenshot({ path: `${out}/s4-draft-in-changes.png` });

  // 6. The person accepts in the UI; only now does the map change.
  await page.getByRole("button", { name: "Accept all" }).click();
  await expect.poll(() => mapState(request)).not.toBe(before);
  const graph = JSON.stringify(await (await request.get("/api/graph")).json());
  expect(graph).toContain(`Which pricing tier does ${run} target?`);
  await page.goto("/");
  const doneRow = page.getByRole("region", { name: "Agent captures" }).getByRole("list", { name: "Recent captures" }).getByRole("listitem").filter({ hasText: title });
  await expect(doneRow).toContainText("Reviewed · accepted changes are in your map");
  await expect(doneRow).not.toContainText("not in your map yet");
  await page.screenshot({ path: `${out}/s4-accepted.png` });

  // 7. The agent's token is spent: no further uploads.
  const more = await request.post("/capture-api/v1/captures", { data: { ...envelope, clientCaptureId: `s4-${run}-0002`, title: `${title} 2` }, headers: bearer });
  expect(more.status()).toBeGreaterThanOrEqual(400);

  // Leave the shared test database as found for the other specs: the spent connection is revoked from the app.
  await page.goto("/");
  const connections = page.getByRole("list", { name: "Active agent connections" });
  await expect(connections.getByRole("listitem")).toHaveCount(1);
  await connections.getByRole("button", { name: "Revoke" }).click();
  await expect(connections).toHaveCount(0);
});
