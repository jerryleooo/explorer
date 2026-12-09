import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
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
