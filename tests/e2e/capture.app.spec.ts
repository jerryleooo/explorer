/**
 * Browser E2E for manual capture upload (#42 S1): choose a capture file, see it received (not saved), find the draft in the ordinary
 * review flow, and confirm the accepted map is unchanged until the user decides. Local dev entry and local D1 only
 * (playwright.app.config.ts); no model call. ARTIFACTS_DIR=<dir> saves the screenshots.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/capture";
test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
test.describe.configure({ mode: "serial" });

// This suite exercises the returning-user panel. Empty Home is covered by the onboarding projects.
test.beforeAll(async ({ request }) => {
  expect((await request.post("/api/nodes", { data: { type: "question", title: "Returning capture workspace", domain: "capture-e2e" } })).status()).toBe(201);
});

const run = Date.now().toString(36);
const envelope = {
  format: "explorer-capture",
  formatVersion: "1.0",
  clientCaptureId: `e2e-${run}-0001`,
  title: `E2E capture ${run}`,
  client: { name: "e2e-client", kind: "other" },
  items: [{ id: "i1", kind: "question", title: `Is ${run} reproducible?`, origin: "unknown" }],
};

/** The panel opens a file chooser on demand; choose one file from memory. */
async function chooseCapture(page: Page, name: string, body: unknown, mimeType = "application/json") {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("region", { name: "Agent captures" }).getByRole("button", { name: "Upload a capture file" }).click();
  await (await chooser).setFiles({ name, mimeType, buffer: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) });
}

async function state(request: APIRequestContext) {
  const [graph, head, cursor] = await Promise.all([request.get("/api/graph"), request.get("/api/revisions/head"), request.get("/api/cursors/last_seen")]);
  return JSON.stringify({ nodes: (await graph.json()).nodes.length, head: (await head.json()).seq, cursor: (await cursor.json()).revisionSeq });
}

test("upload a capture file: received, a draft to review, nothing in the map until accepted", async ({ page, request }) => {
  await page.goto("/");
  const panel = page.getByRole("region", { name: "Agent captures" });
  await expect(panel).toBeVisible();
  const before = await state(request);

  await chooseCapture(page, "capture.json", envelope);
  const row = panel.getByRole("list", { name: "Recent captures" }).getByRole("listitem").filter({ hasText: envelope.title });
  await expect(row).toBeVisible();
  await expect(row).toContainText("Draft ready to review · not in your map yet");
  await expect(row).toContainText("(unverified)");
  await expect(row).not.toContainText(/saved|remembered|added/i);
  expect(await state(request)).toBe(before);
  await page.screenshot({ path: `${out}/capture-received.png` });

  // It survives a reload, still waiting for review.
  await page.reload();
  await expect(page.getByRole("region", { name: "Agent captures" }).getByText(envelope.title)).toBeVisible();
  await expect(page.getByText(envelope.title).first()).toBeVisible();

  // The draft is an ordinary proposal; reviewing it is what changes the map.
  await row.getByRole("link", { name: /Review/ }).click();
  await expect(page).toHaveURL(/\/map\?view=diff/);
  const list = await (await request.get("/api/capture/captures")).json();
  const proposalId = list.captures.find((c: { title: string }) => c.title === envelope.title).proposal.id as string;
  const accepted = await request.post(`/api/proposals/${proposalId}/decisions`, { data: { accept: "all", idempotencyKey: `e2e-${run}` } });
  expect(accepted.ok()).toBeTruthy();
  expect(await state(request)).not.toBe(before);
});

test("a possible secret is refused with its location and sent only after an explicit confirmation", async ({ page }) => {
  await page.goto("/");
  const panel = page.getByRole("region", { name: "Agent captures" });
  const secret = ["ghp_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
  const body = { ...envelope, clientCaptureId: `e2e-${run}-0002`, title: `E2E secret ${run}`, items: [{ id: "i1", kind: "finding", title: "A finding", body: `use ${secret}`, origin: "ai" }] };
  await chooseCapture(page, "secret.json", body);
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("may contain a secret");
  await expect(alert).toContainText("items[0].body");
  await expect(alert).not.toContainText("ghp_");
  await page.screenshot({ path: `${out}/capture-secret-warning.png` });
  await alert.getByRole("button", { name: "Cancel" }).click();
  await expect(panel.getByText(`E2E secret ${run}`)).toHaveCount(0);

  // Only the exact findings the user confirmed are let through.
  await chooseCapture(page, "secret.json", body);
  await alert.getByRole("button", { name: "Send anyway" }).click();
  const sent = panel.getByRole("listitem").filter({ hasText: `E2E secret ${run}` });
  await expect(sent).toContainText("Draft ready");
  // The app specs share one database: leave no pending draft behind for the specs that expect an empty thread.
  await sent.getByRole("button", { name: "Discard" }).click();
  await expect(sent).toContainText("Discarded");
});

test("discarding a capture clears it from review", async ({ page, request }) => {
  await page.goto("/");
  const panel = page.getByRole("region", { name: "Agent captures" });
  const body = { ...envelope, clientCaptureId: `e2e-${run}-0003`, title: `E2E discard ${run}`, items: [{ id: "i1", kind: "question", title: `Discard ${run}?`, origin: "unknown" }] };
  await chooseCapture(page, "d.json", body);
  const row = panel.getByRole("listitem").filter({ hasText: body.title });
  await expect(row).toContainText("Draft ready");
  const before = await state(request);
  await row.getByRole("button", { name: "Discard" }).click();
  await expect(row).toContainText("Discarded");
  expect(await state(request)).toBe(before);
});
