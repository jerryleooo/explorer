import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalize } from "../src/interchange/canonical";
import { compileEgdl, formatEgdl, printEgdl, validateEgdl } from "../src/interchange/dsl";

const load = (name: string) => JSON.parse(readFileSync(`docs/egf/examples/${name}`, "utf8")) as Record<string, unknown>;

describe("EGDL round trip on the published #16 examples (AC1)", () => {
  for (const name of ["snapshot-graph-f.egf.json", "snapshot-scoped-boundary.egf.json", "patch-example.egf.json"]) {
    it(`JCS(lower(parse(print(x)))) == JCS(x) for ${name}`, async () => {
      const original = load(name);
      const text = printEgdl(original);
      const compiled = await compileEgdl(text);
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(canonicalize(compiled.artifact)).toBe(canonicalize(original));
      expect(compiled.unedited).toBe(true);
      // determinism + idempotent formatter
      expect(printEgdl(original)).toBe(text);
      const formatted = await formatEgdl(text);
      expect(formatted.text).toBe(text);
      const validation = await validateEgdl(text);
      expect(validation.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    });
  }
});

import { randomPatch, randomSnapshot, richPatch, richSnapshot } from "./fixtures/egdlFixtures";

async function roundTrip(x: Record<string, unknown>) {
  const text = printEgdl(x);
  const compiled = await compileEgdl(text);
  // the random generator may reference undeclared temp IDs: a semantic check, not a round-trip property
  const errors = compiled.diagnostics.filter((d) => d.severity === "error" && d.code !== "UNKNOWN_TEMP_ID");
  if (errors.length) throw new Error(JSON.stringify(errors.slice(0, 2)) + "\n" + text.slice(0, 1500));
  expect(canonicalize(compiled.artifact)).toBe(canonicalize(x));
  expect(compiled.unedited).toBe(true);
  expect(Math.max(...text.split("\n").map((l) => l.length))).toBeLessThanOrEqual(4096);
  expect(printEgdl(x)).toBe(text);
  const formatted = await formatEgdl(text);
  expect(formatted.diagnostics.filter((d) => d.severity === "error" && d.code !== "UNKNOWN_TEMP_ID")).toEqual([]);
  expect(formatted.text).toBe(text);
  return text;
}

describe("EGDL round trip on rich fixtures", () => {
  it("graph with every statement and field", async () => {
    const x = await richSnapshot();
    const text = await roundTrip(x);
    expect(text).toContain("frontier potential high");
    expect(text).toContain("boundary e_7");
    const v = await validateEgdl(text);
    expect(v.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });
  it("patch with all eleven verbs", async () => {
    const x = await richPatch();
    const text = await roundTrip(x);
    const v = await validateEgdl(text);
    expect(v.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });
  it("1,000 generated EGF objects round-trip", async () => {
    for (let i = 0; i < 1000; i++) {
      const x = i % 2 === 0 ? await randomSnapshot(i) : await randomPatch(i);
      try {
        await roundTrip(x);
      } catch (error) {
        throw new Error(`seed ${i}: ${error instanceof Error ? error.message.slice(0, 3000) : String(error)}`);
      }
    }
  }, 120_000);
});
