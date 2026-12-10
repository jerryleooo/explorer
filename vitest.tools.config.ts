import { defineConfig } from "vitest/config";

/** Runs the repository's command-line tools (`pnpm accept:retrieval`, `bench:retrieval`, …) under the TypeScript pipeline. */
export default defineConfig({
  test: { include: ["tests/tools/*.tool.ts"], environment: "node", testTimeout: 900_000, hookTimeout: 900_000, reporters: ["default"], fileParallelism: false },
});
