/**
 * #29 §3.3 sample workspace (`pnpm demo`, V1): the demo entry reports `demo: true`, shows the persistent
 * "Sample workspace — not your data" banner, lives on its own database and starts from the hand-authored `demo-seed`
 * map — manual revisions, no AI, nothing accepted on anyone's behalf. Importing input-2 into it takes the same
 * A2-structural path as a real workspace (pending attach_source on the seeded hypothesis).
 * Part of `pnpm e2e:activation` (project "demo"); the server is started by playwright.activation.config.ts.
 */
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const trail = (name: string) => readFileSync(`evals/product-demo/agent-harness-trail/${name}`, "utf8");
const seed = JSON.parse(trail("demo-seed.json")) as { nodes: Array<{ title: string; type: string }>; edges: unknown[] };
const apiPort = Number(process.env.E2E_ACTIVATION_PORT ?? 5196);
const H1 = "Tool errors compound because the harness retries without fresh context";

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });

test("V1 the demo entry is marked as a demo; the plain dev entry is not", async ({ request }) => {
  expect((await (await request.get("/api/capabilities")).json()).demo).toBe(true);
  const plain = await fetch(`http://localhost:${apiPort}/api/capabilities`);
  expect((await plain.json()).demo, "the default dev entry never reports demo").toBe(false);
});

test("V1 the sample map is hand-authored manual revisions in a 'demo-seed' session; no AI proposal was accepted", async ({ request }) => {
  const graph = await (await request.get("/api/graph")).json();
  expect(graph.nodes.map((n: any) => n.title).sort()).toEqual(seed.nodes.map((n) => n.title).sort());
  expect(graph.edges).toHaveLength(seed.edges.length);
  const revisions: any[] = await (await request.get("/api/revisions?limit=100")).json();
  const real = revisions.filter((r) => r.seq > 0 && r.kind !== "baseline");
  expect(real.length).toBeGreaterThan(0);
  expect(real.every((r) => r.kind === "manual" && r.actorType !== "ai" && r.proposalId === null), "every seed revision is manual, human and proposal-free").toBeTruthy();
  expect((await (await request.get("/api/proposals")).json()), "no proposal exists in a fresh sample").toHaveLength(0);
  const events: any[] = await (await request.get("/api/events")).json();
  const sessions = new Set(events.map((e) => e.sessionId).filter(Boolean));
  expect(sessions.size, "all seeding happened in one session").toBe(1);
  const cursor = await (await request.get("/api/cursors/last_seen")).json();
  const head = await (await request.get("/api/revisions/head")).json();
  expect(cursor.revisionSeq, "the sample starts as seen: its own seed is not 'news'").toBe(head.seq);
});

test("V1 the banner is visible on every page; the sample has a frontier to continue from and no empty state", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("explorer.lang", "en"));
  await page.goto("/");
  await expect(page.getByTestId("demo-banner")).toContainText("Sample workspace — not your data");
  await expect(page.getByTestId("home-empty-state")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Continue exploring" })).toBeVisible();
  await page.screenshot({ path: `${process.env.ARTIFACTS_DIR ?? "test-results/activation"}/demo-home.png` });
  await page.goto("/map");
  await expect(page.getByTestId("demo-banner")).toBeVisible();
  await expect(page.getByTestId("add-related-hint-panel")).toContainText("Add a related source to see what changes");
  await page.screenshot({ path: `${process.env.ARTIFACTS_DIR ?? "test-results/activation"}/demo-map.png` });
});

test("V2a on the sample: importing input-2 proposes attach_source on the seeded hypothesis; nothing commits before accept", async ({ request }) => {
  const before = await (await request.get("/api/revisions/head")).json();
  const graphBefore = await (await request.get("/api/graph")).json();
  const h1 = graphBefore.nodes.find((n: any) => n.title === H1);
  expect(h1, "the seeded hypothesis exists").toBeTruthy();
  const created = await request.post("/api/conversation/turns", {
    data: { clientTurnId: "demo-input-2", intent: "organize", mode: "structural", attachments: [{ name: "input-2-ai-conversation.md", content: trail("input-2-ai-conversation.md"), origin: "mixed" }] },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  let turn = (await created.json()).turn;
  for (let i = 0; i < 50 && turn.status !== "completed"; i++) {
    await new Promise((r) => setTimeout(r, 100));
    turn = (await (await request.get(`/api/conversation/turns/${turn.id}`)).json()).turn;
  }
  expect(turn.status).toBe("completed");
  const view = await (await request.get(`/api/proposals/${turn.proposal.id}`)).json();
  const attach = view.operations.filter((o: any) => o.op.kind === "attach_source" && o.op.nodeId === h1.id);
  expect(attach, "attach_source on the seeded node").toHaveLength(1);
  expect(view.operations.every((o: any) => o.status === "pending")).toBeTruthy();
  expect((await (await request.get("/api/revisions/head")).json()).seq).toBe(before.seq);
});
