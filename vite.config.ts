import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// The browser tests point each dev server at its own throwaway D1 state.
const persist = process.env.EXPLORER_PERSIST_DIR;

// `vite dev` runs the dev entry (local identity); `vite build` bundles the deployed entry from wrangler.jsonc,
// which always verifies Cloudflare Access. See docs/spec-conversation-map-ingestion.md §13.4.
export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    cloudflare({
      ...(command === "serve" ? { configPath: "./wrangler.dev.jsonc" } : {}),
      ...(persist ? { persistState: { path: persist }, inspectorPort: false } : {}),
    }),
  ],
}));
