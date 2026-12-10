#!/usr/bin/env node
/**
 * Runs a TypeScript entry point with the repository's extensionless imports (Node cannot resolve them itself).
 * Usage: node scripts/run-ts.mjs scripts/egf.ts <args>
 * Uses Vite's SSR loader only as a module transformer; no dev server is started and no network is used.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "vite";

const [entry, ...args] = process.argv.slice(2);
if (!entry) {
  console.error("usage: node scripts/run-ts.mjs <entry.ts> [args...]");
  process.exit(2);
}
process.argv = [process.argv[0], resolve(entry), ...args];

const server = await createServer({
  configFile: false,
  root: process.cwd(),
  appType: "custom",
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  ssr: { noExternal: true, external: ["node:sqlite"] },
});
let code = 0;
try {
  const mod = await server.ssrLoadModule(pathToFileURL(resolve(entry)).pathname);
  if (typeof mod.main === "function") code = (await mod.main(args)) ?? 0;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  code = 1;
} finally {
  await server.close();
}
process.exit(code);
