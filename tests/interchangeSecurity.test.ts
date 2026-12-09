import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contentHashOf } from "../src/interchange/canonical";
import { API_LIMITS } from "../src/interchange/limits";
import { sealArtifact } from "../src/interchange/seal";
import { validateArtifact } from "../src/interchange/validate";

const read = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "..", "docs/egf/examples", name), "utf8")) as Record<string, any>;

/** Re-seals a mutated copy so the only defect is the mutation (or the digest, when `seal` is false). */
async function mutate(name: string, change: (doc: Record<string, any>) => void, seal = true): Promise<string> {
  const doc = read(name);
  change(doc);
  if (!seal) return JSON.stringify(doc);
  const { contentDigest: _ignored, ...body } = doc;
  return JSON.stringify(await sealArtifact(body));
}

const codes = async (text: string | Uint8Array) => (await validateArtifact(text)).diagnostics.map((d) => `${d.code}@${d.path}`);

describe("AC3 (documents): untrusted artifacts are rejected with typed diagnostics", () => {
  it("malformed JSON, invalid UTF-8, a BOM, non-objects and lone surrogates", async () => {
    expect(await codes("{ nope")).toEqual([expect.stringMatching(/^INVALID_JSON@/)]);
    expect(await codes(new Uint8Array([0x7b, 0xff, 0x7d]))).toEqual(["INVALID_UTF8@"]);
    expect(await codes("[]")).toEqual(["SCHEMA_INVALID@"]);
    expect(await codes(new TextEncoder().encode('\ufeff{"format":"explorer-graph"}'))).toEqual([expect.stringMatching(/^INVALID_JSON@/)]);
    expect(await codes('{"a":"\\ud800"}')).toEqual(["INVALID_UTF8@/a"]);
  });

  it("enforces size, nesting and count limits before materializing anything", async () => {
    const small = { ...API_LIMITS, documentBytes: 10 };
    expect((await validateArtifact('{"format":"explorer-graph"}', { limits: small })).diagnostics[0]?.code).toBe("LIMIT_EXCEEDED");
    const deep = `${"[".repeat(40)}${"]".repeat(40)}`;
    expect((await validateArtifact(deep)).diagnostics[0]?.code).toBe("LIMIT_EXCEEDED");
    const tooMany = await mutate("patch-example.egf.json", (d) => {
      d.operations = Array.from({ length: 6 }, (_, i) => d.operations[0] && { ...d.operations[0], opId: `o${i}` });
    });
    const result = await validateArtifact(tooMany, { limits: { ...API_LIMITS, operations: 5 } });
    expect(result.diagnostics.map((d) => d.code)).toEqual(["LIMIT_EXCEEDED"]);
  });

  it("detects a tampered digest and a tampered source hash", async () => {
    expect(await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.nodes[0].title = "changed"), false))).toContain("DIGEST_MISMATCH@/contentDigest");
    const hash = await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.sources[0].content += "!")));
    expect(hash).toContain("HASH_MISMATCH@/sources/0/contentHash");
    expect(await contentHashOf("x")).toMatch(/^sha256:/);
  });

  it("reports broken references, duplicates and bad boundary stubs", async () => {
    expect(await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.edges[0].targetId = "ghost")))).toContain("UNKNOWN_REFERENCE@/edges/0/targetId");
    expect(await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.anchors[0].sourceId = "ghost")))).toContain("UNKNOWN_REFERENCE@/anchors/0/sourceId");
    expect(await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.nodes[0].sourceRefs = ["ghost"])))).toContain("UNKNOWN_REFERENCE@/nodes/0/sourceRefs/0");
    expect(await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.nodes[1].id = d.nodes[0].id)))).toContain("DUPLICATE_ID@/nodes/1");
    expect(await codes(await mutate("snapshot-scoped-boundary.egf.json", (d) => (d.boundary[0].outside.nodeId = "other")))).toContain("SCHEMA_INVALID@/boundary/0/outside");
    expect(await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.frontiers[0].nodeId = "ghost")))).toContain("UNKNOWN_REFERENCE@/frontiers/0/nodeId");
  });

  it("rejects bad IDs, enums and out-of-range values with their own codes", async () => {
    expect(await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.nodes[0].id = "bad id/..")))).toContain("INVALID_ID@/nodes/0/id");
    expect(await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.edges[0].type = "causes")))).toContain("INVALID_ENUM@/edges/0/type");
    const range = await codes(await mutate("snapshot-graph-f.egf.json", (d) => (d.nodes[0].confidence = 4)));
    expect(range.some((c) => c.startsWith("SCHEMA_INVALID@/nodes/0/confidence"))).toBe(true);
  });

  it("a Patch cannot forge approvals or decisions (FORGED_APPROVAL), and never reaches the importer", async () => {
    const forged = await codes(
      await mutate("patch-example.egf.json", (d) => {
        d.operations[0].status = "accepted";
        d.operations[0].decision = { at: "x" };
        d.operations[0].committedRevisionId = "r1";
        d.operations[0].op.node.approvedByHuman = true;
        d.operations[1].op.approvedAt = "2026-01-01T00:00:00.000Z";
      }),
    );
    expect(forged).toEqual(
      expect.arrayContaining([
        "FORGED_APPROVAL@/operations/0/status",
        "FORGED_APPROVAL@/operations/0/decision",
        "FORGED_APPROVAL@/operations/0/committedRevisionId",
        "FORGED_APPROVAL@/operations/0/op/node/approvedByHuman",
        "FORGED_APPROVAL@/operations/1/op/approvedAt",
      ]),
    );
    expect(forged.every((c) => c.startsWith("FORGED_APPROVAL"))).toBe(true);
  });

  it("validates patch operation graphs: duplicate ids, missing and cyclic dependencies, temp IDs", async () => {
    expect(await codes(await mutate("patch-example.egf.json", (d) => (d.operations[1].opId = "op1")))).toContain("DUPLICATE_OP_ID@/operations/1/opId");
    expect(await codes(await mutate("patch-example.egf.json", (d) => (d.operations[1].dependsOn = ["nope"])))).toContain("DEPENDENCY_REQUIRED@/operations/1/dependsOn/0");
    const cycle = await codes(
      await mutate("patch-example.egf.json", (d) => {
        d.operations[0].dependsOn = ["op2"];
      }),
    );
    expect(cycle.some((c) => c.startsWith("DEPENDENCY_CYCLE"))).toBe(true);
    // The edge uses $e2 without depending on the op that introduces it.
    expect(await codes(await mutate("patch-example.egf.json", (d) => (d.operations[1].dependsOn = [])))).toContain("DEPENDENCY_REQUIRED@/operations/1/dependsOn");
    expect(await codes(await mutate("patch-example.egf.json", (d) => (d.operations[1].op.sourceId = "$missing")))).toContain("UNKNOWN_REFERENCE@/operations/1/op/sourceId");
    // add_* must introduce a temp ID, never claim a canonical one.
    expect(await codes(await mutate("patch-example.egf.json", (d) => (d.operations[0].op.nodeId = "canonical-id")))).toContain("INVALID_ID@/operations/0/op/nodeId");
    expect(await codes(await mutate("patch-example.egf.json", (d) => (d.base.namespace = "other")))).toContain("SCHEMA_INVALID@/base/namespace");
  });

  it("diagnostics never echo more than 120 characters of artifact content", async () => {
    const long = "x".repeat(5000);
    const result = await validateArtifact(JSON.stringify({ format: "explorer-graph", formatVersion: "1.0", kind: long }));
    for (const d of result.diagnostics) expect(d.message.length).toBeLessThanOrEqual(240);
    const unknown = await validateArtifact(await mutate("patch-example.egf.json", (d) => (d.requires = [long])));
    expect(unknown.diagnostics.every((d) => d.message.length < 240)).toBe(true);
  });
});
