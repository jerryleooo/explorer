/** The Import & export page (#16 UI): export choices, the archive's sensitive-data guard, and a reviewed import. Local D1, default app suite. */
import { expect, test } from "@playwright/test";

test("the export page offers snapshot, archive and legacy downloads, and gates the archive on an acknowledgement", async ({ page, request }) => {
  await request.post("/api/nodes", { data: { type: "question", title: "Exported question", domain: "EXP" } });
  await page.goto("/data");
  await expect(page.getByRole("heading", { name: "Import & export" })).toBeVisible();

  const archive = page.getByTestId("export-archive");
  await expect(archive).toBeDisabled();
  await page.getByTestId("archive-ack").check();
  await expect(archive).toBeEnabled();
  const [zip] = await Promise.all([page.waitForEvent("download"), archive.click()]);
  expect(zip.suggestedFilename()).toMatch(/\.egf\.zip$/);

  const [snap] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-snapshot").click()]);
  expect(snap.suggestedFilename()).toMatch(/\.egf\.json$/);
  const plain = JSON.parse(await (await import("node:fs/promises")).readFile((await snap.path())!, "utf8"));
  expect(plain.format).toBe("explorer-graph");
  expect(plain.nodes.some((n: any) => n.layout)).toBe(false);

  // With the option on, the file really carries positions: place a node, export with layout, and read them back.
  const nodeId = (await (await request.post("/api/nodes", { data: { type: "question", title: "Placed question", domain: "EXP" } })).json()).node.id;
  const placed = await request.patch(`/api/nodes/${nodeId}/layout`, { data: { x: 123, y: 456, pinned: true, expect: { x: null, y: null, pinned: false } } });
  expect(placed.ok(), await placed.text()).toBe(true);
  await page.getByLabel(/Include where nodes are placed/).check();
  const [laidOut] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-snapshot").click()]);
  const withLayout = JSON.parse(await (await import("node:fs/promises")).readFile((await laidOut.path())!, "utf8"));
  expect(withLayout.nodes.find((n: any) => n.id === nodeId)?.layout).toMatchObject({ x: 123, y: 456, pinned: true });
  expect((await request.get("/api/interchange/archive")).status()).toBe(400);
});

test("a refused download is explained on the page", async ({ page }) => {
  await page.route("**/api/export", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "export is down" }) }));
  await page.goto("/data");
  await page.getByTestId("export-legacy").click();
  await expect(page.getByTestId("export-error")).toHaveText("export is down");
});

test("import checks a file first, then creates one proposal for review", async ({ page, request }) => {
  const created = await (await request.post("/api/nodes", { data: { type: "question", title: "Round-trip question", domain: "IMP" } })).json();
  expect(created.node.id).toBeTruthy();
  const snapshot = await (await request.get("/api/interchange/snapshot?revision=head&deterministic=1")).text();
  // A foreign copy (new lineage) so the file proposes something instead of being a no-op.
  const foreign = JSON.parse(snapshot);
  expect(foreign.format).toBe("explorer-graph");

  await page.goto("/data");
  await expect(page.getByTestId("import-submit")).toBeDisabled();
  await page.getByTestId("import-file").setInputFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{ nope") });
  await expect(page.getByTestId("import-preview")).toContainText("cannot be imported");
  await expect(page.getByTestId("import-submit")).toBeDisabled();

  await page.getByTestId("import-file").setInputFiles({ name: "same.egf.json", mimeType: "application/json", buffer: Buffer.from(snapshot) });
  await expect(page.getByTestId("import-preview")).toContainText("Ready to import");
  await page.getByTestId("import-submit").click();
  // The same workspace's own snapshot holds nothing new.
  await expect(page.getByTestId("import-done")).toHaveText("Nothing new in this file.");

  // An edited legacy export proposes a changed claim: one open proposal, then the Diff Workspace.
  const legacy = await (await request.get("/api/export")).json();
  const node = legacy.nodes.find((n: any) => n.id === created.node.id);
  node.title = "Round-trip question, reworded";
  await page.goto("/data");
  await page.getByTestId("import-file").setInputFiles({ name: "legacy.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(legacy)) });
  await expect(page.getByTestId("import-ops")).toContainText("Would propose");
  const before = (await (await request.get("/api/proposals")).json()).length;
  await page.getByTestId("import-submit").click();
  await expect(page).toHaveURL(/view=diff&compare=input:/);
  expect((await (await request.get("/api/proposals")).json()).length).toBe(before + 1);
  expect((await (await request.get("/api/graph")).json()).nodes.find((n: any) => n.id === created.node.id).title).toBe("Round-trip question");
});

test("the top bar leads to the page", async ({ page }) => {
  await page.goto("/");
  // #61 S1: the entry moved from a top-bar link into the top bar's overflow menu.
  await page.getByTestId("overflow-menu").click();
  await page.getByRole("menuitem", { name: "Import / Export" }).click();
  await expect(page).toHaveURL(/\/data$/);
});

test("restore asks for a confirmation, then writes the archive and says what came back", async ({ page }) => {
  let asked = "";
  await page.route("**/api/interchange/restores?*", (route) => {
    asked = route.request().url();
    return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ jobId: "j1", status: "published", namespace: "ns", head: { seq: 3 }, counts: { nodes: 4, edges: 2 }, replayed: false }) });
  });
  await page.goto("/data");
  await expect(page.getByTestId("restore-submit")).toBeDisabled();
  await page.getByTestId("restore-file").setInputFiles({ name: "not-zip.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await expect(page.getByTestId("restore-error")).toContainText("whole-workspace archive");
  await page.getByTestId("restore-file").setInputFiles({ name: "w.egf.zip", mimeType: "application/zip", buffer: Buffer.from("PK\u0003\u0004zip") });
  await expect(page.getByTestId("restore-submit")).toBeDisabled();
  await page.getByTestId("restore-confirm").check();
  await page.getByTestId("restore-submit").click();
  await expect(page.getByTestId("restore-done")).toContainText("4 nodes, 2 edges");
  expect(asked).toContain("confirm=restore-into-empty-workspace");
});

test("a restore into a workspace that has data is explained", async ({ page, request }) => {
  await request.post("/api/nodes", { data: { type: "question", title: "Already here", domain: "RST" } });
  // A real archive of this very workspace: valid, so the refusal is the server's own, not "invalid archive".
  const archive = Buffer.from(await (await request.get("/api/interchange/archive?acknowledgeSensitive=1&deterministic=1")).body());
  await page.goto("/data");
  await page.getByTestId("restore-file").setInputFiles({ name: "w.egf.zip", mimeType: "application/zip", buffer: archive });
  await page.getByTestId("restore-confirm").check();
  await page.getByTestId("restore-submit").click();
  await expect(page.getByTestId("restore-error")).toContainText("the target workspace is not empty");
  await expect(page.getByTestId("restore-done")).toHaveCount(0);
});
