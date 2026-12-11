#!/usr/bin/env node
/**
 * #61 layout measurement: boots the real app (vite dev + Worker + fresh local D1), seeds the shared #7 small
 * fixture through the public API, and measures the rendered shell in fresh browser contexts (empty storage).
 *
 * Measurement tool for the #61 design doc, not product code. The same script is re-run after each #61 slice
 * with a different --out to produce the "after" table.
 *
 *   node docs/acceptance/61-map-first/measure-layout.mjs --out docs/acceptance/61-map-first/baseline
 *
 * Writes <out>/measurements.json and <out>/*.png. Exits non-zero if the app does not start or a state cannot be reached.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { cpus, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { httpApi, seedSmall } from "../../../scripts/seed-diff-fixture.mjs";

const outArg = process.argv.indexOf("--out");
const out = outArg > 0 ? process.argv[outArg + 1] : "docs/acceptance/61-map-first/baseline";
mkdirSync(out, { recursive: true });

const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "1280", width: 1280, height: 800 },
  { name: "1024", width: 1024, height: 768 },
  { name: "768", width: 768, height: 1024 },
  { name: "390", width: 390, height: 844 },
];
const SCHEMES = ["light", "dark"];

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function startApp() {
  const state = mkdtempSync(join(tmpdir(), "explorer-61-"));
  const env = { ...process.env, CI: "1", EXPLORER_PERSIST_DIR: state };
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", state], { env, stdio: "pipe" });
  const port = await freePort();
  const url = `http://localhost:${port}`;
  const child = spawn("npx", ["vite", "dev", "--port", String(port), "--strictPort"], { env, detached: true, stdio: "pipe" });
  const stop = async () => {
    if (child.exitCode === null) process.kill(-child.pid, "SIGTERM");
    await new Promise((r) => (child.exitCode === null ? child.once("exit", r) : r()));
    rmSync(state, { recursive: true, force: true });
  };
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${url}/api/graph`)).ok) return { url, stop };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  await stop();
  throw new Error("dev server did not start");
}

/** Bounds of the shell: topbar, workspace and every direct column of the workspace grid. */
async function measure(page) {
  return page.evaluate(() => {
    const r = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
    };
    const ws = document.querySelector("main.workspace");
    const canvas = ws?.querySelector(":scope > .canvas");
    const columns = ws
      ? [...ws.children]
          .filter((c) => getComputedStyle(c).display !== "none" && c.getBoundingClientRect().width > 0)
          .map((c) => ({ el: c.tagName.toLowerCase() + (c.className ? `.${String(c.className).trim().split(/\s+/).join(".")}` : ""), ...r(c) }))
      : [];
    const topbar = document.querySelector("header.topbar");
    const toolbar = ws?.querySelector(":scope > .toolbar");
    const visibleButtons = (root) =>
      root ? [...root.querySelectorAll("button, a.btn, a[href]")].filter((b) => b.getBoundingClientRect().width > 0).length : 0;
    const convo = document.querySelector("[data-testid=conversation-panel]");
    const doc = document.documentElement;
    return {
      viewport: { w: window.innerWidth, h: window.innerHeight },
      topbar: r(topbar),
      topbarControls: visibleButtons(topbar),
      topbarInputs: topbar ? [...topbar.querySelectorAll("input")].filter((i) => i.getBoundingClientRect().width > 0).length : 0,
      pendingPillText: document.querySelector(".pending-pill")?.textContent?.trim() ?? null,
      toolbar: r(toolbar),
      toolbarControls: visibleButtons(toolbar),
      workspace: r(ws),
      canvas: r(canvas),
      canvasShareOfWorkspace: ws && canvas ? +(canvas.getBoundingClientRect().width / ws.getBoundingClientRect().width).toFixed(3) : null,
      canvasShareOfViewport: canvas ? +(canvas.getBoundingClientRect().width / window.innerWidth).toFixed(3) : null,
      gridTemplateColumns: ws ? getComputedStyle(ws).gridTemplateColumns : null,
      columns,
      conversation: convo ? { collapsed: convo.getAttribute("data-collapsed") === "true", ...r(convo) } : null,
      inspectorShowsHelp: Boolean(document.querySelector("aside.side .kbd-list")),
      horizontalOverflowPx: Math.max(0, doc.scrollWidth - doc.clientWidth),
      renderedNodes: document.querySelectorAll(".react-flow__node").length,
      renderedEdges: document.querySelectorAll(".react-flow__edge").length,
      storage: Object.fromEntries(Object.keys(localStorage).filter((k) => k.startsWith("explorer")).map((k) => [k, localStorage.getItem(k)])),
    };
  });
}

async function settle(page) {
  await page.waitForLoadState("networkidle");
  // Attached, not visible: on narrow viewports the canvas column can collapse to zero width, which is a finding.
  await page.locator(".react-flow__viewport").first().waitFor({ state: "attached", timeout: 20_000 });
  await page.waitForTimeout(600);
}

const app = await startApp();
const results = [];
try {
  const api = httpApi(app.url);
  const seed = await seedSmall(api);
  const pending = seed.proposals.b1;
  const openProposals = (await api("GET", "/proposals")).body.map((p) => ({ id: p.id, status: p.status }));
  const states = [
    { name: "map-default", path: "/map" },
    { name: "map-review", path: `/map?view=diff&compare=input:${pending}&layer=all&mode=diff` },
    { name: "map-changes", path: "/map?view=diff&compare=last_seen" },
    { name: "map-import", path: "/map", after: async (page) => page.getByRole("button", { name: /import/i }).first().click() },
  ];
  const browser = await chromium.launch();
  for (const vp of VIEWPORTS) {
    for (const scheme of SCHEMES) {
      for (const state of states) {
        // Every state starts from a fresh context: no saved panel width, collapse flag or camera.
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: scheme });
        const page = await context.newPage();
        await page.goto(`${app.url}${state.path}`);
        await settle(page);
        let reached = true;
        if (state.after) {
          try {
            await state.after(page);
            await page.waitForTimeout(400);
          } catch {
            reached = false;
          }
        }
        const m = await measure(page);
        const file = `${state.name}-${vp.name}-${scheme}.png`;
        await page.screenshot({ path: join(out, file) });
        console.log(`${state.name} ${vp.name} ${scheme}: canvas ${m.canvas?.w ?? "-"}px / workspace ${m.workspace?.w ?? "-"}px`);
        results.push({ state: state.name, viewport: vp.name, scheme, reached, screenshot: file, ...m });
        await context.close();
      }
    }
  }
  const version = browser.version();
  await browser.close();
  const head = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
  writeFileSync(
    join(out, "measurements.json"),
    JSON.stringify(
      {
        measuredAt: new Date().toISOString(),
        gitHead: head,
        environment: { os: `${platform()} ${release()}`, cpu: cpus()[0]?.model, chromium: version, deviceScaleFactor: 1 },
        fixture: {
          name: "seedSmall (scripts/seed-diff-fixture.mjs)",
          nodes: seed.stats.nodes,
          edges: seed.stats.edges,
          seededInputs: Object.keys(seed.proposals).length,
          b3ImportStatus: seed.b3Status,
          // Measured from the API, not assumed: every seeded input and its status after seeding.
          proposalsFromApi: openProposals,
        },
        results,
      },
      null,
      2,
    ),
  );
  console.log(`wrote ${results.length} measurements to ${out}`);
} finally {
  await app.stop();
}
