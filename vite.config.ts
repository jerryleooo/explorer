import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// `vite dev` runs the dev entry (local identity); `vite build` bundles the deployed entry from wrangler.jsonc,
// which always verifies Cloudflare Access. See docs/spec-conversation-map-ingestion.md §13.4.
export default defineConfig(({ command }) => ({
  plugins: [react(), cloudflare(command === "serve" ? { configPath: "./wrangler.dev.jsonc" } : undefined)],
}));
