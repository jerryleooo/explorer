#!/usr/bin/env node
import { checkNodeVersion } from "./nodeCheck.mjs";

const node = checkNodeVersion(process.versions.node);
if (!node.ok) {
  console.error(node.message);
  process.exit(1);
}
if (process.argv[2] === "hook") {
  // What Claude Code runs. It loads only the hook code (no network, browser or upload module), prints nothing and always exits 0.
  try {
    const { hookMain } = await import("../src/hooks/hookEntry.ts");
    await hookMain(process.argv.slice(3), process.env);
  } catch {
    // never get in the way of the person's session
  }
  process.exit(0);
}
const { main } = await import("../src/main.ts");
process.exitCode = await main(process.argv.slice(2), process.env);
