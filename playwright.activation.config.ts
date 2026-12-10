/**
 * #29 activation acceptance (tests/e2e/activation.app.spec.ts) on its **own** fresh local D1, Worker and port, so it never
 * shares a workspace with the default app suite (playwright.app.config.ts excludes it). Same dev entry: fixed local
 * identity, always-failing stand-in AI, structural mode only. Local only. Run with `pnpm e2e:activation`.
 */
import { defineConfig } from "@playwright/test";

const state = "node_modules/.tmp/e2e-activation-d1";
/** E2E_ACTIVATION_PORT moves it when another checkout already serves on the default port. */
const port = Number(process.env.E2E_ACTIVATION_PORT ?? 5196);

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "activation.app.spec.ts",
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
