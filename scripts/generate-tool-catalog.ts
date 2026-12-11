import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { catalogFileText } from "../src/agentTools/catalogDoc";

/** `pnpm capability:tools` writes capability/explorer-graph-tools.v1.json from the same code that serves `tools/list`. */
export function main(): number {
  writeFileSync(join(import.meta.dirname, "..", "capability", "explorer-graph-tools.v1.json"), catalogFileText());
  console.log("wrote capability/explorer-graph-tools.v1.json");
  return 0;
}
