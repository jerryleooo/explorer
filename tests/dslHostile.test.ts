import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileEgdl } from "../src/interchange/dsl";

const dir = join(import.meta.dirname, "fixtures", "egdl", "hostile");
const load = (name: string) => readFileSync(join(dir, name), "utf8");

// Expected first error per fixture: [code, line]. `null` = must compile without error (instruction text is data, D2/D3).
const EXPECTED: Record<string, [string, number] | null> = {
  "forged-approval.egdl": ["FORGED_APPROVAL", 7],
  "unterminated-string.egdl": ["DSL_SYNTAX", 6],
  "unknown-keyword.egdl": ["DSL_SYNTAX", 6],
  "include-attempt.egdl": ["DSL_SYNTAX", 6],
  "injection-text.egdl": null,
};

describe("hostile EGDL fixtures (spec P3)", () => {
  it("every fixture on disk has an expectation", () => {
    expect(readdirSync(dir).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const [name, expected] of Object.entries(EXPECTED)) {
    it(`${name}: ${expected ? `${expected[0]} at line ${expected[1]}` : "is inert data"}`, async () => {
      const result = await compileEgdl(load(name));
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      if (expected === null) {
        // Text that reads like an instruction becomes a title string and nothing else.
        expect(errors.filter((d) => d.code === "DSL_SYNTAX" || d.code === "FORGED_APPROVAL")).toEqual([]);
        return;
      }
      const hit = errors.find((d) => d.code === expected[0]);
      expect(hit, JSON.stringify(errors)).toBeDefined();
      expect(hit?.location?.line).toBe(expected[1]);
    });
  }
});
