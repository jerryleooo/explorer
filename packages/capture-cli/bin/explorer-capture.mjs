#!/usr/bin/env node
import { checkNodeVersion } from "./nodeCheck.mjs";

const node = checkNodeVersion(process.versions.node);
if (!node.ok) {
  console.error(node.message);
  process.exit(1);
}
const { main } = await import("../src/main.ts");
process.exitCode = await main(process.argv.slice(2), process.env);
