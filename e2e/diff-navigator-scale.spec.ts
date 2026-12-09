import { writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";
import { expect, test, type Page } from "@playwright/test";
import { LARGE_CHANGE_TITLES, seedLarge } from "../scripts/seed-diff-fixture.mjs";
import { currentChange, lens, mode, node, nodeIds, rows, settle, transform, useApp, watchWrites } from "./helpers";

const app = useApp((api) => seedLarge(api));

const chip = (page: Page) => page.getByTestId("whats-changed-chip");
const back = (page: Page) => page.getByRole("button", { name: "← Back to context" });
const regions = (page: Page) => page.getByRole("list", { name: "Change regions" }).getByRole("button");
const apiEntries = async (query: string) => {
  const view = await app.get(`/comparisons/view?${query}`);
  return [...view.layers.accepted.entries, ...(view.layers.pending?.entries ?? [])] as any[];
};

/** Presses "Next change" until the walk wraps, returning every change it landed on. */
async function walk(page: Page): Promise<string[]> {
  const seen: string[] = [];
  const total = await rows(page).count();
  for (let i = 0; i <= total; i++) {
    const before = currentChange(page);
    await page.getByRole("button", { name: "Next change" }).click();
    await expect.poll(() => currentChange(page)).not.toBe(before);
    const now = currentChange(page)!;
    if (seen.includes(now)) break;
    seen.push(now);
    await expect(page.locator(`[data-testid="change-card"][data-change-id="${now}"]`)).toBeVisible();
  }
  return seen;
}

/** One change per region shows its quoted source. */
async function inspectEachRegion(page: Page) {
  const count = await regions(page).count();
  for (let i = 0; i < count; i++) {
    const region = regions(page).nth(i);
    const title = (await region.locator("strong").textContent())!;
    await region.click();
    await settle(page);
    const options = page.getByRole("listbox", { name: "Changes" }).getByRole("group", { name: new RegExp(escape(title)) }).getByRole("option");
    let quoted = false;
    for (let j = 0; j < (await options.count()) && !quoted; j++) {
      await options.nth(j).click();
      const id = await options.nth(j).getAttribute("data-change-id");
      await expect(page.locator(`[data-testid="change-card"][data-change-id="${id}"]`)).toBeVisible();
      quoted = (await page.getByTestId("change-inspector").locator("blockquote").count()) > 0;
    }
    expect(quoted, `a quote in region ${title}`).toBe(true);
  }
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("AC8 AC11 every change in a 1,000-node map is reachable without panning or search, then one step back", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    recordVideo: { dir: "test-results/video", size: { width: 1440, height: 900 } },
  });
  const page = await context.newPage();
  const { ids, run } = app.seed;
  expect(app.seed.stats.nodes).toBeGreaterThanOrEqual(1000);
  const shot = (name: string) => page.screenshot({ path: `e2e/artifacts/scale-${name}.png` });

  // Start focused on an unrelated node with one branch collapsed.
  await page.goto(`${app.url}/graph/${ids.unrelated}`);
  await settle(page);
  await page.getByRole("button", { name: "Collapse" }).click();
  await settle(page);
  const origin = { camera: await transform(page), path: new URL(page.url()).pathname, nodes: await nodeIds(page) };
  await expect(node(page, ids.unrelated)).toHaveClass(/selected/);
  await shot("1-origin");

  await chip(page).getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByTestId("comparison-label")).toContainText("Since last seen");
  await settle(page);
  const accepted = await apiEntries("compare=last_seen");
  await shot("2-overview");
  expect((await walk(page)).sort()).toEqual(accepted.map((e) => e.changeId).sort());
  await inspectEachRegion(page);
  await shot("3-deep-branch");

  // The offscreen pointers jump to a distant region.
  const pointer = page.locator(".offscreen-indicator").first();
  await expect(pointer).toBeVisible();
  const from = await transform(page);
  await pointer.click();
  await settle(page);
  expect(await transform(page)).not.toBe(from);
  await shot("4-second-region");

  // The pending draft, reached from the navigator.
  await page.getByRole("button", { name: `${run}-pending.md` }).click();
  await expect(page.getByTestId("comparison-label")).toContainText("proposed (draft)");
  await settle(page);
  const pending = await apiEntries(`compare=input:${app.seed.proposals.draft}`);
  expect((await walk(page)).sort()).toEqual(pending.map((e) => e.changeId).sort());
  await inspectEachRegion(page);

  // Accept in one region, reject in the other.
  const draftRow = (title: string) => rows(page).and(page.locator('[data-change-type="node-added"]')).filter({ hasText: title });
  await draftRow("分支 A").click();
  await page.getByTestId("change-card").filter({ hasText: "add_node" }).getByRole("button", { name: "Accept" }).click();
  await expect(page.getByTestId("layer-totals")).toContainText("Accepted changes 1");
  await draftRow("分支 B").click();
  await page.getByTestId("change-card").filter({ hasText: "add_node" }).getByRole("button", { name: "Reject" }).click();
  await expect(page.getByRole("list", { name: "Blocked review operations" })).toBeVisible();
  const ops = (await app.get(`/proposals/${app.seed.proposals.draft}`)).operations;
  expect(ops.find((o: any) => o.id === `${run}-draft-a`).status).toBe("accepted");
  expect(ops.find((o: any) => o.id === `${run}-draft-b`).status).toBe("rejected");

  await back(page).click();
  await expect.poll(() => new URL(page.url()).pathname).toBe(origin.path);
  await settle(page);
  expect(await transform(page)).toBe(origin.camera);
  expect(await nodeIds(page)).toEqual(origin.nodes);
  await expect(node(page, ids.unrelated)).toHaveClass(/selected/);
  await expect(node(page, ids.unrelated).locator(".card")).toHaveClass(/focus/);
  await shot("5-back-to-origin");

  const video = page.video()!;
  await context.close();
  await video.saveAs("e2e/artifacts/navigation.webm");
});

test("AC9 aggregates, hidden counts, reveal and the empty state agree with the API", async ({ page }) => {
  const writes = watchWrites(page);
  const entries = await apiEntries("compare=last_seen");
  // Focused on a domain root, the changes sit far below the depth limit.
  await page.goto(`${app.url}/graph/${app.seed.run}-0-0-0?view=diff&compare=last_seen&lens=changes`);
  await settle(page);
  const totals = page.getByTestId("visible-totals");
  await expect(totals).toContainText(new RegExp(`^${entries.length} change`));
  await expect(totals).toContainText("collapsed");
  const collapsed = Number(/(\d+) collapsed/.exec((await totals.textContent())!)![1]);
  const badges = await page.locator(".branch-changes").allTextContents();
  expect(badges.length).toBeGreaterThan(0);
  const badged = badges.flatMap((text) => [...text.matchAll(/[+Δ−](\d+)/g)]).reduce((sum, m) => sum + Number(m[1]), 0);
  expect(badged).toBe(collapsed);

  // A change collapsed under the focused root: choosing it expands the path and says so.
  await rows(page).and(page.locator('[data-change-type="node-added"]')).filter({ hasText: LARGE_CHANGE_TITLES.addA }).click();
  await expect(page.getByTestId("reveal-hint")).toContainText(/Expanded '.+' to show 1 change/);
  await settle(page);
  const id = new URL(page.url()).searchParams.get("sel")!.split(/:(.*)/s)[1]!;
  await expect(page.locator(`.react-flow__node[data-id="${id}"], .react-flow__edge[data-id="${id}"]`).first()).toBeAttached();

  await page.goto(`${app.url}/map?view=diff&compare=rev:${app.seed.headSeq}..${app.seed.headSeq}`);
  await expect(page.getByTestId("empty-state")).toHaveText("No changes between these revisions");
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator(".offscreen-indicator")).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("AC11 performance and rendered-node counts of the large map", async ({ page, browser }) => {
  const timings: Record<string, number> = {};
  const rendered: Record<string, number> = {};
  const time = async (name: string, action: () => Promise<unknown>, done: () => Promise<unknown>) => {
    const start = Date.now();
    await action();
    await done();
    timings[name] = Date.now() - start;
  };
  const record = async (state: string) => {
    await settle(page);
    rendered[state] = await page.locator(".react-flow__node").count();
  };
  const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  await time(
    "loadToFirstRegionFocus",
    () => page.goto(`${app.url}/map?view=diff&compare=last_seen`),
    () => expect(page.locator(".react-flow__node").filter({ hasText: LARGE_CHANGE_TITLES.addB })).toBeInViewport({ timeout: 60_000 }),
  );
  await record("context/diff");
  await time("regionSwitch", () => page.getByRole("button", { name: "Next region" }).click(), () => settle(page));
  await time("lensToFull", () => lens(page, "Full Map"), frames);
  await record("full/diff");
  await time("modeToBefore", () => mode(page, "Before"), frames);
  await record("full/before");
  await time("modeToAfter", () => mode(page, "After"), frames);
  await record("full/after");
  await mode(page, "Diff");
  await time("lensToChanges", () => lens(page, "Changes Only"), frames);
  await record("changes/diff");

  writeFileSync(
    "e2e/artifacts/perf.json",
    `${JSON.stringify(
      {
        note: "Wall-clock milliseconds measured from the test driver against vite dev; regionSwitch includes the camera animation and settle polling.",
        fixture: app.seed.stats,
        browser: `Chromium ${browser.version()} (headless)`,
        os: `${platform()} ${release()}`,
        cpu: `${cpus()[0]?.model} x${cpus().length}`,
        viewport: page.viewportSize(),
        timingsMs: timings,
        renderedNodes: rendered,
      },
      null,
      2,
    )}\n`,
  );
  expect(rendered["context/diff"]).toBeLessThan(100);
});
