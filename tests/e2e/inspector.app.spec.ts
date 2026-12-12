/**
 * Inspector forms keep what the reader is typing across a background graph reload (found while writing the #29 browser run):
 * the node form used to be re-initialised whenever the graph handed over a new object for the same node, e.g. after a
 * frontier toggle, dropping unsaved notes. Local D1, default app suite.
 */
import { expect, test, type Page } from "@playwright/test";

async function toggleFrontier(page: Page) {
  await page.getByText("Edit node").first().click();
  await page.keyboard.press("f");
}

test("unsaved notes survive a graph reload that does not change the node's form fields", async ({ page, request }) => {
  const { node } = await (await request.post("/api/nodes", { data: { type: "hypothesis", title: "Inspector keeps typing", domain: "INSP" } })).json();
  await page.goto(`/graph/${node.id}`);
  // #61 S3: the node opens as a reader; Edit opens the form.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const notes = page.getByLabel("Notes", { exact: true });
  await expect(page.getByLabel("Title")).toHaveValue("Inspector keeps typing");
  await notes.fill("typed, not saved yet");
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeEnabled();

  // A write that reloads the graph and replaces the node object, without touching the form's fields.
  // (The form has no frontier switch any more, so the `f` shortcut does it; focus leaves the field first.)
  await toggleFrontier(page);
  await expect.poll(async () => (await (await request.get("/api/graph")).json()).nodes.find((n: any) => n.id === node.id).frontier !== null).toBe(true);
  await expect(page.getByTestId("frontier-state"), "the form shows the frontier switched on").toHaveText("Frontier: On");
  await expect(notes, "unsaved notes are still there").toHaveValue("typed, not saved yet");
  await expect(save).toBeEnabled();

  await save.click();
  await expect.poll(async () => (await (await request.get("/api/graph")).json()).nodes.find((n: any) => n.id === node.id).body).toBe("typed, not saved yet");
  await expect(save, "clean again after saving").toBeDisabled();
});

test("a real change to the node still refreshes the form", async ({ page, request }) => {
  const { node } = await (await request.post("/api/nodes", { data: { type: "question", title: "Remote edit", domain: "INSP" } })).json();
  await page.goto(`/graph/${node.id}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByLabel("Title")).toHaveValue("Remote edit");
  // Another writer renames it; the next reload (a frontier toggle here) must show the new title.
  expect((await request.patch(`/api/nodes/${node.id}`, { data: { title: "Remote edit v2" } })).ok()).toBe(true);
  await toggleFrontier(page);
  await expect(page.getByLabel("Title")).toHaveValue("Remote edit v2");
});
