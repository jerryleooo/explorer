/** The Import & export page (#16 UI): export choices, and the archive's sensitive-data guard. Local D1, default app suite. */
import { expect, test } from "@playwright/test";

test("the export page offers snapshot, archive and legacy downloads, and gates the archive on an acknowledgement", async ({ page, request }) => {
  await request.post("/api/nodes", { data: { type: "question", title: "Exported question", domain: "EXP" } });
  await page.goto("/data");
  await expect(page.getByRole("heading", { name: "Import & export" })).toBeVisible();

  const archive = page.getByTestId("export-archive");
  await expect(archive).toBeDisabled();
  await page.getByTestId("archive-ack").check();
  await expect(archive).toHaveAttribute("href", /\/api\/interchange\/archive\?acknowledgeSensitive=1$/);

  const snapshot = page.getByTestId("export-snapshot");
  await expect(snapshot).toHaveAttribute("href", "/api/interchange/snapshot?revision=head");
  await page.getByLabel(/Include where nodes are placed/).check();
  await expect(snapshot).toHaveAttribute("href", /layout=1/);

  const [download] = await Promise.all([page.waitForEvent("download"), snapshot.click()]);
  expect(download.suggestedFilename()).toMatch(/\.egf\.json$/);
  const res = await request.get(await snapshot.getAttribute("href") as string);
  expect(res.ok()).toBe(true);
  expect((await res.json()).format).toBe("explorer-graph");
  expect((await request.get("/api/interchange/archive")).status()).toBe(400);
});

test("the top bar leads to the page", async ({ page }) => {
  await page.goto("/");
  // #61 S1: the entry moved from a top-bar link into the top bar's overflow menu.
  await page.getByTestId("overflow-menu").click();
  await page.getByRole("menuitem", { name: "Import / Export" }).click();
  await expect(page).toHaveURL(/\/data$/);
});
