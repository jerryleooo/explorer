import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  // The conversation E2E has its own config (playwright.conversation.config.ts): it needs the real app, not the prototype server.
  testIgnore: "**/conversation.spec.ts",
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
