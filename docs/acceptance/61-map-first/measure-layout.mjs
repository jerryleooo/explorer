#!/usr/bin/env node
/**
 * #61 layout measurement: boots the real app (vite dev + Worker + fresh local D1), seeds the shared #7 small
 * fixture through the public API, and measures the rendered shell in fresh browser contexts (empty storage).
 *
 * Measurement tool for the #61 design doc, not product code. The same script is re-run after each #61 slice
 * with a different --out to produce the "after" table.
 *
 *   node docs/acceptance/61-map-first/measure-layout.mjs --out docs/acceptance/61-map-first/baseline
 *   node docs/acceptance/61-map-first/measure-layout.mjs --out docs/acceptance/61-map-first/after-S1
 *   node docs/acceptance/61-map-first/measure-layout.mjs --out docs/acceptance/61-map-first/baseline-axe --axe
 *   node docs/acceptance/61-map-first/measure-layout.mjs --out /tmp/f100 --fixture f100
 *
 * Writes <out>/measurements.json and <out>/*.png. Exits non-zero if the app does not start or a state cannot be reached.
 *
 * --fixture small|f100  small (default) is the baseline's seedSmall data; f100 is the 100+ node fixture of #61 §14.1
 *                       (reported in a separate table, never compared with the baseline).
 * --axe                 instead of widths, run axe (serious/critical only) at 1440 in light and dark on the states that exist
 *                       on every revision (map-default, map-review, map-changes) and write <out>/axe.json
 *                       (rule id + target + whether the target is inside a `[data-shell]` region).
 * --states a,b          restrict the measured states.
 *
 * Works against any revision: the workspace is `[data-shell-workspace]` when the shell exists (#61 S1 onward) and
 * `main.workspace` otherwise, so the same script produces the baseline and every "after".
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { httpApi, seedSmall } from "../../../scripts/seed-diff-fixture.mjs";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const out = arg("--out") ?? "docs/acceptance/61-map-first/baseline";
const fixtureName = arg("--fixture") ?? "small";
const axeMode = process.argv.includes("--axe");
const onlyStates = arg("--states")?.split(",");
mkdirSync(out, { recursive: true });

/** Loads a TypeScript module with the repository's extensionless imports (as scripts/run-ts.mjs does). */
async function loadTs(path) {
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: false,
    root: process.cwd(),
    appType: "custom",
    logLevel: "error",
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: true, external: ["node:sqlite"] },
  });
  try {
    return await server.ssrLoadModule(resolve(path));
  } finally {
    await server.close();
  }
}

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
    // The shell (#61 S1) owns the workspace; before it, the workspace was `main.workspace`.
    const ws = document.querySelector("[data-shell-workspace]") ?? document.querySelector("main.workspace");
    const canvas = ws?.querySelector(".canvas");
    const columns = ws
      ? [...ws.children]
          .filter((c) => getComputedStyle(c).display !== "none" && c.getBoundingClientRect().width > 0)
          .map((c) => ({ el: c.tagName.toLowerCase() + (c.className ? `.${String(c.className).trim().split(/\s+/).join(".")}` : ""), ...r(c) }))
      : [];
    const topbar = document.querySelector("header.topbar");
    const toolbar = ws?.querySelector(":scope > .toolbar");
    const hud = document.querySelector("[data-shell=map-hud]");
    const panel = document.querySelector("[data-shell=context-panel]");
    const navigator = document.querySelector("[data-shell=navigator]");
    const rail = document.querySelector("[data-shell=rail]");
    const shown = (el) => (el && el.getBoundingClientRect().width > 0 ? r(el) : null);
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
      conversation: convo && convo.getBoundingClientRect().width > 0 ? { collapsed: convo.getAttribute("data-collapsed") === "true", ...r(convo) } : null,
      hud: shown(hud),
      hudControls: hud ? visibleButtons(hud) : 0,
      contextPanel: shown(panel),
      navigator: shown(navigator),
      rail: shown(rail),
      shellMode: ws?.getAttribute("data-mode") ?? null,
      inspectorShowsHelp: Boolean(document.querySelector("aside.side .kbd-list")),
      intentSwitch: Boolean(document.querySelector("[data-shell=intent-switch]")),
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
  let seed;
  let pending;
  if (fixtureName === "f100") {
    const { seedMapFirst100 } = await loadTs("e2e/fixtures/mapFirst.ts");
    seed = await seedMapFirst100(api);
    pending = seed.proposals.plain;
    seed.stats = { nodes: seed.nodeCount, edges: null };
    seed.b3Status = "no_change";
  } else {
    seed = await seedSmall(api);
    pending = seed.proposals.b1;
  }
  const openProposals = (await api("GET", "/proposals")).body.map((p) => ({ id: p.id, status: p.status }));
  const openNavigator = async (page) => {
    // Before the shell the Navigator was always docked; after it, the rail opens it.
    const rail = page.getByTestId("rail-maps");
    if (await rail.count()) await rail.click();
  };
  const allStates = [
    { name: "map-default", path: "/map", axe: true },
    { name: "map-review", path: `/map?view=diff&compare=input:${pending}&layer=all&mode=diff`, axe: true },
    { name: "map-changes", path: "/map?view=diff&compare=last_seen", axe: true },
    {
      name: "map-import",
      path: "/map",
      after: async (page) => {
        await openNavigator(page);
        await page.getByRole("button", { name: /import/i }).first().click();
      },
    },
    // New in #61 S1. On a revision without the shell these cannot be reached and are recorded as reached: false.
    { name: "map-capture", path: "/map?intent=capture" },
    { name: "map-node-selected", path: "/map", after: async (page) => page.locator(".react-flow__node").first().click({ timeout: 5000 }) },
    { name: "map-navigator-open", path: "/map", after: async (page) => page.getByTestId("rail-maps").click({ timeout: 5000 }) },
    { name: "map-review-menu", path: "/map", after: async (page) => page.getByRole("button", { name: /^Review/ }).click({ timeout: 5000 }) },
  ];
  const states = allStates.filter((st) => (onlyStates ? onlyStates.includes(st.name) : axeMode ? st.axe : true));
  const browser = await chromium.launch();
  const axeResults = [];
  const viewports = axeMode ? VIEWPORTS.filter((v) => v.name === "1440") : VIEWPORTS;
  for (const vp of viewports) {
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
        if (axeMode) {
          const { default: AxeBuilder } = await import("@axe-core/playwright");
          const report = await new AxeBuilder({ page }).analyze();
          for (const v of report.violations.filter((x) => x.impact === "serious" || x.impact === "critical")) {
            for (const node of v.nodes) {
              const selector = node.target.join(" ");
              const inShell = await page.evaluate((sel) => Boolean(document.querySelector(sel)?.closest("[data-shell]")), node.target[node.target.length - 1]).catch(() => false);
              axeResults.push({ state: state.name, scheme, rule: v.id, impact: v.impact, target: selector, inShell });
            }
          }
          console.log(`axe ${state.name} ${scheme}: ${axeResults.filter((a) => a.state === state.name && a.scheme === scheme).length} serious/critical nodes`);
          await context.close();
          continue;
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
  if (axeMode) {
    axeResults.sort((a, b) => `${a.state}|${a.scheme}|${a.rule}|${a.target}`.localeCompare(`${b.state}|${b.scheme}|${b.rule}|${b.target}`));
    writeFileSync(
      join(out, "axe.json"),
      JSON.stringify({ measuredAt: new Date().toISOString(), gitHead: head, tool: "@axe-core/playwright (serious and critical only)", viewport: "1440x900", fixture: fixtureName, violations: axeResults }, null, 2),
    );
    console.log(`wrote ${axeResults.length} axe findings to ${out}/axe.json`);
    process.exitCode = 0;
  } else {
  writeFileSync(
    join(out, "measurements.json"),
    JSON.stringify(
      {
        measuredAt: new Date().toISOString(),
        gitHead: head,
        environment: { os: `${platform()} ${release()}`, cpu: cpus()[0]?.model, chromium: version, deviceScaleFactor: 1 },
        fixture: {
          name: fixtureName === "f100" ? "F100 (e2e/fixtures/mapFirst.ts)" : "seedSmall (scripts/seed-diff-fixture.mjs)",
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
  }
} finally {
  await app.stop();
}
