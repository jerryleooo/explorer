import { expect, test, type Page } from "@playwright/test";
import { seedSmall } from "../scripts/seed-diff-fixture.mjs";
import { layer, lens, mode, node, openInput, rows, settle, useApp } from "./helpers";

// Review artifacts for the PR. Each state is captured in light and dark.
const app = useApp((api) => seedSmall(api));

async function shot(page: Page, name: string) {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: `e2e/artifacts/${name}-${scheme}.png`, animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

async function fit(page: Page) {
  await page.getByRole("button", { name: "Fit View" }).click();
  await settle(page);
}

const review = (page: Page) => page.getByRole("region", { name: "Review" });

test("AC11 screenshots of every comparison state", async ({ page }) => {
  const { ids, proposals, baseSeq } = app.seed;

  await openInput(page, app.url, proposals.b1, "&lens=full");
  await fit(page);
  for (const name of ["Before", "Diff", "After"] as const) {
    await mode(page, name);
    await settle(page);
    await shot(page, `b1-${name.toLowerCase()}`);
  }
  await mode(page, "Diff");
  for (const [name, file] of [["Full Map", "full"], ["Changes + Context", "context"], ["Changes Only", "changes"]] as const) {
    await lens(page, name);
    await settle(page);
    await shot(page, `lens-${file}`);
  }
  await lens(page, "Full Map");
  await node(page, ids.y).click();
  await expect(page.locator(".side")).toContainText("Draft removal");
  await shot(page, "ghost-inspector");

  for (const name of ["b2", "b3"] as const) {
    await openInput(page, app.url, proposals[name], "&lens=full");
    await fit(page);
    await shot(page, `${name}-diff`);
  }

  await openInput(page, app.url, proposals.b1);
  await page.locator('[data-change-type="edge-added"] .check').first().click();
  await review(page).getByRole("button", { name: "Accept selected" }).click();
  const prompt = page.getByRole("alertdialog", { name: "Dependencies required" });
  await expect(prompt).toBeVisible();
  await shot(page, "dependency-prompt");
  await prompt.getByRole("button", { name: "Accept with dependencies" }).click();
  await expect(page.getByTestId("layer-totals")).toContainText("Accepted changes 2");
  await lens(page, "Full Map");
  await fit(page);
  for (const name of ["All", "Accepted", "Pending"] as const) {
    await layer(page, name);
    await settle(page);
    await shot(page, `b1-partial-${name.toLowerCase()}`);
  }
  // A freshly loaded review, so no refetch can race the edit below.
  await openInput(page, app.url, proposals.b1);

  // Someone else changes R while this review is open.
  expect((await app.api("PATCH", `/nodes/${ids.r}`, { status: "blocked" })).status).toBe(200);
  await page.locator('[data-change-type="frontier-reopened"] .check').click();
  await review(page).getByRole("button", { name: "Accept selected" }).click();
  await expect(review(page).getByRole("alert")).toContainText("Conflict");
  await shot(page, "conflict-banner");

  await openInput(page, app.url, proposals.b1);
  await expect(page.getByRole("status").filter({ hasText: "other inputs or edits" })).toBeVisible();
  await shot(page, "interleaving-banner");

  // A later drag moves the live map but not a historical comparison.
  await page.goto(`${app.url}/map`);
  await settle(page);
  const box = (await node(page, ids.u1).boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y + 140, { steps: 8 });
  await page.mouse.up();
  await settle(page);
  await shot(page, "after-drag-live");
  await page.goto(`${app.url}/map?view=diff&compare=rev:${baseSeq - 1}..${baseSeq}&lens=full`);
  await expect(page.getByText("Historical layout")).toBeVisible();
  await settle(page);
  await fit(page);
  await shot(page, "after-drag-historical");

  await page.goto(app.url);
  await expect(page.getByTestId("whats-changed")).toBeVisible();
  await shot(page, "whats-changed-card");
  await page.goto(`${app.url}/map?view=diff&compare=last_seen`);
  await expect(page.getByTestId("comparison-label")).toContainText("Since last seen");
  await settle(page);
  await shot(page, "since-last-seen");
  await page.getByRole("button", { name: "History", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Revision history" }).getByRole("listitem").first()).toBeVisible();
  await shot(page, "history-panel");
});
