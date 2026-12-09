import { expect, test } from "@playwright/test";
import { seedSmall } from "../scripts/seed-diff-fixture.mjs";
import {
  expectSamePlaces,
  layer,
  lens,
  mode,
  node,
  nodeBoxes,
  openInput,
  rows,
  settle,
  transform,
  useApp,
  watchWrites,
} from "./helpers";

const app = useApp((api) => seedSmall(api));

const MODES = ["Before", "Diff", "After"] as const;
const LENSES = ["Full Map", "Changes + Context", "Changes Only"] as const;
const LAYERS = ["All", "Pending", "Accepted"] as const;

/** Part of the page's visible-total line: "11 changes · 9 shown · …". */
async function totals(page: import("@playwright/test").Page) {
  const text = (await page.getByTestId("visible-totals").textContent())!;
  const [total, shown] = [/^(\d+) change/, /(\d+) shown/].map((re) => Number(re.exec(text)![1]));
  const hidden = [...text.matchAll(/(\d+) (?:offscreen|collapsed|hidden)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
  return { total: total!, shown: shown!, hidden };
}

test("AC4 switching mode, lens and layer moves neither nodes nor the camera", async ({ page }) => {
  await app.api("POST", `/proposals/${app.seed.proposals.b1}/decisions`, { accept: [`${app.seed.run}-b1-qe1`], idempotencyKey: "stab-1" });
  const writes = watchWrites(page);
  await openInput(page, app.url, app.seed.proposals.b1);
  await lens(page, "Full Map");
  await settle(page);
  const camera = await transform(page);
  const places = await nodeBoxes(page);
  for (const layerName of LAYERS) {
    await layer(page, layerName);
    await expect(page.getByTestId("comparison-label")).toBeVisible();
    for (const lensName of LENSES) {
      await lens(page, lensName);
      for (const modeName of MODES) {
        await mode(page, modeName);
        await settle(page);
        expect(await transform(page), `${layerName}/${lensName}/${modeName}`).toBe(camera);
        expectSamePlaces(places, await nodeBoxes(page));
        const t = await totals(page);
        expect(t.shown + t.hidden).toBe(t.total);
        expect(t.total).toBeGreaterThanOrEqual(await rows(page).count());
      }
    }
  }
  expect(writes).toEqual([]);
});

test("AC4 a decision adds nodes without moving the others or the camera", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1, "&lens=full");
  const camera = await transform(page);
  const places = await nodeBoxes(page);
  await rows(page).and(page.locator('[data-change-type="node-added"]')).locator(".check").click();
  await settle(page);
  await page.getByRole("region", { name: "Review" }).getByRole("button", { name: "Accept selected" }).click();
  await expect(page.getByTestId("layer-totals")).toContainText("Accepted changes 2");
  await settle(page);
  // The success notice sits above the workspace; positions are compared inside the canvas.
  expect(await transform(page)).toBe(camera);
  const dismiss = page.getByRole("button", { name: "Dismiss" });
  if (await dismiss.count()) await dismiss.click();
  await settle(page);
  expectSamePlaces(places, await nodeBoxes(page));
});

test("AC4 ghosts are comparison-only and cannot be edited", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1, "&lens=full");
  const ghost = node(page, app.seed.ids.y);
  await expect(ghost.locator(".card")).toHaveClass(/diff-ghost/);
  await expect(ghost.locator(".react-flow__handle.connectable")).toHaveCount(0);
  await expect(ghost.locator(".react-flow__handle").first()).toHaveCSS("opacity", "0");
  await expect(ghost).not.toHaveClass(/(^| )draggable( |$)/);
  await ghost.click();
  const side = page.locator(".side");
  await expect(side).toContainText("Draft removal");
  await expect(side.getByRole("button", { name: "Delete node" })).toHaveCount(0);
  await expect(side.getByRole("button", { name: "Save" })).toHaveCount(0);
});

test("AC4 AC10 a historical comparison keeps its coordinates after a later drag", async ({ page }) => {
  const id = app.seed.ids.u1;
  const history = `compare=rev:${app.seed.baseSeq - 1}..${app.seed.baseSeq}`;
  const head = (await app.get("/revisions/head")).seq;
  const recorded = (await app.get(`/graph?revision=${app.seed.baseSeq}`)).nodes.find((n: any) => n.id === id);

  await page.goto(`${app.url}/map`);
  await settle(page);
  const box = (await node(page, id).boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y + 140, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await app.get("/graph")).nodes.find((n: any) => n.id === id).y).not.toBe(recorded.y);
  expect((await app.get("/revisions/head")).seq).toBe(head);

  const graphPosition = () => node(page, id).evaluate((el) => (el as HTMLElement).style.transform);
  await page.goto(`${app.url}/map?view=diff&${history}&lens=full`);
  await settle(page);
  expect(await graphPosition()).toBe(`translate(${recorded.x}px, ${recorded.y}px)`);
  await expect(node(page, id)).not.toHaveClass(/(^| )draggable( |$)/);
  await expect(page.getByText("Historical layout")).toBeVisible();
  await page.reload();
  await settle(page);
  expect(await graphPosition()).toBe(`translate(${recorded.x}px, ${recorded.y}px)`);

  // The live comparison follows the drag.
  await openInput(page, app.url, app.seed.proposals.b2, "&lens=full");
  const live = (await app.get("/graph")).nodes.find((n: any) => n.id === id);
  expect(await graphPosition()).toBe(`translate(${live.x}px, ${live.y}px)`);
});
