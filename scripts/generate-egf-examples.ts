import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildExamples } from "../tests/fixtures/egfExamples";

export async function main(): Promise<number> {
  const root = join(import.meta.dirname, "..");
  for (const [path, content] of Object.entries(await buildExamples())) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    console.log(`wrote ${path}`);
  }
  return 0;
}
