import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { generateJsonSchemas } from "../src/interchange/jsonSchema";

export function main(): number {
  const root = join(import.meta.dirname, "..");
  for (const [path, content] of Object.entries(generateJsonSchemas())) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    console.log(`wrote ${path}`);
  }
  return 0;
}
