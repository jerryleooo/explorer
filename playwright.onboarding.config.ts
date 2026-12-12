/**
 * #95 first-run acceptance (docs/spec-agent-capture.md §16.9): one fresh local D1, Vite cache and port per project, so every
 * run starts at an EMPTY Home and no project shares a workspace with another or with `pnpm e2e:app` (which ignores these).
 *   desktop      1440×900                          onboarding.app.spec.ts (not @narrow)
 *   narrow       390×844                           onboarding.app.spec.ts (@narrow only)
 *   expiry       1440×900, device TTL 5 s          onboarding-expiry.app.spec.ts
 *   capture-off  1440×900, agent capture switched off  onboarding-off.app.spec.ts
 *   returning    1440×900, a workspace that already has a node   onboarding-returning.app.spec.ts
 * The dev entry (fixed local identity, always-failing stand-in AI) is the only server. Local only: no AI, no network, synthetic
 * material. The two test switches are Worker bindings set by Vite in `serve` mode and absent from the deployed bundle.
 * Run with `pnpm e2e:onboarding` (all) or `pnpm e2e:onboarding --project narrow`.
 */
import { defineConfig } from "@playwright/test";

/** E2E_ONBOARDING_PORT moves the first project when another checkout already serves there; the others follow it. */
const base = Number(process.env.E2E_ONBOARDING_PORT ?? 5210);
const dir = "node_modules/.tmp";

const devServer = (name: string, port: number, env: string) => {
  const state = `${dir}/e2e-onboarding-${name}-d1`;
  return {
    command: [
      `rm -rf ${state}`,
      `pnpm exec wrangler d1 migrations apply DB --local -c wrangler.dev.jsonc --persist-to ${state}`,
      `${env} EXPLORER_PERSIST_DIR=${state} EXPLORER_VITE_CACHE=${state}-vite pnpm exec vite dev --port ${port} --strictPort --host localhost`,
    ].join(" && "),
    url: `http://localhost:${port}/api/capabilities`,
    reuseExistingServer: false,
    timeout: 120_000,
  };
};

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  projects: [
    { name: "desktop", testMatch: "onboarding.app.spec.ts", grepInvert: /@narrow/, use: { baseURL: `http://localhost:${base}`, viewport: { width: 1440, height: 900 } } },
    { name: "narrow", testMatch: "onboarding.app.spec.ts", grep: /@narrow/, use: { baseURL: `http://localhost:${base + 1}`, viewport: { width: 390, height: 844 } } },
    { name: "expiry", testMatch: "onboarding-expiry.app.spec.ts", use: { baseURL: `http://localhost:${base + 2}`, viewport: { width: 1440, height: 900 } } },
    { name: "returning", testMatch: "onboarding-returning.app.spec.ts", use: { baseURL: `http://localhost:${base + 4}`, viewport: { width: 1440, height: 900 } } },
    { name: "capture-off", testMatch: "onboarding-off.app.spec.ts", use: { baseURL: `http://localhost:${base + 3}`, viewport: { width: 1440, height: 900 } } },
  ],
  webServer: [
    devServer("desktop", base, ""),
    devServer("narrow", base + 1, ""),
    devServer("expiry", base + 2, "EXPLORER_DEV_DEVICE_TTL_S=5"),
    devServer("off", base + 3, "EXPLORER_DEV_CAPTURE_API=off"),
    devServer("returning", base + 4, ""),
  ],
});
