#!/usr/bin/env node
/**
 * #95 baseline: where does a first-time person land when an agent hands them `verificationUri`, and what does an empty
 * workspace offer first? Boots the real app (vite dev + Worker dev entry + a fresh, empty local D1), starts a real device
 * request through the public API, opens the returned `verificationUri` in Chromium and records what is on screen.
 *
 * Local only: no model or paid call, no network beyond localhost, no real user data (the workspace is empty).
 * Run from the repository root:  node docs/acceptance/95-first-run-memory/baseline.mjs [--out <dir>]
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const out = arg("--out") ?? "docs/acceptance/95-first-run-memory/baseline";
mkdirSync(out, { recursive: true });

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
  const state = mkdtempSync(join(tmpdir(), "explorer-95-"));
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

/** What a person can see and use without scrolling or hunting. */
async function observe(page) {
  return page.evaluate(() => {
    const vh = window.innerHeight;
    const box = (el) => (el ? el.getBoundingClientRect() : null);
    const visible = (el) => {
      const b = box(el);
      return Boolean(el && b && b.width > 0 && b.height > 0 && !el.closest("[hidden],[inert]"));
    };
    const inFirstScreen = (el) => visible(el) && box(el).top < vh && box(el).bottom > 0;
    const codeInput = document.querySelector('input[aria-label="Code from your agent"]');
    const capturePane = document.querySelector('[data-testid="capture-pane"]');
    const agentConnect = document.querySelector('[data-testid="agent-connect"]');
    const uploadFile = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Upload a capture file");
    const heading = document.querySelector("main h1, main h2, .shell-panel-head strong");
    return {
      path: location.pathname + location.search,
      windowSize: { width: window.innerWidth, height: vh },
      firstHeading: heading?.textContent?.trim() ?? null,
      capturePaneOpen: visible(capturePane),
      codeInputInDom: Boolean(codeInput),
      codeInputVisible: visible(codeInput),
      codeInputInFirstScreen: inFirstScreen(codeInput),
      codeInputTop: codeInput ? Math.round(box(codeInput).top + window.scrollY) : null,
      codeInputInsideCapturePane: Boolean(codeInput && capturePane?.contains(codeInput)),
      agentConnectInDom: Boolean(agentConnect),
      uploadCaptureFileVisible: visible(uploadFile),
      focused: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id ?? document.activeElement?.tagName ?? null,
      documentHeight: document.documentElement.scrollHeight,
    };
  });
}

const app = await startApp();
const results = [];
try {
  const browser = await chromium.launch();
  const capabilities = await (await fetch(`${app.url}/api/capabilities`)).json();
  const graph = await (await fetch(`${app.url}/api/graph`)).json();
  for (const vp of [
    { name: "1440", width: 1440, height: 900 },
    { name: "390", width: 390, height: 844 },
  ]) {
    for (const scheme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height }, colorScheme: scheme });
      // 1. Empty Home: what is the first thing offered?
      await page.goto(`${app.url}/`);
      await page.getByTestId("home-empty-state").waitFor();
      await page.waitForTimeout(300);
      results.push({ state: "empty-home", viewport: vp.name, scheme, ...(await observe(page)) });
      await page.screenshot({ path: `${out}/empty-home-${vp.name}-${scheme}.png`, fullPage: true });

      // 2. A real device request; open exactly the verificationUri the API returned.
      const start = await (
        await fetch(`${app.url}/capture-api/v1/device`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client: { name: "baseline-probe", kind: "other" } }),
        })
      ).json();
      await page.goto(start.verificationUri);
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(500);
      results.push({ state: "verification-uri", viewport: vp.name, scheme, verificationUri: start.verificationUri.replace(app.url, "<origin>"), ...(await observe(page)) });
      await page.screenshot({ path: `${out}/verification-uri-${vp.name}-${scheme}.png`, fullPage: false });
      await page.close();
    }
  }
  await browser.close();
  const summary = {
    note: "Fresh empty local D1, dev entry (capture API always on). Values are observations, not targets.",
    commit: execFileSync("git", ["rev-parse", "HEAD"]).toString().trim(),
    capabilities,
    emptyGraph: { nodes: graph.nodes.length, edges: graph.edges.length },
    results,
  };
  writeFileSync(`${out}/observations.json`, `${JSON.stringify(summary, null, 2)}\n`);
  for (const r of results) {
    console.log(
      `${r.state.padEnd(17)} ${r.viewport.padEnd(4)} ${r.scheme.padEnd(5)} path=${r.path} capturePane=${r.capturePaneOpen} codeInput dom=${r.codeInputInDom} firstScreen=${r.codeInputInFirstScreen} top=${r.codeInputTop} upload=${r.uploadCaptureFileVisible} focus=${r.focused}`,
    );
  }
} finally {
  await app.stop();
}
