import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

// The browser tests point each dev server at its own throwaway D1 state.
const persist = process.env.EXPLORER_PERSIST_DIR;

export default defineConfig({
  plugins: [react(), cloudflare(persist ? { persistState: { path: persist }, inspectorPort: false } : {})],
});
