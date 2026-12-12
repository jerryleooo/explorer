/**
 * #61 S3 — the read-first Inspector: AC-M1 (every manual command stays within two actions of a selected node, AI off),
 * AC-M2 (nothing editable for a historical/draft entity in Review), AC-M3 (keyboard: read, edit, Esc, focus returns).
 *
 *   pnpm exec playwright test --project workspace e2e/map-first-manual.spec.ts
 */
import { expect, test, type Page } from "@playwright/test";
import { settle, useApp, watchKnowledgeWrites } from "./helpers";
import { seedMapFirst100 } from "./fixtures/mapFirst";

const ctx = useApp(seedMapFirst100);

async function openMap(page: Page, path = "/map") {
  await page.goto(`${ctx.url}${path}`);
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.waitForTimeout(300);
}

const pane = (page: Page) => page.getByTestId("node-pane");
const graph = async () => (await ctx.get("/graph")) as { nodes: { id: string; title: string; body: string; frontier: unknown }[] };

async function selectNode(page: Page, id: string) {
  await page.locator(`.react-flow__node[data-id="${id}"]`).click();
  await expect(pane(page).getByTestId("node-reader")).toBeVisible();
}

test("AC-M1: a selected node opens as a reader and every command is within two actions", async ({ page }) => {
  await openMap(page);
  const id = ctx.seed.nodeIds.question;
  await selectNode(page, id);
  const reader = pane(page).getByTestId("node-reader");
  // Read first: the title is text, not a form field.
  await expect(reader.locator(".reader-title")).toHaveText(ctx.seed.titles.question);
  await expect(reader.getByLabel("Title")).toHaveCount(0);

  // Sections are closed by default, one click each (remembered), and each holds its command.
  const sections: [string, RegExp | string][] = [
    ["Connections", /Connections/],
    ["Frontier details", /Frontier/],
    ["Provenance & perspective", /Perspective/],
    ["Merge duplicate · My own version · Kept separate", /Merge duplicate|My own version/],
    ["Position", /Position/],
    ["History", /History/],
    ["Delete", /Delete node/],
  ];
  for (const [title, shows] of sections) {
    const section = reader.locator("details.reader-more").filter({ hasText: title }).first();
    await expect(section).not.toHaveAttribute("open", "");
    await section.locator("summary").click();
    await expect(section, `${title} opens`).toContainText(shows);
  }
  // Open state is remembered across a reload.
  await page.reload();
  await selectNode(page, id);
  await expect(pane(page).locator('details[data-section="position"]')).toHaveAttribute("open", "");
});

test("AC-M1: edit, add a branch, mark a frontier and delete — all manual, none through AI", async ({ page }) => {
  await openMap(page);
  const id = ctx.seed.nodeIds.staleTarget;
  await selectNode(page, id);

  // Edit → Save.
  await pane(page).getByRole("button", { name: "Edit", exact: true }).click();
  const title = pane(page).getByLabel("Title");
  await title.fill(`${ctx.seed.titles.staleTarget} (manual)`);
  await pane(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await graph()).nodes.find((n) => n.id === id)?.title).toBe(`${ctx.seed.titles.staleTarget} (manual)`);
  await pane(page).getByRole("button", { name: "Cancel" }).click();
  await expect(pane(page).locator(".reader-title")).toHaveText(`${ctx.seed.titles.staleTarget} (manual)`);

  // Add branch → two actions: the button, then the field.
  const count = (await graph()).nodes.length;
  await pane(page).getByRole("button", { name: "Add branch", exact: true }).click();
  await expect(page.locator("#quick-add-title"), "focus moves into the opened section").toBeFocused();
  await page.locator("#quick-add-title").fill("Manual branch from the reader");
  await page.locator("#quick-add-title").press("Enter");
  await expect.poll(async () => (await graph()).nodes.length).toBe(count + 1);

  // Mark as frontier on the new (selected) node, one action.
  await expect(pane(page).locator(".reader-title")).toHaveText("Manual branch from the reader");
  await pane(page).getByRole("button", { name: "Mark as frontier" }).click();
  await expect.poll(async () => Boolean((await graph()).nodes.find((n) => n.title === "Manual branch from the reader")?.frontier)).toBe(true);

  // Clear it again from the reader, one action, then mark it for the rest of the test.
  await pane(page).getByRole("button", { name: "Clear frontier" }).click();
  await expect.poll(async () => Boolean((await graph()).nodes.find((n) => n.title === "Manual branch from the reader")?.frontier)).toBe(false);

  // Delete with its confirmation: More → Delete → confirm.
  await pane(page).locator("details.reader-more").filter({ hasText: "Delete" }).first().locator("summary").click();
  page.once("dialog", (d) => void d.accept());
  await pane(page).getByRole("button", { name: "Delete node" }).click();
  await expect.poll(async () => (await graph()).nodes.some((n) => n.title === "Manual branch from the reader")).toBe(false);
});

test("AC-M3: keyboard — Esc leaves the editor, a dirty form asks first, focus returns to Edit", async ({ page }) => {
  await openMap(page);
  await selectNode(page, ctx.seed.nodeIds.question);
  const edit = pane(page).getByRole("button", { name: "Edit", exact: true });
  await edit.focus();
  await page.keyboard.press("Enter");
  const title = pane(page).getByLabel("Title");
  await expect(title).toBeFocused();
  // Clean: Esc returns straight to the reader and focus goes back to Edit.
  await page.keyboard.press("Escape");
  await expect(pane(page).getByTestId("node-reader")).toBeVisible();
  await expect(edit).toBeFocused();

  // Dirty: Esc asks; Cancel keeps the text, Discard returns to the reader without writing.
  const writes = watchKnowledgeWrites(page);
  await page.keyboard.press("Enter");
  await title.fill("typed, not saved");
  page.once("dialog", (d) => void d.dismiss());
  await page.keyboard.press("Escape");
  await expect(title).toHaveValue("typed, not saved");
  page.once("dialog", (d) => void d.accept());
  await page.keyboard.press("Escape");
  await expect(pane(page).getByTestId("node-reader")).toBeVisible();
  await expect(pane(page).locator(".reader-title")).toHaveText(ctx.seed.titles.question);
  expect(writes).toEqual([]);
});

test("AC-M2: in Review a draft entity is read-only — no Edit, no Delete", async ({ page }) => {
  await openMap(page, `/map?view=diff&compare=input:${ctx.seed.proposals.plain}&layer=all&mode=diff`);
  await settle(page);
  await page.getByRole("listbox", { name: "Changes" }).getByRole("option").first().click();
  const side = page.locator(".side");
  await expect(side.getByTestId("change-inspector")).toBeVisible();
  // (Review's own "Edit" on an operation is #7's edit-before-accept; the node reader and editor are not offered for a draft.)
  await expect(side.getByTestId("node-reader")).toHaveCount(0);
  await expect(side.getByTestId("node-editor")).toHaveCount(0);
  await expect(side.getByRole("button", { name: "Delete node" })).toHaveCount(0);
});
