/**
 * #95 first-run acceptance (docs/spec-agent-capture.md §16.9): one fresh local D1, Vite cache and port per project, so every
 * run starts at an EMPTY Home and no project shares a workspace with another or with `pnpm e2e:app` (which ignores these).
 *   desktop      1440×900                          onboarding.app.spec.ts (not @narrow)
 *   narrow       390×844                           onboarding.app.spec.ts (@narrow only)
 *   expiry       1440×900, device TTL 5 s          onboarding-expiry.app.spec.ts
 *   capture-off  1440×900, agent capture switched off  onboarding-off.app.spec.ts
 *   returning    1440×900, a workspace that already has a node   onboarding-returning.app.spec.ts
 *   memory       1440×900, empty Home, first-memory card, ends with an accepted draft   onboarding-memory.app.spec.ts
 *   memory-narrow 390×844, AC-O3 (390) and AC-O7                  onboarding-memory-narrow.app.spec.ts
 *   file         1440×900, AC-O6 manual fallback                  onboarding-file.app.spec.ts
 *   stale        1440×900, AC-O8 (a) stale draft                  onboarding-stale.app.spec.ts
 *   link         1440×900, #110 B3 capture links                  onboarding-link.app.spec.ts
 *   backfill     1440×900, #110 B2 CLI against the dev entry      backfill.app.spec.ts
 *   backfill-expiry 1440×900, device TTL 5 s, CLI code expires    backfill-expiry.app.spec.ts
 *   hooks-drafts 1440×900, #110 D2 `--drafts` confirm run             hooks-drafts.app.spec.ts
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

/** `--project a --project b` starts only those projects' servers (each one is a fresh D1 plus a Vite cache); no flag starts all. */
const picked = process.argv.flatMap((a, i, all) => (a === "--project" ? [all[i + 1]] : a.startsWith("--project=") ? [a.slice(10)] : []));
const only = <T extends { project: string }>(servers: T[]) => (picked.length ? servers.filter((s) => picked.includes(s.project)) : servers);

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
    { name: "memory", testMatch: "onboarding-memory.app.spec.ts", use: { baseURL: `http://localhost:${base + 5}`, viewport: { width: 1440, height: 900 } } },
    { name: "memory-narrow", testMatch: "onboarding-memory-narrow.app.spec.ts", use: { baseURL: `http://localhost:${base + 6}`, viewport: { width: 390, height: 844 } } },
    { name: "file", testMatch: "onboarding-file.app.spec.ts", use: { baseURL: `http://localhost:${base + 7}`, viewport: { width: 1440, height: 900 } } },
    { name: "stale", testMatch: "onboarding-stale.app.spec.ts", use: { baseURL: `http://localhost:${base + 8}`, viewport: { width: 1440, height: 900 } } },
    { name: "link", testMatch: "onboarding-link.app.spec.ts", use: { baseURL: `http://localhost:${base + 9}`, viewport: { width: 1440, height: 900 } } },
    { name: "backfill", testMatch: "backfill.app.spec.ts", use: { baseURL: `http://localhost:${base + 10}`, viewport: { width: 1440, height: 900 } } },
    { name: "backfill-expiry", testMatch: "backfill-expiry.app.spec.ts", use: { baseURL: `http://localhost:${base + 11}`, viewport: { width: 1440, height: 900 } } },
    { name: "hooks-drafts", testMatch: "hooks-drafts.app.spec.ts", use: { baseURL: `http://localhost:${base + 12}`, viewport: { width: 1440, height: 900 } } },
    { name: "capture-off", testMatch: "onboarding-off.app.spec.ts", use: { baseURL: `http://localhost:${base + 3}`, viewport: { width: 1440, height: 900 } } },
  ],
  webServer: only([
    { project: "desktop", ...devServer("desktop", base, "") },
    { project: "narrow", ...devServer("narrow", base + 1, "") },
    { project: "expiry", ...devServer("expiry", base + 2, "EXPLORER_DEV_DEVICE_TTL_S=5") },
    { project: "capture-off", ...devServer("off", base + 3, "EXPLORER_DEV_CAPTURE_API=off") },
    { project: "returning", ...devServer("returning", base + 4, "") },
    { project: "memory", ...devServer("memory", base + 5, "") },
    { project: "memory-narrow", ...devServer("memory-narrow", base + 6, "") },
    { project: "file", ...devServer("file", base + 7, "") },
    { project: "stale", ...devServer("stale", base + 8, "") },
    { project: "link", ...devServer("link", base + 9, "") },
    { project: "backfill", ...devServer("backfill", base + 10, "") },
    { project: "backfill-expiry", ...devServer("backfill-expiry", base + 11, "EXPLORER_DEV_DEVICE_TTL_S=5") },
    { project: "hooks-drafts", ...devServer("hooks-drafts", base + 12, "") },
  ]),
});
