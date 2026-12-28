import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// The browser tests point each dev server at its own throwaway D1 state.
const persist = process.env.EXPLORER_PERSIST_DIR;
// `pnpm demo` serves the sample-workspace entry (worker/demo.ts) instead of the plain dev entry.
const devConfig = process.env.EXPLORER_DEMO === "1" ? "./wrangler.demo.jsonc" : "./wrangler.dev.jsonc";

// `vite dev` runs the dev entry (local identity); `vite build` bundles the deployed entry from wrangler.jsonc,
// which always verifies Cloudflare Access. See docs/spec-conversation-map-ingestion.md §13.4.
// Test switches for the onboarding acceptance (#95 §16.7). The Worker cannot read process.env, so they travel as dev-only
// Worker vars, set in `serve` mode only: `vite build` never passes them and the deployed bundle never mentions them.
const devVars: Record<string, string> = {};
if (process.env.EXPLORER_DEV_DEVICE_TTL_S) devVars.EXPLORER_DEV_DEVICE_TTL_S = process.env.EXPLORER_DEV_DEVICE_TTL_S;
if (process.env.EXPLORER_DEV_CAPTURE_API) devVars.EXPLORER_DEV_CAPTURE_API = process.env.EXPLORER_DEV_CAPTURE_API;

export default defineConfig(({ command }) => ({
  // Dev servers that run side by side (the #29 activation projects) each get their own cache, so one cannot serve another's entry.
  ...(process.env.EXPLORER_VITE_CACHE ? { cacheDir: process.env.EXPLORER_VITE_CACHE } : {}),
  plugins: [
    react(),
    cloudflare({
      ...(command === "serve" ? { configPath: devConfig } : {}),
      ...(command === "serve" && Object.keys(devVars).length > 0 ? { config: (c) => ({ vars: { ...c.vars, ...devVars } }) } : {}),
      ...(persist ? { persistState: { path: persist }, inspectorPort: false } : {}),
      // `vite dev` ignores public/_headers without this; the built app applies it regardless (#110 §4.3: no framing).
      experimental: { headersAndRedirectsDevModeSupport: true },
    }),
  ],
}));
