import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prettyCanonical } from "../src/interchange/canonical";
import { generateJsonSchemas } from "../src/interchange/jsonSchema";
import { EGF_VERSION, PATCH_OP_KINDS, SUPPORTED_FEATURES, patchOpSchema } from "../src/interchange/schema";
import { validateArtifact } from "../src/interchange/validate";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { parsePatchOpInput } from "../worker/validation";
import { buildExamples } from "./fixtures/egfExamples";
import { seedGraphF } from "./fixtures/graphF";
import { NodeSqliteDatabase } from "./nodeSqlite";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("EGF schemas", () => {
  it("published JSON Schemas match the zod source (regenerate with `pnpm schemas:generate`)", () => {
    const generated = generateJsonSchemas();
    expect(Object.keys(generated).length).toBeGreaterThanOrEqual(4);
    for (const [path, content] of Object.entries(generated)) expect(read(path), path).toBe(content);
  });

  it("published examples match the generator (regenerate with `pnpm examples:generate`)", async () => {
    for (const [path, content] of Object.entries(await buildExamples())) expect(read(path), path).toBe(content);
  });

  it("AC4: every published example validates and snapshot -> parse -> serialize is byte-identical", async () => {
    for (const path of Object.keys(await buildExamples())) {
      const text = read(path);
      const result = await validateArtifact(text);
      expect(result.diagnostics, path).toEqual([]);
      expect(result.valid, path).toBe(true);
      expect(prettyCanonical(JSON.parse(text))).toBe(text);
    }
  });

  it("covers every #6 patch operation kind with the same names as the request parser", () => {
    const kinds = patchOpSchema.options.map((option) => option.shape.kind.value).sort();
    expect(kinds).toEqual([...PATCH_OP_KINDS].sort());
    // The #6 parser knows every kind and rejects anything else.
    for (const kind of PATCH_OP_KINDS) {
      expect(() => parsePatchOpInput({ kind, opId: "x" })).not.toThrow(/unknown patch operation kind/);
    }
    expect(() => parsePatchOpInput({ kind: "drop_table" })).toThrow(/unknown patch operation kind/);
  });

  it("publishes its features and version", () => {
    expect(EGF_VERSION).toBe("1.0");
    expect(SUPPORTED_FEATURES).toContain("layout:live");
  });
});

describe("version negotiation (spec §4.5)", () => {
  const base = JSON.parse(read("docs/egf/examples/patch-example.egf.json")) as Record<string, unknown>;
  const reseal = async (mutate: (doc: Record<string, unknown>) => void) => {
    const doc = structuredClone(base);
    mutate(doc);
    const { sealArtifact } = await import("../src/interchange/seal");
    const { contentDigest: _ignored, ...body } = doc;
    return sealArtifact(body);
  };

  it("rejects another format, a higher major version and unknown required features", async () => {
    expect((await validateArtifact(JSON.stringify({ format: "other" }))).diagnostics[0]?.code).toBe("UNSUPPORTED_FORMAT");
    expect((await validateArtifact(await reseal((d) => (d.formatVersion = "2.0")))).diagnostics[0]?.code).toBe("UNSUPPORTED_VERSION");
    expect((await validateArtifact(await reseal((d) => (d.requires = ["time-travel"])))).diagnostics[0]?.code).toBe("UNSUPPORTED_REQUIRED_FEATURE");
  });

  it("rejects unknown fields, but drops those of an unknown optional feature from a newer minor with a loss entry", async () => {
    const strict = await validateArtifact(await reseal((d) => (d.surprise = 1)));
    expect(strict.valid).toBe(false);
    expect(strict.diagnostics.some((d) => d.code === "UNKNOWN_FIELD" && d.path === "/surprise")).toBe(true);

    const newer = await reseal((d) => {
      d.formatVersion = "1.3";
      d.features = ["annotations"];
      d.annotations = [{ note: "x" }];
    });
    const lenient = await validateArtifact(newer);
    expect(lenient.diagnostics).toEqual([]);
    expect(lenient.valid).toBe(true);
    expect(lenient.lossReport).toEqual([{ code: "unknown_optional_field", message: "dropped /annotations" }]);

    const undeclared = await validateArtifact(await reseal((d) => ((d.formatVersion = "1.3"), (d.annotations = []))));
    expect(undeclared.diagnostics.some((d) => d.code === "UNKNOWN_FIELD")).toBe(true);
  });

  it("explains that archives are not JSON documents", async () => {
    const result = await validateArtifact(await reseal((d) => (d.kind = "archive-manifest")));
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0]?.path).toBe("/kind");
  });
});

describe("legacy GraphExport v1 (spec §4.7)", () => {
  it("maps a real exportAll() to a revision-less snapshot with a loss report", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase());
    const seed = await seedGraphF(repo);
    const legacy = await repo.exportAll();
    const result = await validateArtifact(JSON.stringify(legacy));
    expect(result.diagnostics).toEqual([]);
    expect(result.kind).toBe("legacy_v1");
    expect(result.valid).toBe(true);
    const accepted = await repo.getGraph();
    expect(result.counts.nodes).toBe(accepted.nodes.length);
    expect(result.counts.edges).toBe(accepted.edges.length);
    const codes = result.lossReport.map((l) => l.code);
    expect(codes).toContain("legacy_v1_no_revision_history");
    expect(codes).toContain("legacy_v1_additive_keys_ignored");
    expect(seed.headSeq).toBeGreaterThan(0);
    expect(result.artifact && "namespace" in result.artifact ? result.artifact.namespace : "x").toBeNull();
  });

  it("rejects a malformed v1 export without trusting it", async () => {
    const result = await validateArtifact(JSON.stringify({ version: 1, exportedAt: "x", nodes: [{ id: "n1", type: "bogus" }], edges: [], sources: [] }));
    expect(result.valid).toBe(false);
    expect(result.diagnostics.every((d) => d.code === "SCHEMA_INVALID")).toBe(true);
  });
});
