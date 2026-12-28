/**
 * #29 activation acceptance, three projects with a fresh local D1, Worker and port each, so no project shares a workspace
 * with another or with the default app suite (playwright.app.config.ts excludes them):
 *   api      tests/e2e/activation.app.spec.ts      A0–A7 through the HTTP API the UI calls (+ screenshots)
 *   browser  tests/e2e/activation.browser.spec.ts  the same journey clicked through in the browser
 *   demo     tests/e2e/activation.demo.spec.ts     `pnpm demo`: banner, separate database, seeded sample map
 *   restore  tests/e2e/activation.restore.spec.ts  A7 restore: the api project's archive restored into this clean instance (runs after api)
 * Dev entry: fixed local identity, always-failing stand-in AI, structural mode only. Local only: no AI, no network.
 * Run with `pnpm e2e:activation` (all) or `pnpm e2e:activation --project browser`.
 */
import { defineConfig } from "@playwright/test";

/** E2E_ACTIVATION_PORT moves the api project when another checkout already serves there; the others follow it. */
const apiPort = Number(process.env.E2E_ACTIVATION_PORT ?? 5196);
const browserPort = apiPort + 1;
const demoPort = apiPort + 2;
const restorePort = apiPort + 10;
const dir = "node_modules/.tmp";

const devServer = (state: string, port: number) => ({
  command: [
    `rm -rf ${state}`,
    `pnpm exec wrangler d1 migrations apply DB --local -c wrangler.dev.jsonc --persist-to ${state}`,
    `EXPLORER_PERSIST_DIR=${state} EXPLORER_VITE_CACHE=${state}-vite pnpm exec vite dev --port ${port} --strictPort --host localhost`,
  ].join(" && "),
  url: `http://localhost:${port}/api/capabilities`,
  reuseExistingServer: false,
  timeout: 120_000,
});

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  // RECORD=1 keeps a video of every test under test-results/ (a local file; nothing is uploaded).
  use: { viewport: { width: 1600, height: 1000 }, video: process.env.RECORD === "1" ? { mode: "on", size: { width: 1440, height: 900 } } : "off" },
  projects: [
    { name: "api", testMatch: "activation.app.spec.ts", use: { baseURL: `http://localhost:${apiPort}` } },
    { name: "browser", testMatch: "activation.browser.spec.ts", use: { baseURL: `http://localhost:${browserPort}` } },
    { name: "restore", testMatch: "activation.restore.spec.ts", dependencies: ["api"], use: { baseURL: `http://localhost:${restorePort}` } },
    { name: "demo", testMatch: "activation.demo.spec.ts", use: { baseURL: `http://localhost:${demoPort}` } },
  ],
  webServer: [
    devServer(`${dir}/e2e-activation-d1`, apiPort),
    devServer(`${dir}/e2e-activation-browser-d1`, browserPort),
    devServer(`${dir}/e2e-activation-restore-d1`, restorePort),
    {
      // The demo script resets its own database, migrates, serves the sample-workspace entry and seeds it; it prints
      // DEMO_READY only when the seed is in place.
      command: `EXPLORER_VITE_CACHE=${dir}/e2e-activation-demo-vite DEMO_PORT=${demoPort} DEMO_STATE_DIR=${dir}/e2e-activation-demo-state node scripts/demo.mjs --reset`,
      wait: { stdout: /DEMO_READY/ },
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});
