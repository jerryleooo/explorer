/**
 * #95 `returning` project: a workspace that already has a node. `/?intent=capture` still focuses the code box on Home even though
 * the "Continue" hero takes autofocus there (#95 E2; after #61 S4 this leg moves to the Capture panel).
 */
import { expect, test } from "@playwright/test";

test("a workspace with nodes: the exact verificationUri still focuses the code box", async ({ page, request, baseURL }) => {
  const created = await request.post("/api/nodes", { data: { type: "question", title: "An existing question", domain: "demo" } });
  expect(created.ok()).toBeTruthy();
  const device = (await (await request.post("/capture-api/v1/device", { data: { client: { name: "agent", kind: "cli" } } })).json()) as { verificationUri: string };

  await page.goto(device.verificationUri);
  await expect(page).toHaveURL(`${baseURL}/`);
  await expect(page.getByLabel("Code from your agent")).toBeFocused();
  await expect(page.getByLabel("Code from your agent")).toHaveCount(1);
});
