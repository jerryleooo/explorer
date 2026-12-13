/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { fieldMatrix } from "../src/interchange/dsl/matrix";
import { SPECS } from "../src/interchange/dsl/ops";
import {
  anchorRecordSchema,
  boundaryRefSchema,
  edgeRecordSchema,
  frontierRecordSchema,
  nodeRecordSchema,
  patchOpSchema,
  patchOperationSchema,
  patchSchema,
  snapshotSchema,
  sourceRecordSchema,
} from "../src/interchange/schema";
import { buildEgdlFiles } from "./fixtures/egdlDocs";

/** Leaf JSON paths of a zod schema (`*` = array element). Records and unknowns are opaque leaves. */
function leaves(schema: z.ZodType, prefix = ""): string[] {
  const def = (schema as any)._zod.def;
  switch (def.type) {
    case "object": {
      const out: string[] = [];
      for (const [key, child] of Object.entries(def.shape)) out.push(...leaves(child as z.ZodType, prefix ? `${prefix}/${key}` : key));
      return out;
    }
    case "array":
      return leaves(def.element, `${prefix}/*`);
    case "optional":
    case "nullable":
    case "default":
    case "readonly":
      return leaves(def.innerType, prefix);
    case "union":
      return def.options.flatMap((o: z.ZodType) => leaves(o, prefix));
    default:
      return [prefix];
  }
}

const unique = (list: string[]) => [...new Set(list)];

/** Every JSON path the matrix rows of these records encode (a cover also covers everything beneath it). */
function covered(records: string[]): string[] {
  return fieldMatrix()
    .filter((r) => records.includes(r.record))
    .flatMap((r) => r.covers);
}
const isCovered = (leaf: string, covers: string[]) => covers.some((c) => leaf === c || leaf.startsWith(`${c}/`));

function uncovered(schema: z.ZodType, records: string[], extra: string[] = [], prefix = "", skip: string[] = []): string[] {
  const covers = [...covered(records), ...extra];
  return unique(leaves(schema, prefix))
    .filter((leaf) => !skip.includes(leaf))
    .filter((leaf) => !isCovered(leaf, covers));
}

describe("EGDL field coverage against the #16 schemas (§4.6)", () => {
  it("every Node field has a keyword", () => {
    expect(uncovered(nodeRecordSchema, ["node"])).toEqual([]);
  });
  it("every Edge field has a keyword", () => {
    expect(uncovered(edgeRecordSchema, ["edge"])).toEqual([]);
  });
  it("every Frontier field has a keyword (written inside its node)", () => {
    const covers = fieldMatrix()
      .filter((r) => r.record === "node")
      .flatMap((r) => r.covers)
      .filter((c) => c.startsWith("frontier/"))
      .map((c) => c.slice("frontier/".length));
    expect(unique(leaves(frontierRecordSchema)).filter((l) => l !== "nodeId" && !covers.includes(l))).toEqual([]);
  });
  it("every Anchor and Source field has a keyword", () => {
    expect(uncovered(anchorRecordSchema, ["anchor"])).toEqual([]);
    expect(uncovered(sourceRecordSchema, ["source"])).toEqual([]);
  });
  it("every Boundary field has a keyword", () => {
    expect(uncovered(boundaryRefSchema, ["boundary"])).toEqual([]);
  });
  it("every Snapshot and Patch envelope field has a header line", () => {
    const header = fieldMatrix().filter((r) => r.record === "header").flatMap((r) => r.covers);
    const snapshot = unique(leaves(snapshotSchema)).filter((l) => !/^(nodes|edges|boundary|frontiers|anchors|sources)\//.test(l));
    const patch = unique(leaves(patchSchema)).filter((l) => !/^(operations|sources)\//.test(l));
    for (const leaf of [...snapshot, ...patch]) expect(isCovered(leaf, header), leaf).toBe(true);
  });
  it("every field of every one of the eleven patch ops has a keyword", () => {
    const options = (patchOpSchema as any)._zod.def.options as z.ZodType[];
    expect(options.length).toBe(11);
    const byKind = new Map(Object.entries(SPECS).map(([verb, spec]) => [spec.kind, verb]));
    for (const option of options) {
      const kind = (option as any)._zod.def.shape.kind._zod.def.values[0] as string;
      const verb = byKind.get(kind);
      expect(verb, `a verb for ${kind}`).toBeDefined();
      const covers = fieldMatrix()
        .filter((r) => r.record === `op ${verb}` || r.record.startsWith(`op ${verb} `))
        .flatMap((r) => r.covers);
      const missing = unique(leaves(option, "op")).filter((l) => !isCovered(l, covers));
      expect(missing, kind).toEqual([]);
    }
    expect(unique(leaves(patchOperationSchema)).filter((l) => !l.startsWith("op/") && l !== "op" && l !== "opId" && !l.startsWith("dependsOn"))).toEqual([]);
  });
  it("the leaf walker sees the whole schema (the checks above are not vacuous)", () => {
    expect(leaves(nodeRecordSchema)).toEqual(expect.arrayContaining(["id", "sourceRefs/*", "attribution/provenance/sessionId", "attribution/provenance/anchor/quote", "layout/pinned", "claimAttribution/basis"]));
    expect(unique(leaves(snapshotSchema)).length).toBeGreaterThan(60);
    expect(fieldMatrix().length).toBeGreaterThan(100);
    // an unknown field would be reported
    expect(uncovered(nodeRecordSchema, ["edge"]).length).toBeGreaterThan(10);
  });
});

describe("generated docs and fixtures are current", () => {
  it("docs/egdl and tests/fixtures/egdl equal what the code generates", async () => {
    const files = await buildEgdlFiles();
    const root = join(import.meta.dirname, "..");
    for (const [path, content] of Object.entries(files)) {
      expect(readFileSync(join(root, path), "utf8"), `${path} is stale: run pnpm egdl:generate`).toBe(content);
    }
  });
});
