import { defineConfig } from "@playwright/test";

const APP_PORT = 5201;

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/conversation.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  webServer: {
    // The app on a fresh, throw-away local D1 with the dev entry (local identity, always-failing stand-in AI).
    command: `node scripts/e2e-server.mjs ${APP_PORT}`,
    url: `http://localhost:${APP_PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
