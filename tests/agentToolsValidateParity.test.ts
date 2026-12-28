import { beforeAll, describe, expect, it } from "vitest";
import { applyPatch, validatePatch } from "../src/domain/patch";
import { materializePatchInputs } from "../src/domain/patchAdmission";
import { UnprocessableError, type NewPatchOpInput } from "../src/domain/repository";
import type { Graph } from "../src/domain/types";
import { sanitizeClaimAttribution } from "../src/import/extraction";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { rng } from "./fixtures/retrievalFixture";
import { openFixtureCopy } from "./fixtures/retrievalDb";
import { toolsHarness, type Harness } from "./fixtures/toolsHarness";

let h: Harness;
let token: string;
let admission: SqlGraphRepository;
let graph: Graph;
let sourceIds: Set<string>;

beforeAll(async () => {
  h = await toolsHarness();
  ({ token } = await h.mintLocal(["graph_validate_patch"], { limits: { maxCalls: 500 } }));
  const copy = await openFixtureCopy();
  admission = new SqlGraphRepository(copy.db, { workspaceId: "default", maintainSearchIndex: false });
  graph = await h.repo.getGraph();
  sourceIds = new Set((h.db.db.prepare("SELECT id FROM sources WHERE workspace_id = 'default'").all() as Array<{ id: string }>).map((r) => r.id));
}, 120_000);

const tool = async (operations: NewPatchOpInput[]) => {
  const res = await h.rest(token, "graph_validate_patch", { operations: JSON.parse(JSON.stringify(operations)) });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
};
const signature = (items: Array<{ opId: string | null; code: string }>) => items.map((e) => `${e.opId}:${e.code}`).sort();

/** #6 admission's verdict on a throw-away copy of the same database (claim origin "ai", no speaker). */
async function admissionVerdict(operations: NewPatchOpInput[]) {
  try {
    await admission.createPatchProposal({ domain: "fixture", operations, producingClaimOrigin: "ai" });
    return { valid: true as const, errors: [] as Array<{ opId: string | null; code: string }> };
  } catch (err) {
    if (err instanceof UnprocessableError) return { valid: false as const, errors: ((err.details as { errors?: Array<{ opId: string; code: string }> } | undefined)?.errors ?? [{ opId: null, code: err.code ?? "INVALID_PATCH" }]) };
    throw err;
  }
}

/** The validator run on #6's full accepted graph, the way admission runs it. */
function fullGraphVerdict(operations: NewPatchOpInput[]) {
  let n = 0;
  try {
    const m = materializePatchInputs(operations, {
      acceptedNodes: new Map(graph.nodes.map((x) => [x.id, x])),
      acceptedEdges: graph.edges,
      newId: () => `tmp_${++n}`,
      ts: "2026-12-10T00:00:00.000Z",
      proposalId: "p",
      sourceId: "src_candidate",
      domain: "",
      extractorProvenance: {},
      sessionId: null,
      sanitizeClaimAttribution,
    });
    const v = validatePatch(m.operations, graph, m.draftNodes, m.draftEdges, { validSourceIds: new Set([...sourceIds, "src_candidate"]), producingClaimOrigin: "ai", producingSpeaker: null });
    const errors = v.valid ? applyPatch(graph, m.operations, m.draftNodes, m.draftEdges, { ts: "t", revisionId: "", revisionSeq: 1, newId: () => "", anchors: [] }).violations : v.errors;
    return { valid: errors.length === 0, errors: errors.map((e) => ({ opId: e.opId, code: e.code })) };
  } catch (err) {
    if (err instanceof UnprocessableError) return { valid: false, errors: [{ opId: null, code: err.code ?? "INVALID_PATCH" }] };
    throw err;
  }
}

const aiNode = (id: string) => ({ id, type: "question" as const, title: `Candidate ${id}`, claimAttribution: { origin: "ai" as const }, generationType: "ai_generated" as const });

describe("AC3 parity: the tool's verdict equals #6 admission's", () => {
  const cases: Array<[string, () => NewPatchOpInput[]]> = [
    ["temporary ID then add_edge and a dependsOn chain", () => [
      { opId: "a", kind: "add_node", node: aiNode("tmp-a") },
      { opId: "b", kind: "add_node", dependsOn: ["a"], node: aiNode("tmp-b") },
      { opId: "c", kind: "add_edge", dependsOn: ["a", "b"], edge: { sourceId: "tmp-a", targetId: "tmp-b", type: "led_to" } },
    ]],
    ["edge to a node that does not exist", () => [{ opId: "e", kind: "add_edge", edge: { sourceId: "hub", targetId: "ghost", type: "supports" } }]],
    ["duplicate operation IDs", () => [
      { opId: "d", kind: "set_status", nodeId: "hub", status: "parked" },
      { opId: "d", kind: "set_status", nodeId: "t00-root", status: "parked" },
    ]],
    ["an ai grant updating a personal claim", () => [{ opId: "p", kind: "update_node", nodeId: "sim-personal", set: { title: "overwritten" } }]],
    ["an ai grant re-statusing a personal claim", () => [{ opId: "p", kind: "set_status", nodeId: "sim-personal", status: "rejected" }]],
    ["removing a node with incident edges", () => [{ opId: "r", kind: "remove_node", nodeId: "t00-c01" }]],
    ["removing a hub", () => [{ opId: "r", kind: "remove_node", nodeId: "hub" }]],
    ["merging two nodes", () => [{ opId: "m", kind: "merge_nodes", fromId: "merge-from", intoId: "merge-into" }]],
    ["dependsOn an unknown op", () => [{ opId: "x", kind: "set_status", nodeId: "hub", status: "parked", dependsOn: ["nope"] }]],
    ["update with a wrong expect precondition", () => [{ opId: "u", kind: "update_node", nodeId: "t00-root", set: { title: "n" }, expect: { title: "not the title" } }]],
    ["attach_source to an existing source without a quote check at admission", () => [{ opId: "s", kind: "attach_source", nodeId: "hub", sourceId: [...sourceIds][0]!, claimAttribution: { origin: "ai" } }]],
  ];
  for (const [name, build] of cases) {
    it(name, async () => {
      const ops = build();
      const t = await tool(ops);
      const a = await admissionVerdict(ops);
      // A hub beyond the 500-incident-edge window is `unavailable` (never `valid`); admission rejects the same patch.
      if (name === "removing a hub") {
        expect(t.status).toBe("unavailable");
        expect(t.diagnostics[0]).toMatchObject({ code: "LIMIT_EXCEEDED", repairable: false });
        expect(a.valid).toBe(false);
        return;
      }
      // attach_source on a source no ref proves is `SOURCE_NOT_FOUND` by design (the tool is stricter, §5.5).
      if (name.startsWith("attach_source")) return void expect(t.diagnostics.map((d: any) => d.code)).toEqual(["SOURCE_NOT_FOUND"]);
      expect(t.status === "valid").toBe(a.valid);
      expect(signature(t.diagnostics)).toEqual(signature(a.errors));
    });
  }
});

describe("closure equivalence: validatePatch on the closure equals validatePatch on the full graph", () => {
  it("agrees on random valid and invalid patches over the fixture", async () => {
    const rand = rng(21);
    const nodes = graph.nodes.map((n) => n.id);
    const edges = graph.edges.map((e) => e.id);
    const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
    const types = ["supports", "contradicts", "led_to", "requires"] as const;
    let valid = 0;
    let invalid = 0;
    for (let i = 0; i < 60; i++) {
      const ops: NewPatchOpInput[] = [];
      for (let k = 0, n = 1 + Math.floor(rand() * 3); k < n; k++) {
        const opId = `o${i}_${k}`;
        const r = rand();
        const ghost = rand() < 0.15;
        const node = () => (ghost ? "ghost-node" : pick(nodes));
        if (r < 0.3) ops.push({ opId, kind: "set_status", nodeId: node(), status: pick(["open", "parked", "blocked"] as const) });
        else if (r < 0.5) ops.push({ opId, kind: "add_edge", edge: { sourceId: node(), targetId: pick(nodes), type: pick([...types]) } });
        else if (r < 0.65) ops.push({ opId, kind: "remove_edge", edgeId: ghost ? "ghost-edge" : pick(edges) });
        else if (r < 0.75) ops.push({ opId, kind: "remove_node", nodeId: node() });
        else if (r < 0.85) ops.push({ opId, kind: "merge_nodes", fromId: node(), intoId: pick(nodes) });
        else if (r < 0.95) ops.push({ opId, kind: "update_node", nodeId: node(), set: { title: `t${i}` } });
        else ops.push({ opId, kind: "add_node", node: aiNode(`tmp-${i}-${k}`) });
      }
      const t = await tool(ops);
      if (t.status === "unavailable") continue; // a closure limit (hub fan-out): never reported as valid
      const full = fullGraphVerdict(ops);
      expect(t.status === "valid", JSON.stringify(ops)).toBe(full.valid);
      expect(signature(t.diagnostics), JSON.stringify(ops)).toEqual(signature(full.errors));
      if (full.valid) valid++;
      else invalid++;
    }
    expect(valid).toBeGreaterThan(3);
    expect(invalid).toBeGreaterThan(3);
  }, 120_000);
});
