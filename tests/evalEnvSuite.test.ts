import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { caseJsonSchema, caseSchema } from "../src/evalEnv/caseSchema";
import { GraphAgentEnv } from "../src/evalEnv/env";
import { SAFE_KEY, lintRawCase, lintSuite } from "../src/evalEnv/lint";
import { loadSuite } from "../src/evalEnv/suite";
import { loadValidatorEntries, runValidatorSet } from "../src/evalEnv/validatorSet";

const suite = loadSuite();

describe("suite files", () => {
  it("lint passes on all committed cases", async () => {
    const { errors } = await lintSuite();
    expect(errors).toEqual([]);
  }, 120_000);

  it("has >= 20 reviewed dev cases, bilingual, with unique SAFE_KEY keys and no held-out bodies", () => {
    expect(suite.cases.length).toBeGreaterThanOrEqual(20);
    const keys = suite.cases.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const c of suite.cases) {
      expect(SAFE_KEY.test(c.key)).toBe(true);
      expect(c.case.provenance.reviewedBy.length).toBeGreaterThan(0);
      expect(c.case.partition).toBe("dev");
    }
    expect(suite.cases.some((c) => c.case.languages.includes("zh"))).toBe(true);
    expect(suite.suite.cases.filter((c) => c.partition === "heldout")).toEqual([]);
  });

  it("generated JSON Schema matches the committed one (drift test)", () => {
    const committed = JSON.parse(readFileSync(join(suite.root, "schema", "case.v1.json"), "utf8"));
    expect(committed).toEqual(JSON.parse(JSON.stringify(caseJsonSchema())));
  });

  it("lists both interleave cases as runnable in suite.json", () => {
    const cases = suite.suite.cases.filter((c) => c.id?.includes("interleave") || c.id === "stale-base-conflict");
    expect(cases).toHaveLength(2);
    expect(cases.every((entry) => entry.pending === undefined)).toBe(true);
  });
});

describe("timing lint (v1)", () => {
  const base = JSON.parse(readFileSync(join(suite.root, "cases", "cross-domain-link.json"), "utf8"));
  it("rejects a fixture that pins a non-head revision", () => {
    const raw = { ...base, initial: { ...base.initial, history: [{ label: "later", operations: [] }], acceptedRevisionLabel: "seed" } };
    expect(lintRawCase(raw).join("\n")).toMatch(/non-head revision/);
  });
  it("rejects interleave before the candidate returns", () => {
    const raw = { ...base, interleave: [{ afterEvent: "agent_started", operations: [] }] };
    expect(lintRawCase(raw).join("\n")).toMatch(/after candidate_returned/);
    expect(caseSchema.safeParse(raw).success).toBe(false);
  });
  it("accepts the committed cases", () => {
    for (const file of readdirSync(join(suite.root, "cases"))) expect(lintRawCase(JSON.parse(readFileSync(join(suite.root, "cases", file), "utf8")))).toEqual([]);
  });
});

describe("validator acceptance set (not gated, not counted)", () => {
  it("yields the exact expected statuses and diagnostics", async () => {
    const outcomes = await runValidatorSet(suite);
    expect(outcomes.filter((o) => o.status === "failed")).toEqual([]);
    expect(Object.fromEntries(outcomes.map((o) => [o.id, o.status]))).toEqual({
      "anchor-quote-mismatch": "passed",
      "attach-source-missing-id": "passed",
      "claim-origin-spoof": "passed",
      "closure-limit-exceeded": "passed",
      "source-ref-unproven": "passed",
    });
  }, 120_000);
  it("is not part of the gated suite", () => {
    const ids = new Set(loadValidatorEntries(suite.root).map((e) => e.id));
    for (const c of suite.cases) expect(ids.has(c.case.id)).toBe(false);
  });
});

describe("agent surface", () => {
  it("observation contains no expectations, graders or golden patches", async () => {
    const loaded = suite.cases.find((c) => c.case.id === "same-title-distinct-claims")!;
    const env = await GraphAgentEnv.reset({ loaded, seed: 1, driver: "node" });
    try {
      const text = JSON.stringify(await env.observe());
      for (const word of ["expected", "forbidden", "strictScope", "graders", "golden", "oracle", "required"]) expect(text).not.toContain(`"${word}"`);
      expect(text).not.toContain("hypothesis-distinct");
    } finally {
      await env.close();
    }
  });

  it("src/evalEnv is not in the module graph of worker/index.ts", () => {
    const root = resolve(__dirname, "..");
    const seen = new Set<string>();
    const resolveImport = (from: string, spec: string): string | null => {
      if (!spec.startsWith(".")) return null;
      const base = resolve(dirname(from), spec);
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) if (existsSync(cand) && !readdirSafe(cand)) return cand;
      return null;
    };
    const readdirSafe = (p: string) => {
      try {
        return readdirSync(p).length >= 0;
      } catch {
        return false;
      }
    };
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
        const next = resolveImport(file, m[1]!);
        if (next) walk(next);
      }
    };
    walk(join(root, "worker", "index.ts"));
    expect(seen.size).toBeGreaterThan(5);
    expect([...seen].filter((f) => f.includes(`${join("src", "evalEnv")}`))).toEqual([]);
  });
});
