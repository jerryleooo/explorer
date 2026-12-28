import { describe, expect, it } from "vitest";
import { artifactDigest, canonicalize } from "../src/interchange/canonical";
import { compileEgdl, formatEgdl, printEgdl, PrintError, validateEgdl } from "../src/interchange/dsl";
import { DSL_API_LIMITS } from "../src/interchange/dsl";
import { richPatch, richSnapshot, seal } from "./fixtures/egdlFixtures";

describe("EGDL printer and formatter (D5)", () => {
  it("is deterministic and `fmt` is idempotent on every printed document", async () => {
    for (const x of [await richSnapshot(), await richPatch()]) {
      const a = printEgdl(x);
      expect(printEgdl(JSON.parse(JSON.stringify(x)))).toBe(a);
      const once = (await formatEgdl(a)).text!;
      expect(once).toBe(a);
      expect((await formatEgdl(once)).text).toBe(once);
    }
  });

  it("statements written in any order lower to the same canonical JSON", async () => {
    const x = await richSnapshot();
    const text = printEgdl(x);
    const [head, ...blocks] = text.split(/\n\n(?=\S)/);
    const shuffled = [head!, ...[...blocks].reverse()].join("\n\n");
    expect(shuffled).not.toBe(text);
    const a = await compileEgdl(shuffled);
    expect(a.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(canonicalize(a.artifact)).toBe(canonicalize(x));
    // ...and fmt restores the canonical order
    expect((await formatEgdl(shuffled)).text).toBe(text);
  });

  it("an edited full document lowers with a recomputed digest that #16 accepts; an unedited one reports unedited", async () => {
    const x = await richSnapshot();
    const text = printEgdl(x);
    const edited = text.replace("confidence 0.6", "confidence 0.7");
    expect(edited).not.toBe(text);
    const c = await compileEgdl(edited);
    expect(c.unedited).toBe(false);
    expect(c.diagnostics.map((d) => `${d.code}/${d.severity}`)).toEqual(["DOCUMENT_EDITED/info"]);
    const art = c.artifact as { contentDigest: string; nodes: Array<{ id: string; confidence: number }> };
    expect(art.nodes.find((n) => n.id === "n_Q")!.confidence).toBe(0.7);
    const { contentDigest, ...rest } = art;
    expect(contentDigest).toBe(await artifactDigest(rest));
    const v = await validateEgdl(edited);
    expect(v.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(v.valid).toBe(true);
    expect((await compileEgdl(text)).unedited).toBe(true);
  });

  it("fmt keeps comments with the statement they belong to and leaves the digest line as written", async () => {
    const x = await richPatch();
    const text = printEgdl(x);
    const commented = text
      .replace("op add-e2:", "# adds the new evidence\n# second comment line\nop add-e2:")
      .replace("\nop conf:", "\n\nop conf: # inline comment\n")
      .concat("\n# trailing note\n");
    const formatted = (await formatEgdl(commented)).text!;
    expect(formatted).toContain("# adds the new evidence\n# second comment line\nop add-e2:");
    expect(formatted).toContain("# inline comment\nop conf:");
    expect(formatted.endsWith("# trailing note\n")).toBe(true);
    expect(formatted).toContain(`digest ${(x as { contentDigest: string }).contentDigest}`);
    expect((await formatEgdl(formatted)).text).toBe(formatted);
    // comments are not knowledge: the lowered JSON is unchanged
    expect(canonicalize((await compileEgdl(formatted)).artifact)).toBe(canonicalize(x));
  });

  it("long values: 100,000-char single-line ASCII and CJK bodies fold to short lines and restore exactly", async () => {
    const base = await richSnapshot();
    for (const body of ["a".repeat(100_000), "中".repeat(100_000), `${"x ".repeat(60_000)}\n${"\u{1F600}".repeat(5_000)}`]) {
      const x = await seal({ ...base, nodes: (base.nodes as Array<Record<string, unknown>>).map((n) => (n.id === "n_Q" ? { ...n, body } : n)) });
      const text = printEgdl(x);
      expect(Math.max(...text.split("\n").map((l) => l.length))).toBeLessThanOrEqual(4096);
      const c = await compileEgdl(text);
      expect(c.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect((c.artifact as { nodes: Array<{ id: string; body: string }> }).nodes.find((n) => n.id === "n_Q")!.body).toBe(body);
    }
  });

  it("a namespaced extension with a 70 KiB string folds and round-trips", async () => {
    const x = await seal({ ...(await richSnapshot()), extensions: { "com.example.big": { s: "é".repeat(70 * 1024), o: { n: [1, 2, 3], q: '"quoted" \\ back\nline' } } } });
    const text = printEgdl(x);
    expect(Math.max(...text.split("\n").map((l) => l.length))).toBeLessThanOrEqual(4096);
    expect(canonicalize((await compileEgdl(text)).artifact)).toBe(canonicalize(x));
  });

  it("a graph near the #16 body limit prints under the EGDL limit, round-trips, and parses in linear time", async () => {
    const base = await richSnapshot();
    const filler = (base.nodes as Array<Record<string, unknown>>)[0]!;
    const nodes = Array.from({ length: 3_000 }, (_, i) => ({ ...filler, id: `big_${String(i).padStart(5, "0")}`, title: `节点 ${i} ${"t".repeat(100)}`, body: `${"文本 text ".repeat(300)}${i}` }));
    const x = await seal({ ...base, nodes: [...(base.nodes as unknown[]), ...nodes].sort((a: any, b: any) => (a.id < b.id ? -1 : 1)) });
    const json = canonicalize(x);
    expect(json.length).toBeGreaterThan(8 * 1024 * 1024);
    const text = printEgdl(x);
    expect(new TextEncoder().encode(text).length).toBeLessThan(12 * 1024 * 1024);
    const started = Date.now();
    const c = await compileEgdl(text);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(c.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(canonicalize(c.artifact)).toBe(json);
  }, 60_000);

  it("export fails with DSL_EXPORT_TOO_LARGE rather than truncating", async () => {
    const x = await richSnapshot();
    expect(() => printEgdl(x, { limits: { ...DSL_API_LIMITS, documentBytes: 500 } })).toThrow(PrintError);
    try {
      printEgdl(x, { limits: { ...DSL_API_LIMITS, documentBytes: 500 } });
    } catch (error) {
      expect((error as PrintError).code).toBe("DSL_EXPORT_TOO_LARGE");
    }
  });
});
