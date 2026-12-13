import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildEgdlFiles } from "../tests/fixtures/egdlDocs";

/** `pnpm egdl:generate`: rewrites docs/egdl/{grammar.ebnf,fields.md,examples} and tests/fixtures/egdl/*.egdl from the code. */
export async function main(): Promise<number> {
  const root = join(import.meta.dirname, "..");
  for (const [path, content] of Object.entries(await buildEgdlFiles())) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    console.log(`wrote ${path}`);
  }
  return 0;
}
