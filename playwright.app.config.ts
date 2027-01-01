/**
 * End-to-end checks of the real app on a fresh local D1. The deployed entry (worker/index.ts) is fail-closed and always
 * verifies Cloudflare Access, so these run the dev entry (worker/dev.ts: fixed local identity, always-failing stand-in AI)
 * through `vite dev`.
 * Local only. Run with `pnpm exec playwright test -c playwright.app.config.ts`.
 */
import { defineConfig } from "@playwright/test";

const state = "node_modules/.tmp/e2e-app-d1";
/** Fixed by default; E2E_APP_PORT moves it when another checkout is already serving app specs on 5198. */
const port = Number(process.env.E2E_APP_PORT ?? 5198);

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.app.spec.ts",
  // The #29 activation and #95 onboarding acceptance need a clean workspace of their own: playwright.activation.config.ts, playwright.onboarding.config.ts.
  testIgnore: ["**/activation.app.spec.ts", "**/onboarding*.app.spec.ts", "**/backfill*.app.spec.ts", "**/hooks-drafts.app.spec.ts"],
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://localhost:${port}`, viewport: { width: 1600, height: 1000 } },
  webServer: {
    command: [
      `rm -rf ${state}`,
      `pnpm exec wrangler d1 migrations apply DB --local -c wrangler.dev.jsonc --persist-to ${state}`,
      `EXPLORER_PERSIST_DIR=${state} pnpm exec vite dev --port ${port} --strictPort --host localhost`,
    ].join(" && "),
    url: `http://localhost:${port}/api/capabilities`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
