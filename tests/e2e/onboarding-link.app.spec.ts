/**
 * #110 B3 / AC-B7 (link leg) + #119 follow-up coverage: a printed capture link (`/?intent=capture&capture=<id>`) opens that
 * capture's Graph Diff when ready, pins the Home card when empty (yielded to a newer receipt), lands on `/map` once accepted,
 * highlights the row in Recent when the map has nodes, and fails soft on 404 or server errors. One fresh local D1, no AI.
 */
import { expect, test } from "@playwright/test";
import { answerRequest, collectToken, envelope, FIXTURE_NODES, mapOnly, run, startDevice, upload } from "./onboardingClient";

test.describe.configure({ mode: "serial", timeout: 120_000 });

let readyCaptureId = "";
let discardedCaptureId = "";

test("AC-B7 link: a ready capture's link lands on its Graph Diff and changes nothing in the map", async ({ page, request }) => {
  const before = await mapOnly(request);
  await page.goto("/");
  const device = await startDevice(request, `link-${run}`);
  await answerRequest(page, device.userCode, "approve", "1");
  const token = await collectToken(request, device.deviceCode);
  const res = await upload(request, token, envelope({ title: `Ready capture ${run}` }));
  expect(res.status()).toBe(202);
  const { reviewUrl, captureId } = await res.json();
  readyCaptureId = captureId;
  expect(reviewUrl).toContain(`capture=${captureId}`);
  await expect.poll(async () => (await (await request.get(`/api/capture/captures/${captureId}`)).json()).capture.status, { timeout: 30_000 }).toBe("ready");
  const { capture } = await (await request.get(`/api/capture/captures/${captureId}`)).json();

  await page.goto(reviewUrl);
  await expect(page).toHaveURL(new RegExp(`view=diff.*compare=input(%3A|:)${capture.proposal.id}`));
  expect(await mapOnly(request)).toBe(before);
});

test("an unknown capture id on an empty map shows a notice and falls back to Home", async ({ page }) => {
  await page.goto("/?intent=capture&capture=does-not-exist");
  await expect(page.getByRole("status").filter({ hasText: "That capture was not found in this workspace." })).toBeVisible();
  await expect(page.getByTestId("first-memory-card")).toBeVisible();
});

test("a server error on capture lookup shows captureLinkFailed and falls back to Home", async ({ page }) => {
  await page.route("**/api/capture/captures/broken-id", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "boom" } }) }),
  );
  await page.goto("/?intent=capture&capture=broken-id");
  await expect(page.getByRole("status").filter({ hasText: "Could not load that capture." })).toBeVisible();
  await expect(page.getByTestId("first-memory-card")).toBeVisible();
});

test("Home-card pinning shows the linked capture even when another exists, and a newer receipt wins over it", async ({ page, request }) => {
  // Upload a second capture and discard it so resolveCaptureLink returns { kind: "home-card" } on an empty map.
  const pinnedTitle = `Pinned discarded ${run}`;
  const manual = await request.post("/api/capture/manual", {
    headers: { "content-type": "application/json" },
    data: envelope({ title: pinnedTitle, items: [{ id: "p1", kind: "finding", title: "Pinned item", body: "Pinned body", origin: "ai" }] }),
  });
  expect(manual.ok()).toBe(true);
  discardedCaptureId = (await manual.json()).capture.id;
  await expect.poll(async () => (await (await request.get(`/api/capture/captures/${discardedCaptureId}`)).json()).capture.status, { timeout: 30_000 }).toBe("ready");
  const discard = await request.post(`/api/capture/captures/${discardedCaptureId}/discard`);
  expect(discard.ok()).toBe(true);

  await page.goto(`/?intent=capture&capture=${discardedCaptureId}`);
  const receipt = page.getByTestId("first-memory-receipt");
  await expect(receipt).toBeVisible();
  await expect(receipt).toContainText(pinnedTitle);

  // Uploading a newer capture while staying on the Home card should replace the pinned receipt.
  const newerTitle = `Newer receipt ${run}`;
  const card = page.getByTestId("first-memory-card");
  const chooser = page.waitForEvent("filechooser");
  await card.getByRole("button", { name: "Upload a capture file" }).click();
  await (await chooser).setFiles({
    name: "newer.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(envelope({ title: newerTitle, items: [{ id: "n1", kind: "finding", title: "Newer item", body: "Newer body", origin: "ai" }] }))),
  });
  await expect(receipt).toContainText(newerTitle, { timeout: 15_000 });
});

test("accepted capture link lands on /map; with nodes, 404 falls back to /map?intent=capture and fallback capture highlights in Recent", async ({ page, request }) => {
  // Accept the ready capture's proposal so the map now has nodes.
  await page.goto(`/?intent=capture&capture=${readyCaptureId}`);
  await expect(page).toHaveURL(/view=diff.*compare=input(%3A|:)/);
  await page.getByRole("button", { name: "Accept all" }).click();
  await expect.poll(async () => (await (await request.get("/api/graph")).json()).nodes.length, { timeout: 15_000 }).toBe(FIXTURE_NODES);

  // 1. Accepted capture link -> /map landing.
  await page.goto(`/?intent=capture&capture=${readyCaptureId}`);
  await expect(page).toHaveURL(/\/map$/);

  // 2. 404 fallback with nodes -> /map?intent=capture with notice.
  await page.goto("/?intent=capture&capture=missing-with-nodes");
  await expect(page).toHaveURL(/\/map\?intent=capture$/);
  await expect(page.getByRole("status").filter({ hasText: "That capture was not found in this workspace." })).toBeVisible();

  // 3. Fallback capture with nodes -> /map?intent=capture with Recent row highlighted.
  await page.goto(`/?intent=capture&capture=${discardedCaptureId}`);
  await expect(page).toHaveURL(/\/map\?intent=capture$/);
  const highlighted = page.locator('li[data-highlight="true"][aria-current="true"]');
  await expect(highlighted).toBeVisible();
  await expect(highlighted).toContainText(`Pinned discarded ${run}`);
});
