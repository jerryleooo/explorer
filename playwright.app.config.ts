/**
 * End-to-end checks of the real app: the built Worker on `wrangler dev` over a fresh local D1.
 * Local only. Run with `pnpm exec playwright test -c playwright.app.config.ts`.
 */
import { defineConfig } from "@playwright/test";

const state = "node_modules/.tmp/e2e-app-d1";
const port = 5198;

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.app.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://localhost:${port}`, viewport: { width: 1600, height: 1000 } },
  webServer: {
    command: [
      `rm -rf ${state}`,
      "pnpm build",
      `pnpm exec wrangler d1 migrations apply DB --local -c wrangler.jsonc --persist-to ${state}`,
      `pnpm exec wrangler dev --local --persist-to ${state} --port ${port}`,
    ].join(" && "),
    url: `http://localhost:${port}/api/capabilities`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
