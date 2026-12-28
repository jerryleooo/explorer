import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { generateAgentDocs } from "../src/capture/agentDocs";

export function main(): number {
  const root = join(import.meta.dirname, "..");
  const files = generateAgentDocs(readFileSync(join(root, "docs/agent-capture-guide.md"), "utf8"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    console.log(`wrote ${path}`);
  }
  return 0;
}
