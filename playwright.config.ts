import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  // App specs need the real Worker; see playwright.app.config.ts.
  testIgnore: "**/*.app.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: { viewport: { width: 1600, height: 1000 } },
  webServer: {
    command: "pnpm exec vite --config prototypes/layout/vite.config.ts",
    url: "http://localhost:5199",
    reuseExistingServer: false,
  },
});
