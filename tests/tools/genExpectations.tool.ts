import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { buildExpectations } from "../fixtures/retrievalExpectations";
import { builtFixture } from "../fixtures/retrievalDb";

/** `pnpm gen:expectations` rewrites tests/fixtures/retrieval/expectations.v1.json from the planted topics. */
it("writes expectations.v1.json", async () => {
  const { fixture } = await builtFixture();
  const dir = join(import.meta.dirname, "..", "fixtures", "retrieval");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "expectations.v1.json");
  writeFileSync(file, `${JSON.stringify(buildExpectations(fixture), null, 2)}\n`);
  console.log(`wrote ${file}`);
});
