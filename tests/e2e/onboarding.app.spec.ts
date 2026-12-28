/**
 * #95 first-run acceptance, `desktop` and `narrow` projects (playwright.onboarding.config.ts). O1 covers the entry fix:
 * AC-O1 (the exact `verificationUri` reaches a focused code box) and AC-O10a (Landing fallbacks). Later slices add AC-O2,
 * O3, O5–O9 to this file. Local dev entry, fresh local D1, no model call, synthetic data only.
 */
import { expect, test, type APIRequestContext } from "@playwright/test";

test.describe.configure({ mode: "serial" });

async function startDevice(request: APIRequestContext, name = "onboarding-agent") {
  const res = await request.post("/capture-api/v1/device", { data: { client: { name, kind: "cli" } } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number };
}

async function oracle(request: APIRequestContext) {
  const [graph, head, captures, grants] = await Promise.all([
    request.get("/api/graph"),
    request.get("/api/revisions/head"),
    request.get("/api/capture/captures"),
    request.get("/api/capture/grants"),
  ]);
  return JSON.stringify({
    nodes: (await graph.json()).nodes.length,
    head: (await head.json()).seq,
    captures: (await captures.json()).captures.length,
    grants: (await grants.json()).grants.length,
  });
}

test("AC-O1: the exact verificationUri lands on a focused code box, once", async ({ page, request, baseURL }) => {
  const before = await oracle(request);
  const device = await startDevice(request);
  expect(device.verificationUri).toBe(`${baseURL}/?intent=capture`);

  await page.goto(device.verificationUri);
  await expect(page).toHaveURL(`${baseURL}/`);
  const box = page.getByLabel("Code from your agent");
  await expect(box).toBeVisible();
  await expect(box).toBeFocused();
  await expect(page.getByLabel("Code from your agent")).toHaveCount(1);
  const rect = await box.boundingBox();
  const viewport = page.viewportSize()!;
  expect(rect!.y).toBeGreaterThanOrEqual(0);
  expect(rect!.y + rect!.height).toBeLessThanOrEqual(viewport.height);
  await expect(page.getByText("Codes last 10 minutes")).toBeVisible();

  // The request is consumed, so a reload shows plain Home and does not steal focus again.
  await page.reload();
  await expect(page.getByLabel("Code from your agent")).not.toBeFocused();

  // The code works from here, and approving moves nothing into the map.
  await page.getByLabel("Code from your agent").fill(device.userCode);
  await page.getByRole("button", { name: "Find request" }).click();
  await expect(page.getByRole("group", { name: "Approve agent upload access" })).toContainText("onboarding-agent");
  await page.getByRole("button", { name: "Deny" }).click();
  expect(await oracle(request)).toBe(before);
});

test("AC-O1: the guide names the code box, not a UI path that does not exist", async ({ request }) => {
  const guide = await (await request.get("/agents.md")).text();
  expect(guide).toContain('enter `<userCode>` in the box labelled "Code from your agent"');
  expect(guide).toContain("`<ORIGIN>/?intent=capture`");
  expect(guide).not.toContain("Capture → Connect an agent");
  expect(guide).not.toContain("Capture → *Upload a capture file*");
});

test("AC-O10a (i): a graph-load failure lands on Home with the error, Retry and a usable code box", async ({ page, baseURL }) => {
  // Every graph request fails until Retry, so the dev server's double effect run cannot quietly succeed on the second try.
  let failing = true;
  await page.route("**/api/graph", (route) => (failing ? route.abort() : route.continue()));
  await page.goto("/?intent=capture");
  await expect(page).toHaveURL(`${baseURL}/`);
  await expect(page.getByRole("alert").filter({ hasText: "Could not load your map" })).toBeVisible();
  await expect(page.getByLabel("Code from your agent")).toBeFocused();
  failing = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not load your map" })).toHaveCount(0);
  await expect(page.getByText("Loading…")).toHaveCount(0);
});

test("AC-O10a (ii): two quick visits while the graph is loading resolve once, with replace", async ({ page, baseURL }) => {
  await page.route("**/api/graph", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await page.goto("/?intent=capture", { waitUntil: "commit" });
  await page.goto("/?intent=capture", { waitUntil: "commit" });
  await expect(page.getByText("Loading…")).toBeVisible();
  await expect(page.getByLabel("Code from your agent")).toBeFocused({ timeout: 15_000 });
  await expect(page).toHaveURL(`${baseURL}/`);
  // Landing replaced its own entry: the history holds the blank page and the two visits at most, never a loop.
  expect(await page.evaluate(() => history.length)).toBeLessThanOrEqual(3);
});

test("AC-O10a (iii): a failed load is explained on /map and /list too, not just on Home", async ({ page }) => {
  let failing = true;
  await page.route("**/api/graph", (route) => (failing ? route.abort() : route.continue()));
  for (const path of ["/map", "/list"]) {
    await page.goto(path);
    await expect(page.getByRole("status").filter({ hasText: "Could not load graph" })).toBeVisible();
  }
  await page.goto("/map");
  await expect(page.getByRole("alert").filter({ hasText: "Could not load your map" })).toBeVisible();
  failing = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not load your map" })).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Could not load graph" })).toHaveCount(0);
});
