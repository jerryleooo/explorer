import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prettyCanonical } from "../src/interchange/canonical";
import { generateJsonSchemas } from "../src/interchange/jsonSchema";
import { toPatchRequestOp } from "../src/interchange/patchRequest";
import { EGF_VERSION, PATCH_OP_KINDS, SUPPORTED_FEATURES, patchOpSchema, patchOperationSchema, type PatchOperationArtifact } from "../src/interchange/schema";
import { validateArtifact } from "../src/interchange/validate";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { parsePatchOpInput } from "../worker/validation";
import { buildExamples } from "./fixtures/egfExamples";
import { seedGraphF } from "./fixtures/graphF";
import { NodeSqliteDatabase } from "./nodeSqlite";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("AC4 — EGF schemas", () => {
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

  it("covers every #6 patch operation kind by name", () => {
    const kinds = patchOpSchema.options.map((option) => option.shape.kind.value).sort();
    expect(kinds).toEqual([...PATCH_OP_KINDS].sort());
    expect(() => parsePatchOpInput({ kind: "drop_table" })).toThrow(/unknown patch operation kind/);
  });

  it("an EGF operation maps to what the #6 request parser reads, field by field (null, absent and expect kept)", () => {
    const operations: PatchOperationArtifact[] = [
      { opId: "a", dependsOn: [], op: { kind: "add_node", nodeId: "$n", node: { type: "evidence", title: "T", body: "B", domain: "d", confidence: null, status: "open", stopNote: null, generationType: "human", anchor: { lineStart: 1, lineEnd: 2, quote: "q" }, claimAttribution: { origin: "external", speaker: "S" }, frontier: { nextAction: "go" }, x: 1, y: null } } },
      { opId: "b", dependsOn: ["a"], op: { kind: "add_edge", edgeId: "$e", sourceId: "$n", targetId: "n1", type: "supports", generationType: "ai_extracted" } },
      { opId: "c", dependsOn: [], op: { kind: "update_node", nodeId: "n1", set: { confidence: null, stopNote: null }, expect: { confidence: 0.5 } } },
      { opId: "d", dependsOn: [], op: { kind: "remove_node", nodeId: "n1", expect: { title: "T" } } },
      { opId: "e", dependsOn: [], op: { kind: "update_edge", edgeId: "e1", set: { type: "led_to" }, expect: { type: "supports" } } },
      { opId: "f", dependsOn: [], op: { kind: "remove_edge", edgeId: "e1", expect: { type: "supports" } } },
      { opId: "g", dependsOn: [], op: { kind: "merge_nodes", fromId: "n1", intoId: "n2" } },
      { opId: "h", dependsOn: [], op: { kind: "attach_source", nodeId: "n1", sourceId: "s1", anchor: { lineStart: 1, lineEnd: 1, quote: "x" }, claimAttribution: { origin: "personal" } } },
      { opId: "i", dependsOn: [], op: { kind: "set_frontier", nodeId: "n1", set: { potential: "high", uncertainty: null, nextAction: "n", blockedBy: null, reopenCondition: null }, expect: null } },
      { opId: "j", dependsOn: [], op: { kind: "clear_frontier", nodeId: "n1", expect: { potential: "low", uncertainty: null, nextAction: null, blockedBy: null, reopenCondition: null } } },
      { opId: "k", dependsOn: [], op: { kind: "set_status", nodeId: "n1", status: "parked", stopNote: "later", expect: { status: "open" } } },
    ];
    expect(new Set(operations.map((o) => o.op.kind))).toEqual(new Set(PATCH_OP_KINDS));
    for (const operation of operations) {
      expect(patchOperationSchema.safeParse(operation).success, operation.opId).toBe(true);
      const parsed = parsePatchOpInput(toPatchRequestOp(operation)) as unknown as Record<string, any>;
      expect(parsed.kind).toBe(operation.op.kind);
      expect(parsed.opId).toBe(operation.opId);
      expect(parsed.dependsOn).toEqual(operation.dependsOn);
    }
    const parse = (id: string) => parsePatchOpInput(toPatchRequestOp(operations.find((o) => o.opId === id)!)) as unknown as Record<string, any>;
    expect(parse("a").node).toMatchObject({ id: "$n", title: "T", confidence: null, stopNote: null, x: 1, y: null, anchor: { quote: "q" }, claimAttribution: { origin: "external", speaker: "S" }, frontier: { nextAction: "go" } });
    expect(parse("b").edge).toMatchObject({ id: "$e", sourceId: "$n", targetId: "n1", type: "supports", generationType: "ai_extracted" });
    expect(parse("c")).toMatchObject({ set: { confidence: null, stopNote: null }, expect: { confidence: 0.5 } });
    expect(parse("e")).toMatchObject({ set: { type: "led_to" }, expect: { type: "supports" } });
    expect(parse("i").expect).toBeNull();
    expect(parse("j").expect).toMatchObject({ potential: "low" });
    expect(parse("k")).toMatchObject({ status: "parked", stopNote: "later", expect: { status: "open" } });
    // The #6 parser also rejects what EGF rejects.
    expect(() => parsePatchOpInput({ kind: "update_edge", edgeId: "e1", set: { type: "causes" } })).toThrow();
    expect(patchOperationSchema.safeParse({ opId: "x", dependsOn: [], op: { kind: "update_edge", edgeId: "e1", set: { type: "causes" } } }).success).toBe(false);
  });

  it("publishes its features and version", () => {
    expect(EGF_VERSION).toBe("1.0");
    expect(SUPPORTED_FEATURES).toContain("layout:live");
  });
});

describe("AC4 — version negotiation (spec §4.5)", () => {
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

    // A declared feature does not license every unknown field: only fields of that feature are dropped.
    const mixed = await validateArtifact(
      await reseal((d) => {
        d.formatVersion = "1.1";
        d.features = ["annotations"];
        d.annotations = [];
        d.surprise = 1;
        (d.operations as any[])[0].extra = true;
      }),
    );
    expect(mixed.valid).toBe(false);
    expect(mixed.diagnostics.map((d) => `${d.code}@${d.path}`).sort()).toEqual(["UNKNOWN_FIELD@/operations/0/extra", "UNKNOWN_FIELD@/surprise"]);
    expect(mixed.lossReport).toEqual([{ code: "unknown_optional_field", message: "dropped /annotations" }]);

    const undeclared = await validateArtifact(await reseal((d) => ((d.formatVersion = "1.3"), (d.annotations = []))));
    expect(undeclared.diagnostics.some((d) => d.code === "UNKNOWN_FIELD")).toBe(true);
  });

  it("explains that archives are not JSON documents", async () => {
    const result = await validateArtifact(await reseal((d) => (d.kind = "archive-manifest")));
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0]?.path).toBe("/kind");
  });
});

describe("AC4 — legacy GraphExport v1 (spec §4.7)", () => {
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
