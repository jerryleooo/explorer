import { expect, test, type Page, type Route } from "@playwright/test";
import { SMALL, seedSmall } from "../scripts/seed-diff-fixture.mjs";
import { layer, openInput, rows, useApp } from "./helpers";

const app = useApp((api) => seedSmall(api));

const review = (page: Page) => page.getByRole("region", { name: "Review" });
const button = (page: Page, name: string) => review(page).getByRole("button", { name, exact: true });
const decisions = /\/api\/proposals\/[^/]+\/decisions$/;
const operations = async (proposalId: string) => (await app.get(`/proposals/${proposalId}`)).operations as any[];
const selectHypothesis = (page: Page) =>
  rows(page).and(page.locator('[data-change-type="node-changed"]')).filter({ hasText: SMALL.titles.hAfter }).locator(".check").click();

/** Holds the next matching request until the caller says what happens to it. */
async function hold(page: Page, url: RegExp): Promise<{ request: Promise<Route> }> {
  let arrived!: (route: Route) => void;
  const request = new Promise<Route>((resolve) => (arrived = resolve));
  await page.route(url, (route) => arrived(route), { times: 1 });
  return { request };
}

test("AC2 a failed decision stays with its own input and cannot be retried from another", async ({ page }) => {
  const { proposals, run } = app.seed;
  const sent: string[] = [];
  page.on("request", (r) => r.method() === "POST" && decisions.test(r.url()) && sent.push(r.url()));
  await openInput(page, app.url, proposals.b1);
  const held = await hold(page, decisions);
  await selectHypothesis(page);
  await button(page, "Accept selected").click();
  const request = await held.request;

  // The reply is still outstanding when the reviewer moves to another input.
  await page.getByRole("button", { name: `${run}-link-only.md` }).click();
  await expect(page.getByTestId("review-count")).toContainText("of 1 approvable operation");
  await request.abort();
  await expect(button(page, "Accept all")).toBeEnabled();
  await expect(review(page).getByRole("alert")).toHaveCount(0);
  await expect(review(page).getByRole("button", { name: "Retry" })).toHaveCount(0);

  await page.goBack();
  await expect(review(page).getByRole("alert")).toContainText("Network error");
  expect(sent).toHaveLength(1);
  await review(page).getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("layer-totals")).toContainText("Accepted changes");
  await expect.poll(async () => (await operations(proposals.b1)).find((o) => o.id === `${run}-b1-h`).status).toBe("accepted");
  expect((await operations(proposals.b2)).every((o) => o.status === "pending")).toBe(true);
  expect(sent.every((url) => url.includes(proposals.b1))).toBe(true);
});

test("AC2 no decision can be made while the displayed version is still being read", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1);
  await expect(button(page, "Accept all")).toBeEnabled();
  const held = await hold(page, /\/api\/comparisons\/view/);
  await layer(page, "Pending");
  const request = await held.request;
  for (const name of ["Accept all", "Accept selected", "Reject selected", "Discard input"]) await expect(button(page, name)).toBeDisabled();
  await request.continue();
  await expect(button(page, "Accept all")).toBeEnabled();
});

test("AC7 an edit made in another tab blocks a decision taken on the old version", async ({ page, context }) => {
  const { proposals, ids, run } = app.seed;
  const added = `${run}-b1-e2`;
  const rewritten = `${SMALL.titles.e2}（另一标签修改 edited elsewhere）`;
  const evidence = (tab: Page) => rows(tab).and(tab.locator('[data-change-type="node-added"]'));
  await openInput(page, app.url, proposals.b1);
  const other = await context.newPage();
  await openInput(other, app.url, proposals.b1);

  // The other tab rewrites an operation this tab is still displaying.
  await evidence(other).click();
  await other.getByTestId("change-card").filter({ hasText: "add_node" }).getByRole("button", { name: /^Edit/ }).click();
  const form = other.getByRole("form", { name: "Edit operation" });
  await form.getByLabel("title").fill(rewritten);
  await form.getByRole("button", { name: "Save edit" }).click();
  await expect(evidence(other)).toContainText("edited elsewhere");

  await expect(evidence(page)).not.toContainText("edited elsewhere");
  const head = (await app.get("/revisions/head")).seq;
  await button(page, "Accept all").click();
  await expect(review(page).getByRole("alert")).toContainText("This input changed since you opened it");
  expect((await app.get("/revisions/head")).seq).toBe(head);
  expect((await operations(proposals.b1)).find((o) => o.id === added).status).toBe("pending");

  // The new version is on screen, and accepting it takes a fresh click.
  await expect(evidence(page)).toContainText("edited elsewhere");
  await expect(page.getByTestId("review-count")).toContainText("0 selected");
  await button(page, "Accept all").click();

  // The input attaches an external source to a node of mine: nothing is written until each such pair is confirmed.
  const confirmation = page.getByTestId("perspective-confirmation");
  await expect(confirmation).toBeVisible();
  expect((await app.get("/revisions/head")).seq).toBe(head);
  expect((await operations(proposals.b1)).find((o) => o.id === added).status).toBe("pending");
  // Each confirmation is for the pair the server named; a chained pair asks again.
  for (let asked = 0; asked < 4 && (await confirmation.isVisible()); asked++) {
    await confirmation.getByRole("button", { name: /Attach anyway|Merge anyway/ }).click();
    await page.waitForTimeout(300);
  }
  await expect.poll(async () => (await operations(proposals.b1)).find((o) => o.id === added).status).toBe("accepted");
  const node = (await app.get("/graph")).nodes.find((n: any) => n.id === `${run}-e2`);
  expect(node.title).toBe(rewritten);
});
