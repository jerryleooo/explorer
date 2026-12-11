/**
 * #29 §3.3 sample workspace (`pnpm demo`, V1): the demo entry reports `demo: true`, shows the persistent
 * "Sample workspace — not your data" banner, lives on its own database and starts from the hand-authored `demo-seed`
 * map — manual revisions, no AI, nothing accepted on anyone's behalf. Importing input-2 into it takes the same
 * A2-structural path as a real workspace (pending attach_source on the seeded hypothesis).
 * Part of `pnpm e2e:activation` (project "demo"); the server is started by playwright.activation.config.ts.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// ── V1 isolation: the sample's database identity and its reset ownership (review of #55) ──────────────────────────────

const demoState = `node_modules/.tmp/e2e-activation-demo-state`;

test("V1 the plain dev entry opening the demo's persist directory sees none of the sample (separate database identity)", () => {
  const plainConfig = readFileSync("wrangler.dev.jsonc", "utf8");
  const demoConfig = readFileSync("wrangler.demo.jsonc", "utf8");
  const id = (text: string) => /"database_id":\s*"([^"]+)"/.exec(text)![1];
  expect(id(demoConfig), "the demo database id differs from the dev one").not.toBe(id(plainConfig));
  // Same persisted state, plain config: reads the dev-identity database, never the sample's. Done on a copy, so the live
  // sample directory never gains a database of the dev identity (which `--reset` would then, rightly, refuse to delete).
  const copy = "node_modules/.tmp/e2e-demo-isolation-copy";
  rmSync(copy, { recursive: true, force: true });
  cpSync(demoState, copy, { recursive: true });
  const run = (config: string) =>
    spawnSync("pnpm", ["exec", "wrangler", "d1", "execute", "DB", "--local", "-c", config, "--persist-to", copy, "--json", "--command", "SELECT COUNT(*) AS n FROM nodes"], { encoding: "utf8", timeout: 90_000 });
  const asDemo = run("wrangler.demo.jsonc");
  expect(asDemo.status, asDemo.stderr).toBe(0);
  expect(JSON.parse(asDemo.stdout)[0].results[0].n, "sanity: the demo config does see the seeded nodes").toBeGreaterThanOrEqual(seed.nodes.length);
  const asPlain = run("wrangler.dev.jsonc");
  if (asPlain.status === 0) expect(JSON.parse(asPlain.stdout)[0].results[0].n, "the plain config sees an empty database").toBe(0);
  else expect(asPlain.stdout + asPlain.stderr).toMatch(/no such table/i);
  rmSync(copy, { recursive: true, force: true });
});

test("V1 the seeder refuses a plain dev entry and writes nothing to it", async () => {
  const plain = `http://localhost:${apiPort}`;
  const head = async () => (await (await fetch(`${plain}/api/revisions/head`)).json()).seq as number;
  const nodes = async () => ((await (await fetch(`${plain}/api/graph`)).json()).nodes as unknown[]).length;
  const [headBefore, nodesBefore] = [await head(), await nodes()];
  const { seedDemo } = await import("../../scripts/demoSeed.mjs");
  await expect(seedDemo(plain)).rejects.toThrow(/refusing to seed/);
  expect(await head()).toBe(headBefore);
  expect(await nodes()).toBe(nodesBefore);
});

test("V1 reset only deletes a marked demo directory inside node_modules/.tmp; anything else is refused and left intact", () => {
  const scratch = mkdtempSync(join(tmpdir(), "explorer-demo-guard-"));
  const unmarked = "node_modules/.tmp/e2e-demo-guard-unmarked";
  rmSync(unmarked, { recursive: true, force: true });
  mkdirSync(unmarked, { recursive: true });
  writeFileSync(`${unmarked}/keep.txt`, "someone else's data");
  writeFileSync(`${scratch}/keep.txt`, "outside the repo");
  try {
    const refuse = (state: string) => {
      const res = spawnSync("node", ["scripts/demo.mjs", "--reset"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, DEMO_STATE_DIR: state, DEMO_PORT: "5390" } });
      expect(res.status, `${state}: ${res.stdout}${res.stderr}`).toBe(2);
      expect(res.stderr).toMatch(/refusing/);
    };
    refuse(unmarked); // inside the managed area, but not ours: no marker and not empty
    refuse(scratch); // outside node_modules/.tmp
    refuse("node_modules/.tmp"); // the managed root itself
    refuse("."); // the repository
    refuse("node_modules/.tmp/../.."); // traversal out of the area
    expect(readFileSync(`${unmarked}/keep.txt`, "utf8")).toBe("someone else's data");
    expect(readFileSync(`${scratch}/keep.txt`, "utf8")).toBe("outside the repo");
    expect(existsSync(`${demoState}/.explorer-demo-state`), "the running sample's directory carries the marker").toBe(true);
  } finally {
    rmSync(unmarked, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

const wranglerD1 = (config: string, dir: string, command: string) =>
  spawnSync("pnpm", ["exec", "wrangler", "d1", "execute", "DB", "--local", "-c", config, "--persist-to", dir, "--json", "--command", command], { encoding: "utf8", timeout: 90_000 });

test("V1 a marked directory that also holds a plain dev database is refused for reset and start; the plain database survives", async () => {
  const dir = "node_modules/.tmp/e2e-demo-guard-mixed";
  rmSync(dir, { recursive: true, force: true });
  try {
    const { prepareDemoDir, recordDemoDatabase } = await import("../../scripts/demoState.mjs");
    prepareDemoDir(dir, { reset: false });
    const migrated = spawnSync("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "-c", "wrangler.demo.jsonc", "--persist-to", dir], { encoding: "utf8", timeout: 90_000 });
    expect(migrated.status, migrated.stderr).toBe(0);
    recordDemoDatabase(dir);
    const made = wranglerD1("wrangler.dev.jsonc", dir, "CREATE TABLE plain_keep (x TEXT); INSERT INTO plain_keep VALUES ('keep')");
    expect(made.status, made.stderr).toBe(0);
    for (const args of [["--reset"], []]) {
      const res = spawnSync("node", ["scripts/demo.mjs", ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, DEMO_STATE_DIR: dir, DEMO_PORT: "5390" } });
      expect(res.status, `${args.join(" ")}: ${res.stdout}${res.stderr}`).toBe(2);
      expect(res.stderr).toMatch(/not the sample's/);
    }
    const kept = wranglerD1("wrangler.dev.jsonc", dir, "SELECT x FROM plain_keep");
    expect(kept.status, kept.stderr).toBe(0);
    expect(JSON.parse(kept.stdout)[0].results[0].x, "the plain database is intact").toBe("keep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("V1 a symlink on the state path never lets a start or reset create or delete anything outside node_modules/.tmp", () => {
  const outside = mkdtempSync(join(tmpdir(), "explorer-demo-symlink-"));
  const link = "node_modules/.tmp/e2e-demo-guard-link";
  rmSync(link, { force: true });
  writeFileSync(`${outside}/keep.txt`, "outside the repo");
  symlinkSync(outside, link);
  try {
    for (const args of [[], ["--reset"]]) {
      const res = spawnSync("node", ["scripts/demo.mjs", ...args], { encoding: "utf8", timeout: 30_000, env: { ...process.env, DEMO_STATE_DIR: `${link}/state`, DEMO_PORT: "5390" } });
      expect(res.status, `${args.join(" ")}: ${res.stdout}${res.stderr}`).toBe(2);
      expect(res.stderr).toMatch(/resolves outside/);
    }
    expect(existsSync(`${outside}/state`), "nothing was created through the link").toBe(false);
    expect(readFileSync(`${outside}/keep.txt`, "utf8")).toBe("outside the repo");
  } finally {
    rmSync(link, { force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("V1 a plain dev workspace nested inside a marked demo directory is refused for reset and start; its database survives", async () => {
  const dir = "node_modules/.tmp/e2e-demo-guard-nested";
  const nested = `${dir}/plain-workspace`;
  rmSync(dir, { recursive: true, force: true });
  try {
    const { prepareDemoDir, recordDemoDatabase } = await import("../../scripts/demoState.mjs");
    prepareDemoDir(dir, { reset: false });
    const migrated = spawnSync("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "-c", "wrangler.demo.jsonc", "--persist-to", dir], { encoding: "utf8", timeout: 90_000 });
    expect(migrated.status, migrated.stderr).toBe(0);
    recordDemoDatabase(dir);
    const made = wranglerD1("wrangler.dev.jsonc", nested, "CREATE TABLE plain_keep (x TEXT); INSERT INTO plain_keep VALUES ('keep')");
    expect(made.status, made.stderr).toBe(0);
    for (const args of [["--reset"], []]) {
      const res = spawnSync("node", ["scripts/demo.mjs", ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, DEMO_STATE_DIR: dir, DEMO_PORT: "5390" } });
      expect(res.status, `${args.join(" ")}: ${res.stdout}${res.stderr}`).toBe(2);
      expect(res.stderr).toMatch(/unrecognised content/);
    }
    const kept = wranglerD1("wrangler.dev.jsonc", nested, "SELECT x FROM plain_keep");
    expect(kept.status, kept.stderr).toBe(0);
    expect(JSON.parse(kept.stdout)[0].results[0].x, "the nested plain database is intact").toBe("keep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("V1 the trusted root is anchored to the repository: a node_modules/.tmp that is itself a symlink is refused", () => {
  // Runs the guard in a throwaway copy of the scripts, so the real node_modules/.tmp is never moved.
  const sandbox = mkdtempSync(join(tmpdir(), "explorer-demo-root-"));
  const outside = mkdtempSync(join(tmpdir(), "explorer-demo-outside-"));
  try {
    mkdirSync(`${sandbox}/scripts`);
    mkdirSync(`${sandbox}/node_modules`);
    for (const f of ["demo.mjs", "demoState.mjs", "demoSeed.mjs"]) writeFileSync(`${sandbox}/scripts/${f}`, readFileSync(`scripts/${f}`));
    symlinkSync(outside, `${sandbox}/node_modules/.tmp`);
    for (const args of [[], ["--reset"]]) {
      const res = spawnSync("node", ["scripts/demo.mjs", ...args], { cwd: sandbox, encoding: "utf8", timeout: 30_000, env: { ...process.env, DEMO_STATE_DIR: "node_modules/.tmp/state", DEMO_PORT: "5390" } });
      expect(res.status, `${args.join(" ")}: ${res.stdout}${res.stderr}`).toBe(2);
      expect(res.stderr).toMatch(/resolves to/);
    }
    expect(readdirSync(outside), "nothing was created through the symlinked root").toEqual([]);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
