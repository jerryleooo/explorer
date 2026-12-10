import { expect, test, type Page } from "@playwright/test";
import { SMALL, seedSmall } from "../scripts/seed-diff-fixture.mjs";
import { openInput, rows, useApp } from "./helpers";

const app = useApp((api) => seedSmall(api));

const review = (page: Page) => page.getByRole("region", { name: "Review" });
const button = (page: Page, name: string) => review(page).getByRole("button", { name, exact: true });
const operations = async (proposalId: string) => (await app.get(`/proposals/${proposalId}`)).operations as any[];

test("AC7 a failed re-read after a conflict keeps decisions off until a read succeeds", async ({ page, context }) => {
  const { proposals, run } = app.seed;
  const added = `${run}-b1-e2`;
  const evidence = (tab: Page) => rows(tab).and(tab.locator('[data-change-type="node-added"]'));
  await openInput(page, app.url, proposals.b1);
  const other = await context.newPage();
  await openInput(other, app.url, proposals.b1);
  await evidence(other).click();
  await other.getByTestId("change-card").filter({ hasText: "add_node" }).getByRole("button", { name: /^Edit/ }).click();
  const form = other.getByRole("form", { name: "Edit operation" });
  await form.getByLabel("title").fill(`${SMALL.titles.e2} (edited elsewhere)`);
  await form.getByRole("button", { name: "Save edit" }).click();
  await expect(evidence(other)).toContainText("edited elsewhere");

  // The conflict is real; only the re-read that follows fails.
  await page.route(/\/api\/graph(\?|$)/, (route) => route.abort(), { times: 1 });
  const head = (await app.get("/revisions/head")).seq;
  await button(page, "Accept all").click();
  await expect(page.getByTestId("reread-failed")).toBeVisible();
  await expect(review(page).getByRole("alert")).toContainText("This input changed since you opened it");
  for (const name of ["Accept all", "Accept selected", "Reject selected"]) await expect(button(page, name)).toBeDisabled();
  expect((await app.get("/revisions/head")).seq).toBe(head);

  await page.getByRole("button", { name: "Retry reading" }).click();
  await expect(page.getByTestId("reread-failed")).toHaveCount(0);
  await expect(evidence(page)).toContainText("edited elsewhere");
  await expect(button(page, "Accept all")).toBeEnabled();
  expect((await operations(proposals.b1)).find((o) => o.id === added).status).toBe("pending");
});
