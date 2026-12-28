/**
 * #3 acceptance C1 (per-file origin in batch import) and C2 (perspective filter) against the real
 * app and a local D1. ARTIFACTS_DIR=<dir> saves the screenshots there.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/attribution";

const MIXED = [
  "# HBM Supply Research",
  "Me: Q: Will HBM supply remain constrained through 2027?",
  "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
  "Me: Hypothesis: Hyperscaler capex digestion could cause demand to be overestimated",
  "> Assistant: Opportunity: Track quarterly memory supplier capex guidance vs. GPU shipment revisions",
  "> Evidence: Spot DRAM pricing reportedly softened in early channel checks",
  "Next: Compare HBM3e yield ramp across SK Hynix and Micron",
].join("\n");

const md = (name: string, content = `Q: What does ${name} say?`) => ({ name, mimeType: "text/markdown", buffer: Buffer.from(content) });

async function storedOrigins(request: APIRequestContext, prefix: string) {
  const sources = (await (await request.get("/api/sources")).json()) as Array<{ name: string; origin: string }>;
  return sources.filter((s) => s.name.startsWith(prefix)).map((s) => `${s.name}=${s.origin}`).sort();
}

const originFor = (page: Page, name: string) => page.getByLabel(`Source origin for ${name}`);

test.beforeAll(async ({ request }) => {
  // These specs must never reach a hosted model.
  expect(await (await request.get("/api/capabilities")).json()).toMatchObject({ aiExtraction: false });
});

test.describe("C1: batch import", () => {
  test("imports each staged file with its own origin", async ({ page, request }) => {
    await page.goto("/");
    const picker = page.locator('input[type="file"]');
    const files = [md("ok-mine.md"), md("ok-report.md"), md("ok-loose.md")];

    // Cancel clears the batch, and the same files can be picked again.
    await picker.setInputFiles(files);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("group", { name: "Files to import" })).toHaveCount(0);
    expect(await storedOrigins(request, "ok-")).toEqual([]);
    await picker.setInputFiles(files);

    await page.getByLabel("Apply origin to all files").selectOption("external");
    for (const f of files) await expect(originFor(page, f.name)).toHaveValue("external");
    await originFor(page, "ok-mine.md").selectOption("personal");
    await originFor(page, "ok-loose.md").selectOption("unknown");
    await page.screenshot({ path: `${out}/c1-staged.png` });
    await page.getByRole("button", { name: "Import 3 files" }).click();

    await expect(page).toHaveURL(/\/map\?view=diff&compare=input:/);
    const expected = ["ok-loose.md=unknown", "ok-mine.md=personal", "ok-report.md=external"];
    expect(await storedOrigins(request, "ok-")).toEqual(expected);
    await page.reload();
    expect(await storedOrigins(request, "ok-")).toEqual(expected);
    const exported = (await (await request.get("/api/export")).json()) as { sources: Array<{ name: string; origin: string }> };
    expect(exported.sources.filter((s) => s.name.startsWith("ok-")).map((s) => `${s.name}=${s.origin}`).sort()).toEqual(expected);
    console.log("C1 GET /api/sources + /api/export:", expected.join(", "));
  });

  test("keeps a failed file staged without duplicating the others", async ({ page, request }) => {
    await page.goto("/");
    await page.locator('input[type="file"]').setInputFiles([md("run2-a.md"), md("run2-empty.md", "   "), md("run2-c.md")]);
    await originFor(page, "run2-a.md").selectOption("personal");
    await originFor(page, "run2-empty.md").selectOption("external");
    await page.getByRole("button", { name: "Import 3 files" }).click();

    await expect(page.locator(".notice")).toContainText("run2-empty.md (content is empty)");
    await expect(originFor(page, "run2-empty.md")).toHaveValue("external");
    await expect(originFor(page, "run2-a.md")).toHaveCount(0);
    await expect(originFor(page, "run2-c.md")).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/);
    const expected = ["run2-a.md=personal", "run2-c.md=unknown"];
    expect(await storedOrigins(request, "run2-")).toEqual(expected);
    await page.screenshot({ path: `${out}/c1-failed-file.png` });

    const retried = page.waitForResponse((r) => r.url().endsWith("/api/imports"));
    await page.getByRole("button", { name: "Import 1 file" }).click();
    expect((await retried).status()).toBe(400);
    await expect(originFor(page, "run2-empty.md")).toHaveValue("external");
    expect(await storedOrigins(request, "run2-")).toEqual(expected);

    // A single file added while a batch is waiting joins it instead of navigating away from it.
    await page.locator('input[type="file"]').setInputFiles([md("run2-late.md")]);
    await expect(page.getByRole("button", { name: "Import 2 files" })).toBeVisible();
    console.log("C1 failure run:", expected.join(", "), "| run2-empty.md still staged as external");
  });

  test("retrying after a lost response does not import twice", async ({ page, request }) => {
    await page.goto("/");
    await page.locator('input[type="file"]').setInputFiles([md("lost-a.md"), md("lost-b.md")]);
    // The server handles the first request, but the browser never sees the answer.
    let dropped = false;
    await page.route("**/api/imports", async (route) => {
      if (dropped) return route.fallback();
      dropped = true;
      expect((await route.fetch()).status()).toBe(201);
      await route.abort("connectionreset");
    });
    await page.getByRole("button", { name: "Import 2 files" }).click();
    await expect(page.locator(".notice")).toContainText("lost-a.md");

    const replayed = page.waitForResponse((r) => r.url().endsWith("/api/imports"));
    await page.getByRole("button", { name: "Import 1 file" }).click();
    expect((await replayed).headers()["idempotency-replayed"]).toBe("true");
    await expect(page).toHaveURL(/\/map\?view=diff&compare=input:/);
    const proposals = (await (await request.get("/api/proposals")).json()) as Array<{ sourceName: string }>;
    expect(proposals.filter((p) => p.sourceName.startsWith("lost-")).map((p) => p.sourceName).sort()).toEqual(["lost-a.md", "lost-b.md"]);
  });

  test("reports files that change nothing and still opens the new proposal", async ({ page, request }) => {
    const known = "Q: Is this already on the map?";
    const first = await (await request.post("/api/imports", { data: { kind: "markdown", name: "same-known.md", content: known } })).json();
    expect((await request.post(`/api/proposals/${first.id}/accept`)).ok()).toBe(true);

    await page.goto("/");
    await page.locator('input[type="file"]').setInputFiles([md("same-new.md"), md("same-known.md", known)]);
    await page.getByRole("button", { name: "Import 2 files" }).click();
    await expect(page).toHaveURL(/\/map\?view=diff&compare=input:/);
    await expect(page.locator(".notice")).toContainText("No new knowledge changes detected in “same-known.md”.");
    await expect(page.getByText("same-new.md").first()).toBeVisible();
  });

  test("stages dropped files and imports a single one straight away", async ({ page, request }) => {
    await page.goto("/");
    const drop = async (names: string[]) => {
      const dataTransfer = await page.evaluateHandle((list) => {
        const transfer = new DataTransfer();
        for (const name of list) transfer.items.add(new File([`Q: ${name}?`], name, { type: "text/markdown" }));
        return transfer;
      }, names);
      await page.locator(".dropzone").dispatchEvent("drop", { dataTransfer });
    };

    await drop(["drop-a.md", "drop-b.md"]);
    await expect(page.getByRole("button", { name: "Import 2 files" })).toBeVisible();
    expect(await storedOrigins(request, "drop-")).toEqual([]);
    await page.getByRole("button", { name: "Cancel" }).click();

    await page.getByLabel("Source origin", { exact: true }).selectOption("personal");
    await drop(["drop-single.md"]);
    await expect(page).toHaveURL(/\/map\?view=diff&compare=input:/);
    expect(await storedOrigins(request, "drop-")).toEqual(["drop-single.md=personal"]);
  });
});

test.describe("C2: perspective filter", () => {
  // Its own domain, so nodes accepted by other tests are not on this map.
  const domain = "HBM";

  test.beforeAll(async ({ request }) => {
    for (const [name, origin, content] of [
      ["hbm-mixed.md", "mixed", MIXED],
      ["personal-note.md", "personal", "Hypothesis: HBM demand may be overestimated"],
      ["analyst-report.md", "external", "Evidence: HBM supply will be constrained"],
    ]) {
      const proposal = await (await request.post("/api/imports", { data: { kind: "markdown", name, origin, content, domain } })).json();
      expect((await request.post(`/api/proposals/${proposal.id}/accept`)).ok()).toBe(true);
    }
  });

  /** Canvas position of each rendered node, in flow coordinates. */
  const positions = (page: Page) =>
    page.locator(".react-flow__node").evaluateAll((nodes) =>
      Object.fromEntries(nodes.map((n) => [n.getAttribute("data-id")!, (n as HTMLElement).style.transform])),
    );
  const cards = (page: Page) => page.locator(".react-flow__node");
  const toggle = (page: Page, label: string) => page.getByRole("group", { name: "Perspective" }).getByRole("button", { name: label });
  const history = async (request: APIRequestContext) => {
    const data = (await (await request.get("/api/export")).json()) as { events: unknown[]; revisions: unknown[] };
    return [data.events.length, data.revisions.length];
  };

  test("filters the map, sidebar and search without moving nodes or writing anything", async ({ page, request }) => {
    const before = await history(request);
    await page.goto(`/map/${domain}`);
    await expect(cards(page)).toHaveCount(8);
    // #61: the Navigator (maps, materials, perspective) is a drawer behind the rail, closed until asked for.
    await page.getByTestId("rail-maps").click();
    await expect(page.getByRole("group", { name: "Perspective" })).toBeVisible();
    const baseline = await positions(page);
    const unmoved = async () => {
      for (const [id, at] of Object.entries(await positions(page))) expect(at, id).toBe(baseline[id]);
    };
    await page.screenshot({ path: `${out}/c2-default.png` });

    for (const [label, count] of [["My thinking", 3], ["External perspectives", 2], ["AI suggestions", 1], ["Mixed / unknown", 2]] as const) {
      await expect(toggle(page, label)).toContainText(String(count));
      await toggle(page, label).click();
      await expect(toggle(page, label)).toHaveAttribute("aria-pressed", "true");
      await expect(cards(page)).toHaveCount(count);
      await unmoved();
      await toggle(page, label).click();
      await expect(cards(page)).toHaveCount(8);
      await unmoved();
    }

    await toggle(page, "External perspectives").click();
    await toggle(page, "AI suggestions").click();
    await expect(page).toHaveURL(/\/map\/HBM\?perspective=external,ai$/);
    await expect(page.getByRole("status").filter({ hasText: "Showing" })).toHaveText(
      "Showing 3 of 8 nodes · Perspective: External, AI · Show all",
    );
    await expect(page.locator(".sidebar-doc").filter({ hasText: "analyst-report.md" })).toContainText("External material");
    await expect(page.locator(".sidebar-doc").filter({ hasText: "hbm-mixed.md" })).toHaveCount(0);
    await expect(page.locator(".sidebar-doc").filter({ hasText: "personal-note.md" })).toHaveCount(0);

    await page.reload();
    await expect(cards(page)).toHaveCount(3);
    await unmoved();
    await page.screenshot({ path: `${out}/c2-external-ai.png` });
    await page.getByRole("status").getByRole("button", { name: "Show all" }).click();
    await expect(cards(page)).toHaveCount(8);
    await expect(page).toHaveURL(/\/map\/HBM$/);
    await unmoved();

    // The selected node stays visible whatever the filter.
    await cards(page).filter({ hasText: "Will HBM supply remain constrained" }).click();
    await toggle(page, "AI suggestions").click();
    await expect(cards(page)).toHaveCount(2);
    await expect(cards(page).filter({ hasText: "Will HBM supply remain constrained" })).toBeVisible();

    const search = page.getByRole("textbox", { name: "Search" });
    // "capex" appears in one AI claim and one of your own.
    await search.fill("capex");
    const rows = page.locator(".search-results li");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("AI suggestions");
    const outside = rows.filter({ hasText: "1 more outside the current perspective filter" });
    await expect(outside).toBeVisible();
    await page.screenshot({ path: `${out}/c2-search.png` });
    await outside.click();
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "My thinking" })).toHaveCount(1);
    await expect(page).toHaveURL(/\/map\/HBM$/);
    await expect(outside).toHaveCount(0);
    await expect(cards(page)).toHaveCount(8);

    // Moving between map views keeps the filter.
    await search.fill("");
    await toggle(page, "External perspectives").click();
    await search.fill("sold out");
    await page.locator(".search-results li").first().click();
    await expect(page).toHaveURL(/\/graph\/[^?]+\?perspective=external$/);
    await expect(page.getByRole("status").filter({ hasText: "Showing" })).toContainText("Perspective: External");

    const { seq } = await (await request.get("/api/revisions/head")).json();
    await page.goto(`/map/${domain}?view=diff&compare=rev:0..${seq}&perspective=external`);
    await page.getByRole("button", { name: "Exploration view" }).click();
    await expect(toggle(page, "External perspectives")).toHaveAttribute("aria-pressed", "true");
    await expect(cards(page)).toHaveCount(2);

    await page.goto(`/map/${domain}?perspective=bogus`);
    await expect(cards(page)).toHaveCount(8);
    expect(await history(request)).toEqual(before);
    console.log("C2: events/revisions unchanged by filtering:", before.join("/"));
  });
});
