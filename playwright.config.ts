import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  // Every workspace spec file boots its own dev server and database, so they run one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  projects: [
    { name: "workspace", testDir: "e2e", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, headless: true } },
    // App specs need the real Worker; see playwright.app.config.ts.
    { name: "layout", testDir: "tests/e2e", testIgnore: "**/*.app.spec.ts", use: { viewport: { width: 1600, height: 1000 } } },
  ],
  // Only the layout project uses this server; it serves the layout prototypes.
  webServer: {
    command: "pnpm exec vite --config prototypes/layout/vite.config.ts",
    url: "http://localhost:5199",
    reuseExistingServer: false,
  },
});
