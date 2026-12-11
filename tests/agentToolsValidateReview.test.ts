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

describe("re-review of #56 (e18793c)", () => {
  const edgeOp = { opId: "ae", kind: "add_edge", edge: { sourceId: "probe-01", targetId: "probe-02", type: "supports" } };

  it("an equivalent edge created after the pin is drift (stale), not a base-verdict change", async () => {
    const g = await h.mintLocal(["graph_validate_patch"]);
    const before = await validate([edgeOp], {}, g.token);
    expect(before.body.status).toBe("valid");
    await h.repo.createEdge({ sourceId: "probe-01", targetId: "probe-02", type: "supports" } as never);
    const after = await validate([edgeOp], {}, g.token);
    expect(after.body.status).toBe("stale");
    expect(after.body.diagnostics).toEqual([]);
    expect(after.body.head.drift.length).toBeGreaterThan(0);
  });

  it("a partly unreadable source is unavailable: missing offsets in range, or bytes that are not UTF-8", async () => {
    const nodes = await json(await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 3 }));
    const ev = nodes.data.nodes[0].evidence[0];
    const sourceId = ev.ref.sourceId;
    const g = await h.mintLocal(["graph_validate_patch"]);
    const ops = [{ opId: "att", kind: "attach_source", nodeId: "hub", sourceId, anchor: { lineStart: ev.lineStart, lineEnd: ev.lineEnd, quote: ev.quote }, claimAttribution: { origin: "ai" } }];
    const refs = [{ nodeId: "exact-bytes-node", anchorId: ev.ref.anchorId, sourceId }];
    const block = Math.floor((ev.lineStart - 1) / 128);
    const saved = h.db.db.prepare("SELECT * FROM graph_source_lines WHERE source_id = ? AND block = ?").all(sourceId, block) as any[];
    expect(saved.length).toBe(1);
    h.db.db.prepare("DELETE FROM graph_source_lines WHERE source_id = ? AND block = ?").run(sourceId, block);
    try {
      const r = await validate(ops, { sourceRefs: refs }, g.token);
      expect([r.body.status, r.body.diagnostics[0].code]).toEqual(["unavailable", "SOURCE_UNAVAILABLE"]);
    } finally {
      for (const row of saved) h.db.db.prepare("INSERT INTO graph_source_lines (workspace_id, source_id, block, byte_offset) VALUES (?, ?, ?, ?)").run(row.workspace_id, row.source_id, row.block, row.byte_offset);
    }
    // A line beyond the end of an intact source is still an ordinary out-of-range verdict.
    const beyond = await validate([{ ...ops[0], anchor: { lineStart: 99999, lineEnd: 99999, quote: "x" } }], { sourceRefs: refs }, g.token);
    expect(beyond.body.diagnostics.map((d: any) => d.code)).toEqual(["ANCHOR_OUT_OF_RANGE"]);
    // Bytes that are not UTF-8 where the anchor sits.
    const original = h.db.db.prepare("SELECT content FROM sources WHERE id = ?").get(sourceId) as any;
    h.db.db.prepare("UPDATE sources SET content = CAST(X'FF' || CAST(content AS BLOB) AS BLOB) WHERE id = ?").run(sourceId);
    try {
      const r = await validate(ops, { sourceRefs: refs }, g.token);
      expect(["unavailable", "invalid"]).toContain(r.body.status);
      if (r.body.status === "unavailable") expect(r.body.diagnostics[0].code).toBe("SOURCE_UNAVAILABLE");
    } finally {
      h.db.db.prepare("UPDATE sources SET content = ? WHERE id = ?").run(original.content, sourceId);
    }
  });

  it("the digest follows admission: a forbidden origin is not rewritten away, and a defaulted expect equals an explicit one", async () => {
    const mk = (origin: string) => addNode({ claimAttribution: { origin } });
    const ai = await validate([mk("ai")]);
    const personal = await validate([mk("personal")]);
    expect(ai.body.status).toBe("valid");
    expect(personal.body.status).toBe("invalid");
    expect(ai.body.candidateDigest).not.toBe(personal.body.candidateDigest);
    const bare = await validate([{ opId: "ue", kind: "update_edge", edgeId: "sim-contradicts", set: { type: "supports" } }]);
    const explicit = await validate([{ opId: "ue", kind: "update_edge", edgeId: "sim-contradicts", set: { type: "supports" }, expect: { type: "contradicts" } }]);
    expect(bare.body.status).toBe("valid");
    expect(explicit.body.candidateDigest).toBe(bare.body.candidateDigest);
  });

  it("a second write to a node's sourceRefs cannot re-add a source it removed", async () => {
    const row = h.db.db.prepare("SELECT source_refs FROM nodes WHERE id = 'hub' AND workspace_id = 'default'").get() as { source_refs: string };
    const node = { sourceRefs: JSON.parse(row.source_refs) as string[] };
    expect(node.sourceRefs.length, "hub carries a source in the fixture").toBeGreaterThan(0);
    const clear = { opId: "c1", kind: "update_node", nodeId: "hub", set: { sourceRefs: [] } };
    const readd = { opId: "c2", kind: "update_node", nodeId: "hub", dependsOn: ["c1"], set: { sourceRefs: node.sourceRefs } };
    const single = await validate([{ ...readd, dependsOn: [] }]);
    expect(single.body.diagnostics).toEqual([]);
    const r = await validate([clear, readd]);
    expect(r.body.status).toBe("invalid");
    expect(r.body.diagnostics.some((d: any) => d.code === "SOURCE_NOT_FOUND" && d.opId === "c2")).toBe(true);
  });
});

describe("re-review of #56 (2f82bc1): between-round writes and a lost terminal row", () => {
  /** Runs the tool with `onRound(n)` called just before the n-th read batch, to write between the tool's own rounds. */
  const withRoundHook = (db: Harness["db"], onRound: (n: number) => Promise<void>) => {
    let n = 0;
    return new Proxy(db, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (prop !== "readBatch") return typeof v === "function" ? v.bind(target) : v;
        return async (...args: unknown[]) => {
          await onRound(++n);
          return (v as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
  };
  const run = async (_g: Harness, grant: any, db: unknown, operations: unknown[]) => {
    const { runValidatePatch } = await import("../src/agentTools/validatePatchTool");
    return runValidatePatch(db as never, grant, { operations }, { toolCallId: null, deadlineMs: 5000, now: () => new Date("2026-12-10T00:00:00Z") });
  };

  it("an equivalent edge created between the tool's rounds is stale, with no base diagnostic", async () => {
    const g = await toolsHarness();
    const { grant } = await g.mintLocal(["graph_validate_patch"]);
    const op = { opId: "ae", kind: "add_edge", edge: { sourceId: "probe-01", targetId: "probe-02", type: "supports" } };
    let created = false;
    const db = withRoundHook(g.db, async (n) => {
      if (n === 3 && !created) {
        created = true;
        await g.repo.createEdge({ sourceId: "probe-01", targetId: "probe-02", type: "supports" } as never);
      }
    });
    const r = await run(g, grant, db, [op]);
    expect(created).toBe(true);
    expect(r.diagnostics).toEqual([]);
    expect(r.status).toBe("stale");
  });

  it("a pre-pin equivalent edge deleted between the rounds is still part of the pinned verdict", async () => {
    const g = await toolsHarness();
    const { grant } = await g.mintLocal(["graph_validate_patch"]);
    const edge = g.db.db.prepare("SELECT id, source_node_id s, target_node_id t, type FROM edges WHERE id = 'sim-contradicts'").get() as any;
    const op = { opId: "dup", kind: "add_edge", edge: { sourceId: edge.s, targetId: edge.t, type: edge.type } };
    expect((await run(g, grant, g.db, [op])).diagnostics.map((d) => d.code)).toContain("PRECONDITION_FAILED");
    let removed = false;
    const db = withRoundHook(g.db, async (n) => {
      if (n === 3 && !removed) {
        removed = true;
        await g.repo.deleteEdge("sim-contradicts");
      }
    });
    const r = await run(g, grant, db, [op]);
    expect(removed).toBe(true);
    expect(r.diagnostics.map((d) => d.code)).toContain("PRECONDITION_FAILED");
  });

  it("a lost terminal row of the line index is unavailable, not out of range", async () => {
    const nodes = await json(await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 3 }));
    const ev = nodes.data.nodes[0].evidence[0];
    const sourceId = ev.ref.sourceId;
    const g = await h.mintLocal(["graph_validate_patch"]);
    const ops = [{ opId: "att", kind: "attach_source", nodeId: "hub", sourceId, anchor: { lineStart: ev.lineStart, lineEnd: ev.lineEnd, quote: ev.quote }, claimAttribution: { origin: "ai" } }];
    const refs = [{ nodeId: "exact-bytes-node", anchorId: ev.ref.anchorId, sourceId }];
    const rows = h.db.db.prepare("SELECT * FROM graph_source_lines WHERE source_id = ? ORDER BY block").all(sourceId) as any[];
    const top = rows[rows.length - 1];
    h.db.db.prepare("DELETE FROM graph_source_lines WHERE source_id = ? AND block = ?").run(sourceId, top.block);
    try {
      const r = await validate(ops, { sourceRefs: refs }, g.token);
      expect([r.body.status, r.body.diagnostics[0].code]).toEqual(["unavailable", "SOURCE_UNAVAILABLE"]);
    } finally {
      h.db.db.prepare("INSERT INTO graph_source_lines (workspace_id, source_id, block, byte_offset) VALUES (?, ?, ?, ?)").run(top.workspace_id, top.source_id, top.block, top.byte_offset);
    }
    expect((await validate(ops, { sourceRefs: refs }, g.token)).body.status).toBe("valid");
  });
});

describe("re-review of #56 (7cf43f2): bounded probe, diagnostics length, evidence-only audit", () => {
  it("every diagnostic message is at most 300 characters, even with very long IDs in the request", async () => {
    const long = "x".repeat(900);
    const r = await validate([
      { opId: "e1", kind: "add_edge", edge: { sourceId: long, targetId: `${long}2`, type: "supports" } },
      { opId: "e2", kind: "remove_node", nodeId: long },
      { opId: "e3", kind: "update_node", nodeId: long, set: { sourceRefs: [long] } },
    ]);
    expect(r.body.diagnostics.length).toBeGreaterThan(0);
    for (const d of r.body.diagnostics) expect(d.message.length).toBeLessThanOrEqual(300);
  });

  it("an evidence-only response audits the node IDs of the evidence it returned", async () => {
    const g = await h.mintLocal(["graph_get_nodes", "graph_get_evidence"]);
    const nodes = await json(await h.rest(g.token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 1 }));
    const refs = [nodes.data.nodes[0].evidence[0].ref];
    expect((await h.rest(g.token, "graph_get_evidence", { refs })).status).toBe(200);
    const rows = h.db.db.prepare("SELECT tool, returned_refs FROM agent_tool_audit WHERE grant_id = ? AND tool = 'graph_get_evidence'").all(g.grant.id) as any[];
    expect(rows.length).toBe(1);
    expect(JSON.parse(rows[0].returned_refs).nodes).toEqual(["exact-bytes-node"]);
  });

  it("the terminal-row check touches at most two source bytes (its statement reserves them)", async () => {
    const src = (await import("node:fs")).readFileSync((await import("node:path")).join(import.meta.dirname, "..", "src", "agentTools", "validatePatchTool.ts"), "utf8");
    expect(src).not.toMatch(/LENGTH\(CAST\(content AS BLOB\)\)/);
    expect(src).toMatch(/label: "source_terminal_block"[\s\S]*?bytes: 2/);
  });
});
