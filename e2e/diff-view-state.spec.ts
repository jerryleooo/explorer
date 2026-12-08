import { expect, test, type Page } from "@playwright/test";
import { SMALL, seedSmall } from "../scripts/seed-diff-fixture.mjs";
import {
  currentChange,
  expectSamePlaces,
  layer,
  lens,
  mode,
  node,
  nodeBoxes,
  openInput,
  rows,
  settle,
  stableIds,
  transform,
  useApp,
  watchWrites,
} from "./helpers";

async function withPartialAccept(api: Parameters<typeof seedSmall>[0]) {
  const seed = await seedSmall(api);
  await api("POST", `/proposals/${seed.proposals.b1}/decisions`, { accept: [`${seed.run}-b1-h`], idempotencyKey: "vs-1" });
  return seed;
}

const app = useApp(withPartialAccept);

const params = (page: Page) => {
  const all = Object.fromEntries(new URL(page.url()).searchParams);
  delete all.view;
  delete all.ctx;
  return all;
};
const back = (page: Page) => page.getByRole("button", { name: "← Back to context" });
const backgroundPan = async (page: Page) => {
  const pane = (await page.locator(".react-flow__pane").boundingBox())!;
  await page.mouse.move(pane.x + 30, pane.y + pane.height / 2);
  await page.mouse.down();
  await page.mouse.move(pane.x + 90, pane.y + pane.height / 2 + 50, { steps: 5 });
  await page.mouse.up();
  await settle(page);
};

test("AC7 Exploration and Diff round-trip keeps comparison, selection and camera without writing", async ({ page }) => {
  const head = (await app.get("/revisions/head")).seq;
  const cursor = (await app.get("/cursors/last_seen")).revisionSeq;
  const writes = watchWrites(page);
  await openInput(page, app.url, app.seed.proposals.b1, "&layer=pending&lens=full&mode=diff");
  await node(page, app.seed.ids.r).click();
  await backgroundPan(page);
  const state = params(page);
  const camera = await transform(page);

  for (let round = 0; round < 2; round++) {
    await page.getByRole("button", { name: "Exploration view" }).click();
    await expect(page).not.toHaveURL(/view=diff/);
    expect(params(page)).toEqual(state);
    await expect(node(page, app.seed.ids.r)).toHaveClass(/selected/);
    // Ghost and draft entities do not exist in Exploration.
    await expect(node(page, `${app.seed.run}-e2`)).toHaveCount(0);
    await page.getByRole("button", { name: "Changes", exact: true }).click();
    await expect(page).toHaveURL(/view=diff/);
    await settle(page);
    expect(params(page)).toEqual(state);
    expect(await transform(page)).toBe(camera);
  }
  await page.reload();
  await settle(page);
  expect(params(page)).toEqual(state);
  expect(await transform(page)).toBe(camera);
  await page.goBack();
  await page.goForward();
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  expect(params(page)).toEqual(state);

  expect(writes).toEqual([]);
  expect((await app.get("/revisions/head")).seq).toBe(head);
  expect((await app.get("/cursors/last_seen")).revisionSeq).toBe(cursor);
});

test("AC10 lens by comparison by mode keeps counts, provenance and positions", async ({ page }) => {
  const writes = watchWrites(page);
  const id = app.seed.proposals.b1;
  const cases = [
    { name: "pending", path: `compare=input:${id}&layer=pending`, view: `compare=input:${id}&layer=pending` },
    { name: "accepted", path: `compare=input:${id}&layer=accepted`, view: `compare=input:${id}&layer=accepted` },
    { name: "since last seen", path: "compare=last_seen", view: "compare=last_seen" },
  ];
  for (const item of cases) {
    const view = await app.get(`/comparisons/view?${item.view}`);
    const entries = [...view.layers.accepted.entries, ...(view.layers.pending?.entries ?? [])];
    await page.goto(`${app.url}/map?view=diff&${item.path}&lens=full`);
    await settle(page);
    const places = await nodeBoxes(page);
    const camera = await transform(page);
    for (const lensName of ["Full Map", "Changes + Context", "Changes Only"] as const) {
      await lens(page, lensName);
      for (const modeName of ["Before", "Diff", "After"] as const) {
        await mode(page, modeName);
        await settle(page);
        const cell = `${item.name}/${lensName}/${modeName}`;
        await expect(page.getByTestId("visible-totals"), cell).toContainText(new RegExp(`^${entries.length} change`));
        expect(await transform(page), cell).toBe(camera);
        expectSamePlaces(places, await nodeBoxes(page));
      }
    }
    await mode(page, "Diff");
    if (entries.length) {
      // The hypothesis edit: its inspector provenance is the API entry's.
      const entry = entries.find((e: any) => e.entityType === "node" && e.entityId === app.seed.ids.h) ?? entries.find((e: any) => e.entityType !== "anchor");
      await page.locator(`[role="option"][data-change-id="${entry.changeId}"]`).click();
      const card = page.locator(`[data-testid="change-card"][data-change-id="${entry.changeId}"]`);
      await expect(card).toBeVisible();
      for (const opId of entry.opIds) await expect(card).toContainText(opId);
      expect(stableIds(await rows(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-change-id")!)))).toEqual(
        stableIds(entries.map((e: any) => e.changeId)),
      );
    }
  }
  expect(writes).toEqual([]);
});

test("AC10 Back to Context returns to the run origin, also after a reload", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b1, "&lens=full");
  await node(page, app.seed.ids.u1).click();
  await backgroundPan(page);
  const origin = { camera: await transform(page), sel: new URL(page.url()).searchParams.get("sel") };
  await expect(back(page)).toHaveCount(0);

  await page.keyboard.press("j");
  await settle(page);
  await page.keyboard.press("j");
  await settle(page);
  expect(await transform(page)).not.toBe(origin.camera);
  expect(currentChange(page)).not.toBeNull();
  const link = page.url();

  await page.reload();
  await settle(page);
  await back(page).click();
  await settle(page);
  expect(await transform(page)).toBe(origin.camera);
  expect(new URL(page.url()).searchParams.get("sel")).toBe(origin.sel);
  await expect(back(page)).toHaveCount(0);

  // A shared link or new tab has no stored origin, so there is nothing to offer.
  const fresh = await page.context().browser()!.newContext();
  const other = await fresh.newPage();
  await other.goto(link);
  await expect(other.getByTestId("comparison-label")).toBeVisible();
  await expect(back(other)).toHaveCount(0);
  await fresh.close();
});

test("AC10 Back explains when the origin's selection no longer exists", async ({ page }) => {
  await openInput(page, app.url, app.seed.proposals.b2, "&lens=full");
  const doomed = (await app.api("POST", "/nodes", { type: "finding", title: "临时节点 temporary", domain: SMALL.domain, x: -340, y: 170, parent: { nodeId: app.seed.ids.q, edgeType: "led_to" } })).body.node.id;
  await page.reload();
  await settle(page);
  await page.getByRole("button", { name: "Fit View" }).click();
  await settle(page);
  await node(page, doomed).click();
  await backgroundPan(page);
  const camera = await transform(page);
  await page.keyboard.press("j");
  await settle(page);
  await app.api("DELETE", `/nodes/${doomed}`);
  await page.reload();
  await settle(page);
  await back(page).click();
  await expect(page.getByRole("status").filter({ hasText: "no longer exists in this comparison" })).toBeVisible();
  await settle(page);
  const dismiss = page.getByRole("button", { name: "Dismiss" });
  await dismiss.click();
  expect(await transform(page)).toBe(camera);
  expect(new URL(page.url()).searchParams.get("sel")).toBe(`node:${app.seed.ids.q}`);
});
