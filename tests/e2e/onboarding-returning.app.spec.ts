/**
 * #95 `returning` project: a workspace that already has a node. After #61 S4, `/?intent=capture` resolves to
 * `/map?intent=capture` with Capture open on **From an agent** and the code box focused (#95 E2, AC-O1's returning leg).
 */
import { expect, test } from "@playwright/test";

test("a workspace with nodes: the exact verificationUri opens Capture → From an agent with the code box focused", async ({ page, request, baseURL }) => {
  const created = await request.post("/api/nodes", { data: { type: "question", title: "An existing question", domain: "demo" } });
  expect(created.ok()).toBeTruthy();
  const device = (await (await request.post("/capture-api/v1/device", { data: { client: { name: "agent", kind: "cli" } } })).json()) as { verificationUri: string };

  await page.goto(device.verificationUri);
  await expect(page).toHaveURL(`${baseURL}/map?intent=capture`);
  await expect(page.getByRole("tab", { name: "From an agent" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Code from your agent")).toBeFocused();
  await expect(page.getByLabel("Code from your agent")).toHaveCount(1);
  // The composer is still mounted once, only hidden, and Paste / upload brings it back.
  await expect(page.locator("#convo-text")).toHaveCount(1);
  await page.getByRole("tab", { name: "Paste / upload" }).click();
  await expect(page.locator("#convo-text")).toBeVisible();
});
