import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// The browser tests point each dev server at its own throwaway D1 state.
const persist = process.env.EXPLORER_PERSIST_DIR;
// `pnpm demo` serves the sample-workspace entry (worker/demo.ts) instead of the plain dev entry.
const devConfig = process.env.EXPLORER_DEMO === "1" ? "./wrangler.demo.jsonc" : "./wrangler.dev.jsonc";

// `vite dev` runs the dev entry (local identity); `vite build` bundles the deployed entry from wrangler.jsonc,
// which always verifies Cloudflare Access. See docs/spec-conversation-map-ingestion.md §13.4.
export default defineConfig(({ command }) => ({
  // Dev servers that run side by side (the #29 activation projects) each get their own cache, so one cannot serve another's entry.
  ...(process.env.EXPLORER_VITE_CACHE ? { cacheDir: process.env.EXPLORER_VITE_CACHE } : {}),
  plugins: [
    react(),
    cloudflare({
      ...(command === "serve" ? { configPath: devConfig } : {}),
      ...(persist ? { persistState: { path: persist }, inspectorPort: false } : {}),
    }),
  ],
}));
