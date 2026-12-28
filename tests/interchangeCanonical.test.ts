import { describe, expect, it } from "vitest";
import { CanonicalError, artifactDigest, canonicalize, contentHashOf, digestOf, prettyCanonical } from "../src/interchange/canonical";

describe("AC4 — canonical JSON (JCS)", () => {
  it("sorts keys by UTF-16 order, drops whitespace and undefined members", () => {
    expect(canonicalize({ b: 1, a: [true, null, "x"], c: undefined, "é": 2, Z: 3 })).toBe('{"Z":3,"a":[true,null,"x"],"b":1,"é":2}');
  });

  it("formats numbers like ECMAScript and rejects non-finite ones", () => {
    expect(canonicalize([1e21, 1.5, -0, 0.000001, 100])).toBe("[1e+21,1.5,0,0.000001,100]");
    expect(() => canonicalize(Number.NaN)).toThrow(CanonicalError);
    expect(() => canonicalize({ x: Number.POSITIVE_INFINITY })).toThrow(CanonicalError);
  });

  it("escapes minimally and keeps Unicode exactly (no normalization)", () => {
    expect(canonicalize("a\"b\\c\n\u0001é🧠")).toBe('"a\\"b\\\\c\\n\\u0001é🧠"');
    const composed = "é";
    const decomposed = "é";
    expect(canonicalize(composed)).not.toBe(canonicalize(decomposed));
  });

  it("rejects lone surrogates", () => {
    expect(() => canonicalize("\ud800")).toThrow(CanonicalError);
    expect(() => canonicalize({ "\udc00": 1 })).toThrow(CanonicalError);
    expect(canonicalize("🧠")).toBe('"🧠"');
  });

  it("digests are stable, order independent and sensitive to Unicode form", async () => {
    expect(await digestOf({ a: 1, b: 2 })).toBe(await digestOf({ b: 2, a: 1 }));
    expect(await contentHashOf("é")).not.toBe(await contentHashOf("é"));
    expect(await contentHashOf("abc")).toBe("sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("the artifact digest ignores generatedAt and the digest itself", async () => {
    const a = await artifactDigest({ x: 1, generatedAt: "2026-01-01T00:00:00.000Z", contentDigest: "sha256:old" });
    const b = await artifactDigest({ x: 1 });
    expect(a).toBe(b);
  });

  it("pretty form parses back to the same canonical form", () => {
    const value = { z: [1, { b: 2, a: "é" }], a: null };
    const pretty = prettyCanonical(value);
    expect(pretty.endsWith("\n")).toBe(true);
    expect(canonicalize(JSON.parse(pretty))).toBe(canonicalize(value));
    expect(pretty.indexOf('"a"')).toBeLessThan(pretty.indexOf('"z"'));
  });
});
