import { beforeAll, describe, expect, it } from "vitest";
import { toolsHarness, type Harness } from "./fixtures/toolsHarness";

let h: Harness;
let token: string;
beforeAll(async () => {
  h = await toolsHarness();
  ({ token } = await h.mintLocal(["graph_get_nodes", "graph_validate_patch"], { limits: { maxCalls: 500 } }));
}, 120_000);
const json = async (res: Response) => (await res.json()) as any;
const validate = async (operations: unknown[], extra: Record<string, unknown> = {}, tok = token) => {
  const res = await h.rest(tok, "graph_validate_patch", { operations, ...extra });
  return { status: res.status, body: await json(res) };
};
const codes = (b: any) => b.diagnostics.map((d: any) => d.code);
const addNode = (node: Record<string, unknown>) => ({ opId: "n", kind: "add_node", node: { id: "tmp-p", type: "question", title: "primary", claimAttribution: { origin: "ai" }, generationType: "ai_generated", ...node } });

describe("review of #56: primary provenance anchors (§5.5)", () => {
  it("an unknown source with an invented anchor on add_node is SOURCE_NOT_FOUND, never valid", async () => {
    const r = await validate([addNode({ sourceId: "src-nope", anchor: { lineStart: 1000, lineEnd: 1000, quote: "invented" } })]);
    expect(r.body.status).toBe("invalid");
    expect(codes(r.body)).toContain("SOURCE_NOT_FOUND");
  });

  it("an anchor without any source cannot be accepted either", async () => {
    const r = await validate([addNode({ anchor: { lineStart: 1, lineEnd: 1, quote: "x" } })]);
    expect(r.body.status).toBe("invalid");
    expect(codes(r.body)).toContain("SOURCE_NOT_FOUND");
  });

  it("an authorized source is exact-checked for add_node anchors too", async () => {
    const nodes = await json(await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 3 }));
    const ev = nodes.data.nodes[0].evidence[0];
    const sourceId = ev.ref.sourceId;
    const refs = [{ nodeId: "exact-bytes-node", anchorId: ev.ref.anchorId, sourceId }];
    const good = { lineStart: ev.lineStart, lineEnd: ev.lineEnd, quote: ev.quote };
    expect((await validate([addNode({ sourceId, anchor: good })], { sourceRefs: refs })).body.status).toBe("valid");
    const bad = await validate([addNode({ sourceId, anchor: { ...good, quote: "tampered" } })], { sourceRefs: refs });
    expect(codes(bad.body)).toEqual(["ANCHOR_QUOTE_MISMATCH"]);
  });

  it("update_node.set.sourceRefs: unknown sources are rejected, retained ones are fine", async () => {
    const bad = await validate([{ opId: "u", kind: "update_node", nodeId: "hub", set: { sourceRefs: ["src-nope"] } }]);
    expect(bad.body.status).toBe("invalid");
    expect(codes(bad.body)).toContain("SOURCE_NOT_FOUND");
    const node = await json(await h.rest(token, "graph_get_nodes", { ids: ["t00-root"] }));
    expect(node.data.nodes.length).toBe(1);
  });
});

describe("review of #56: ID collisions and digest", () => {
  it("add_node with an accepted node's ID matches #6 admission (not valid)", async () => {
    const r = await validate([addNode({ id: "hub" })]);
    expect(r.body.status).not.toBe("valid");
  });

  it("a node created after the pin with the candidate's explicit ID is drift, not a silent valid", async () => {
    const g = await h.mintLocal(["graph_validate_patch"]);
    const { node } = await h.repo.createNode({ type: "question", title: "late", claimAttribution: { origin: "personal", speaker: null, evidence: null } } as never);
    const r = await validate([addNode({ id: node.id })], {}, g.token);
    expect(r.body.status).toBe("stale");
    expect(r.body.head.drift).toEqual([{ type: "node", id: node.id }]);
  });

  it("two different malformed operations do not share a digest; explicit defaults equal omitted ones", async () => {
    const a = await validate([{ kind: "add_node", node: { type: "nonsense", title: "a" } }]);
    const b = await validate([{ kind: "add_node", node: { type: "bogus", title: "b" } }]);
    expect(a.body.candidateDigest).not.toBe(b.body.candidateDigest);
    const bare = await validate([addNode({})]);
    const explicit = await validate([addNode({ body: "", status: "open", stopNote: null })]);
    expect(explicit.body.candidateDigest).toBe(bare.body.candidateDigest);
  });
});

describe("review of #56: D1 BLOB shape and unreadable sources", () => {
  // The D1 binding returns a BLOB column as an array of numbers; node:sqlite returns a Uint8Array.
  const d1Shaped = (db: Harness["db"]) =>
    new Proxy(db, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          const out = await (v as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          return JSON.parse(JSON.stringify(out, (_k, x) => (x instanceof Uint8Array ? Array.from(x) : x)));
        };
      },
    });

  it("the same proven anchor is valid with the D1 array shape, and wrong quotes are still mismatches", async () => {
    const { runValidatePatch } = await import("../src/agentTools/validatePatchTool");
    const nodes = await json(await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 3 }));
    const ev = nodes.data.nodes[0].evidence[0];
    const sourceId = ev.ref.sourceId;
    const { grant } = await h.mintLocal(["graph_validate_patch"]);
    const run = (quote: string) =>
      runValidatePatch(
        d1Shaped(h.db) as never,
        grant,
        {
          operations: [{ opId: "att", kind: "attach_source", nodeId: "hub", sourceId, anchor: { lineStart: ev.lineStart, lineEnd: ev.lineEnd, quote }, claimAttribution: { origin: "ai" } }],
          sourceRefs: [{ nodeId: "exact-bytes-node", anchorId: ev.ref.anchorId, sourceId }],
        },
        { toolCallId: null, deadlineMs: 5000, now: () => new Date("2026-12-10T00:00:00Z") },
      );
    expect((await run(ev.quote)).status).toBe("valid");
    expect((await run("tampered")).diagnostics.map((d) => d.code)).toEqual(["ANCHOR_QUOTE_MISMATCH"]);
  });

  it("a source whose line index or bytes cannot be read is unavailable, not a verdict", async () => {
    const nodes = await json(await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 3 }));
    const ev = nodes.data.nodes[0].evidence[0];
    const sourceId = ev.ref.sourceId;
    const g = await h.mintLocal(["graph_validate_patch"]);
    const ops = [{ opId: "att", kind: "attach_source", nodeId: "hub", sourceId, anchor: { lineStart: ev.lineStart, lineEnd: ev.lineEnd, quote: ev.quote }, claimAttribution: { origin: "ai" } }];
    const refs = [{ nodeId: "exact-bytes-node", anchorId: ev.ref.anchorId, sourceId }];
    const saved = h.db.db.prepare("SELECT * FROM graph_source_lines WHERE source_id = ?").all(sourceId) as any[];
    h.db.db.prepare("DELETE FROM graph_source_lines WHERE source_id = ?").run(sourceId);
    try {
      const r = await validate(ops, { sourceRefs: refs }, g.token);
      expect(r.body.status).toBe("unavailable");
      expect(r.body.diagnostics[0]).toMatchObject({ code: "SOURCE_UNAVAILABLE", repairable: false });
    } finally {
      for (const row of saved) h.db.db.prepare("INSERT INTO graph_source_lines (workspace_id, source_id, block, byte_offset) VALUES (?, ?, ?, ?)").run(row.workspace_id, row.source_id, row.block, row.byte_offset);
    }
    expect((await validate(ops, { sourceRefs: refs }, g.token)).body.status).toBe("valid");
  });
});
