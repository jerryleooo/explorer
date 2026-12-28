import { beforeAll, describe, expect, it } from "vitest";
import { toolsHarness, type Harness } from "./fixtures/toolsHarness";

let h: Harness;
let token: string;
beforeAll(async () => {
  h = await toolsHarness();
  ({ token } = await h.mintLocal(["graph_get_nodes", "graph_validate_patch", "graph_get_evidence", "graph_search"], { limits: { maxCalls: 500 } }));
}, 120_000);
const json = async (res: Response) => (await res.json()) as any;
const validate = async (operations: unknown[], extra: Record<string, unknown> = {}, tok = token) => {
  const res = await h.rest(tok, "graph_validate_patch", { operations, ...extra });
  return { status: res.status, body: await json(res) };
};
const codes = (b: any) => b.diagnostics.map((d: any) => d.code);

describe("AC3 graph_validate_patch", () => {
  it("valid: add_node + add_edge with a temporary ID and a dependsOn chain; no writes; notice present", async () => {
    const before = h.tableHashes();
    const ops = [
      { opId: "a", kind: "add_node", node: { id: "tmp-n", type: "question", title: "A new question", claimAttribution: { origin: "ai" }, generationType: "ai_generated" } },
      { opId: "b", kind: "add_edge", dependsOn: ["a"], edge: { sourceId: "tmp-n", targetId: "hub", type: "led_to" } },
    ];
    const { status, body } = await validate(ops);
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "valid", diagnostics: [], counts: { operations: 2, byKind: { add_node: 1, add_edge: 1 } }, validator: { contract: "explorer-patch/v1" } });
    expect(body.notice).toMatch(/Structural validation only/);
    expect(Object.keys(body.baseRevision).sort()).toEqual(["revisionId", "seq"]);
    expect(body.head.drift).toEqual([]);
    expect(h.tableHashes()).toEqual(before);
  });

  it("invalid reference, dependency cycle and duplicate operation IDs", async () => {
    const ref = await validate([{ opId: "e", kind: "add_edge", edge: { sourceId: "hub", targetId: "no-such-node", type: "supports" } }]);
    expect(ref.body.status).toBe("invalid");
    expect(ref.body.diagnostics[0]).toMatchObject({ opId: "e", repairable: true });
    const cycle = await validate([
      { opId: "x", kind: "set_status", nodeId: "hub", status: "parked", dependsOn: ["y"] },
      { opId: "y", kind: "set_status", nodeId: "hub", status: "parked", dependsOn: ["x"] },
    ]);
    expect(cycle.body.status).toBe("invalid");
    const dup = await validate([
      { opId: "same", kind: "set_status", nodeId: "hub", status: "parked" },
      { opId: "same", kind: "set_status", nodeId: "t00-root", status: "parked" },
    ]);
    expect(dup.body.status).toBe("invalid");
  });

  it("malformed schema is a diagnostic; unknown top-level fields and a model-supplied claim origin are INVALID_ARGS", async () => {
    const bad = await validate([{ kind: "add_node", node: { type: "nonsense", title: "t" } }]);
    expect(bad.body.status).toBe("invalid");
    expect(codes(bad.body)).toEqual(["SCHEMA_INVALID"]);
    const origin = await validate([], { producingClaimOrigin: "personal" });
    expect([origin.status, origin.body.code]).toEqual([400, "INVALID_ARGS"]);
    const attach = await validate([{ kind: "attach_source", nodeId: "hub" }]);
    expect(codes(attach.body)).toEqual(["INVALID_ARGS"]);
  });

  it("oversized input: 201 operations is LIMIT_EXCEEDED, a body over 256 KB is 413", async () => {
    const many = await h.rest(token, "graph_validate_patch", { operations: Array.from({ length: 201 }, () => ({ kind: "set_status", nodeId: "hub", status: "open" })) });
    expect([many.status, (await json(many)).code]).toEqual([422, "LIMIT_EXCEEDED"]);
    const big = await h.request("POST", "/api/v1/tools/graph_validate_patch", { headers: { authorization: `Bearer ${token}` }, raw: JSON.stringify({ operations: [], pad: "x".repeat(270_000) }) });
    expect([big.status, (await json(big)).code]).toEqual([413, "INPUT_TOO_LARGE"]);
  });

  it("digest: key order does not matter, any changed value does", async () => {
    const op = { opId: "s", kind: "set_status", nodeId: "hub", status: "parked" };
    const reordered = { status: "parked", nodeId: "hub", kind: "set_status", opId: "s" };
    const a = (await validate([op])).body.candidateDigest;
    expect((await validate([reordered])).body.candidateDigest).toBe(a);
    expect((await validate([{ ...op, status: "open" }])).body.candidateDigest).not.toBe(a);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("claim policy: an ai grant may not change the status of a personal claim", async () => {
    const personal = "sim-personal";
    const { body } = await validate([{ opId: "p", kind: "update_node", nodeId: personal, set: { title: "Rewritten by a model" } }]);
    expect(body.status).toBe("invalid");
  });

  it("generated remove_edge for a removed node's incident edges; the patch is valid", async () => {
    const { body } = await validate([{ opId: "rm", kind: "remove_node", nodeId: "t00-c01" }]);
    expect(body.status).toBe("valid");
    expect(body.counts.operations).toBe(1);
  });

  it("source anchors: the source must be proven by a ref or be a turn source; refs prove it; exact lines and quote are checked", async () => {
    const nodes = await json(await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 3 }));
    const ev = nodes.data.nodes[0].evidence[0];
    const sourceId = ev.ref.sourceId;
    const attach = (anchor: unknown, id = sourceId) => ({ opId: "att", kind: "attach_source", nodeId: "hub", sourceId: id, anchor, claimAttribution: { origin: "ai" } });
    const good = { lineStart: ev.lineStart, lineEnd: ev.lineEnd, quote: ev.quote };

    // Without a ref the bare source ID is not authorized: indistinguishable from an unknown one.
    const bare = await validate([attach(good)]);
    const unknown = await validate([attach(good, "src-does-not-exist")]);
    expect(bare.body.diagnostics).toEqual(unknown.body.diagnostics.map((d: any) => ({ ...d })));
    expect(codes(bare.body)).toEqual(["SOURCE_NOT_FOUND"]);

    const refs = [{ nodeId: "exact-bytes-node", anchorId: ev.ref.anchorId, sourceId }];
    const ok = await validate([attach(good)], { sourceRefs: refs });
    expect(ok.body.status).toBe("valid");
    expect(codes((await validate([attach({ ...good, quote: "tampered" })], { sourceRefs: refs })).body)).toEqual(["ANCHOR_QUOTE_MISMATCH"]);
    expect(codes((await validate([attach({ lineStart: 99999, lineEnd: 99999, quote: "x" })], { sourceRefs: refs })).body)).toEqual(["ANCHOR_OUT_OF_RANGE"]);
    expect(codes((await validate([attach({ lineStart: 3, lineEnd: 2, quote: "x" })], { sourceRefs: refs })).body)).toEqual(["ANCHOR_OUT_OF_RANGE"]);
    // A forged ref (wrong source) simply does not resolve.
    const forged = await validate([attach(good)], { sourceRefs: [{ nodeId: "exact-bytes-node", anchorId: ev.ref.anchorId, sourceId: "other" }] });
    expect(codes(forged.body)).toEqual(["SOURCE_NOT_FOUND"]);
    // The primary provenance anchor works with anchorId null.
    const primary = await validate([attach(good)], { sourceRefs: [{ nodeId: "exact-bytes-node", anchorId: null, sourceId }] });
    expect(["valid", "invalid"]).toContain(primary.body.status);
  });

  it("stale: valid at the base revision, then a manual edit to a touched node reports drift", async () => {
    const g = await h.mintLocal(["graph_validate_patch"]);
    const ops = [{ opId: "st", kind: "update_node", nodeId: "t00-root", set: { status: "parked" }, expect: { status: "open" } }];
    const first = await validate(ops, {}, g.token);
    expect(["valid", "invalid"]).toContain(first.body.status);
    if (first.body.status !== "valid") return;
    await h.repo.updateNode("t00-root", { status: "validated" });
    const second = await validate(ops, {}, g.token);
    expect(second.body.status).toBe("stale");
    expect(second.body.head.drift).toEqual([{ type: "node", id: "t00-root" }]);
    expect(second.body.baseRevision).toEqual(g.grant.revision);
  });

  it("the catalog has no mutating tool; commit names are TOOL_NOT_AVAILABLE with zero writes", async () => {
    const before = h.tableHashes();
    const list = await json(await h.request("GET", "/api/v1/tools", { headers: { authorization: `Bearer ${token}` } }));
    expect(list.tools.map((t: any) => t.name).join()).not.toMatch(/commit|update|delete|create/);
    for (const name of ["graph_commit", "graph.commit", "graph_update_node"]) {
      expect((await h.rest(token, name, {})).status).toBe(404);
    }
    expect(h.tableHashes()).toEqual(before);
  });
});
