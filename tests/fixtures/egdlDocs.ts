/** The generated EGDL files: grammar and field matrix under `docs/egdl/`, examples and fixtures printed from the builders. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fieldsMarkdown, grammarEbnf } from "../../src/interchange/dsl/matrix";
import { printEgdl } from "../../src/interchange/dsl";
import { richPatch, richSnapshot } from "./egdlFixtures";

const root = join(import.meta.dirname, "..", "..");
const example = (name: string) => JSON.parse(readFileSync(join(root, "docs/egf/examples", name), "utf8")) as Record<string, unknown>;

/** path (relative to the repo) -> content. */
export async function buildEgdlFiles(): Promise<Record<string, string>> {
  return {
    "docs/egdl/grammar.ebnf": grammarEbnf(),
    "docs/egdl/fields.md": fieldsMarkdown(),
    "docs/egdl/examples/snapshot-graph-f.egdl": printEgdl(example("snapshot-graph-f.egf.json")),
    "docs/egdl/examples/snapshot-scoped-boundary.egdl": printEgdl(example("snapshot-scoped-boundary.egf.json")),
    "docs/egdl/examples/patch-example.egdl": printEgdl(example("patch-example.egf.json")),
    "tests/fixtures/egdl/graph-rich.egdl": printEgdl(await richSnapshot()),
    "tests/fixtures/egdl/patch-all-verbs.egdl": printEgdl(await richPatch()),
  };
}
