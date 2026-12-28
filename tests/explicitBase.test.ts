import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphA } from "./fixtures/graphA";

const app = createApp(async (_c, next) => next());

function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
  const call = (path: string, init?: RequestInit) => app.request(`http://localhost/api${path}`, init, env);
  const post = (path: string, body: unknown, key?: string) =>
    call(path, { method: "POST", headers: { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(body) });
  return { shim, repo, call, post };
}

const counts = (shim: D1Shim) =>
  JSON.stringify(["nodes", "graph_revisions", "graph_cursors", "node_source_anchors"].map((t) => shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()));

describe("explicit base on typed patches (#16 §7.4, #6 §4.1.1)", () => {
  it("records the explicit base as input and review base and validates `expect` against that revision", async () => {
    const { repo, shim } = harness();
    const seed = await seedGraphA(repo);
    const base = seed.headSeq;
    await repo.updateNode(seed.h.id, { title: "H, retitled after the author exported" });
    const head = (await repo.getHead()).seq;
    expect(head).toBeGreaterThan(base);
    const before = counts(shim);

    const created = await repo.createPatchProposal({
      base,
      operations: [{ kind: "update_node", nodeId: seed.h.id, set: { title: "H, edited by the patch" } }],
    });
    expect(created.proposal).toMatchObject({ inputBaseRevisionSeq: base, reviewBaseRevisionSeq: base, baseRevisionSeq: base, status: "open" });
    // The default `expect` came from the base: the title the author saw, not the one at head.
    expect(created.operations[0]!.op).toMatchObject({ kind: "update_node", expect: { title: seed.h.title } });
    // #6's (base, head] rule applies at once: the op reads an entity changed since the base.
    expect(created.preview.blocked?.map((b) => b.opId)).toEqual([created.operations[0]!.id]);
    const diff = await repo.getProposalDiff(created.proposal.id);
    if (!diff.available) throw new Error("unavailable");
    expect(diff.inputBaseSeq).toBe(base);
    expect(diff.headSeq).toBe(head);
    expect(diff.pending!.blocked?.map((b) => b.opId)).toEqual([created.operations[0]!.id]);
    // Creation writes a proposal; no revision, cursor or anchor.
    const after = JSON.parse(counts(shim)) as Array<{ n: number }>;
    const was = JSON.parse(before) as Array<{ n: number }>;
    expect(after[1]).toEqual(was[1]);
    expect(after[2]).toEqual(was[2]);
    expect(after[3]).toEqual(was[3]);
  });

  it("an op on an entity untouched since the base is not stale, and adds are unaffected", async () => {
    const { repo } = harness();
    const seed = await seedGraphA(repo);
    const base = seed.headSeq;
    await repo.updateNode(seed.h.id, { title: "H moved on" });
    const created = await repo.createPatchProposal({
      base,
      operations: [
        { opId: "u", kind: "update_node", nodeId: seed.q.id, set: { body: "Q, revised" } },
        { opId: "a", kind: "add_node", node: { id: "n-new", type: "hypothesis", title: "A fresh idea" } },
      ],
    });
    const diff = await repo.getProposalDiff(created.proposal.id);
    if (!diff.available) throw new Error("unavailable");
    expect(diff.pending!.blocked ?? []).toEqual([]);
    expect(created.preview.blocked ?? []).toEqual([]);
    const decided = await repo.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: "d1" });
    expect(decided).toBeTruthy();
    expect((await repo.getNode(seed.q.id))!.body).toBe("Q, revised");
    expect((await repo.getNode("n-new"))!.title).toBe("A fresh idea");
  });

  it("base = head behaves like no base; unknown, future and malformed bases are refused without writes", async () => {
    const { repo, shim, post } = harness();
    const seed = await seedGraphA(repo);
    const head = (await repo.getHead()).seq;
    const a = await repo.createPatchProposal({ base: head, operations: [{ kind: "add_node", node: { id: "same-a", type: "hypothesis", title: "x" } }] });
    expect(a.proposal).toMatchObject({ inputBaseRevisionSeq: head, reviewBaseRevisionSeq: head });
    const before = counts(shim);
    const rows = () => JSON.stringify(shim.sqlite.prepare(`SELECT id FROM proposals ORDER BY id`).all());
    const proposalsBefore = rows();
    await expect(repo.createPatchProposal({ base: head + 1, operations: [{ kind: "add_node", node: { type: "hypothesis", title: "y" } }] })).rejects.toMatchObject({ code: "BASE_REVISION_UNKNOWN" });
    expect(rows()).toBe(proposalsBefore);
    for (const bad of [-1, 1.5, "3", null]) {
      const res = await post("/patches", { base: bad, idempotencyKey: "k", operations: [{ kind: "add_node", node: { type: "hypothesis", title: "z" } }] });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const res = await post("/patches", { base: head + 5, operations: [{ kind: "add_node", node: { type: "hypothesis", title: "z" } }], idempotencyKey: "k2" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("BASE_REVISION_UNKNOWN");
    expect(counts(shim)).toBe(before);
    void seed;
  });

  it("the explicit base is part of the creation request hash", async () => {
    const { repo, post } = harness();
    const seed = await seedGraphA(repo);
    const base = seed.headSeq;
    await repo.updateNode(seed.q.id, { body: "moved" });
    const body = { operations: [{ kind: "add_node", node: { id: "idem-1", type: "hypothesis", title: "once" } }], idempotencyKey: "same-key" };
    const first = await post("/patches", { ...body, base });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { proposal: { id: string } };
    const replay = await post("/patches", { ...body, base });
    const replayBody = (await replay.json()) as { proposal: { id: string } };
    expect(replayBody.proposal.id).toBe(firstBody.proposal.id);
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    const other = await post("/patches", { ...body, base: base + 1 });
    expect(other.status).toBe(422);
    expect(((await other.json()) as { code: string }).code).toBe("IDEMPOTENCY_KEY_REUSED");
    const unbased = await post("/patches", body);
    expect(unbased.status).toBe(422);
  });

  it("a draft whose id was created after the base fails cleanly and leaves nothing behind", async () => {
    const { repo, shim } = harness();
    const seed = await seedGraphA(repo);
    const base = seed.headSeq;
    await repo.createNode({ type: "hypothesis", title: "later", id: undefined } as never);
    const later = (await repo.getGraph()).nodes.find((n) => n.title === "later")!;
    const before = counts(shim);
    await expect(repo.createPatchProposal({ base, operations: [{ kind: "add_node", node: { id: later.id, type: "hypothesis", title: "collides" } }] })).rejects.toMatchObject({ code: "INVALID_PATCH" });
    expect(counts(shim)).toBe(before);
  });
});

describe("creating ops that point at a node removed since the base (#17 §5.3 applied to the JSON path)", () => {
  const rowCounts = (shim: D1Shim) =>
    JSON.stringify(
      ["proposals", "proposal_operations", "nodes", "edges", "sources", "node_source_anchors", "graph_revisions", "graph_cursors", "interchange_jobs", "proposal_creation_requests"].map((t) =>
        shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get(),
      ),
    );

  async function seedWithLeaf() {
    const h = harness();
    const seed = await seedGraphA(h.repo);
    const { node: leaf } = await h.repo.createNode({ type: "hypothesis", title: "A leaf the author saw", claimAttribution: { origin: "personal", speaker: null, evidence: null } });
    const base = (await h.repo.getHead()).seq;
    return { ...h, seed, leaf, base };
  }

  it("add_edge to a deleted node is refused as a whole, with zero writes", async () => {
    const { repo, shim, seed, leaf, base } = await seedWithLeaf();
    await repo.deleteNode(leaf.id);
    const removedAt = (await repo.getHead()).seq;
    const before = rowCounts(shim);
    const patch = {
      base,
      operations: [
        { opId: "ok", kind: "update_node" as const, nodeId: seed.q.id, set: { body: "an unrelated, valid edit" } },
        { opId: "bad", kind: "add_edge" as const, edge: { sourceId: seed.q.id, targetId: leaf.id, type: "led_to" as const } },
      ],
    };
    await expect(repo.createPatchProposal(patch)).rejects.toMatchObject({
      code: "REFERENCE_REMOVED_SINCE_BASE",
      details: { references: [{ opId: "bad", role: "edge.targetId", id: leaf.id, changedInSeq: removedAt }] },
    });
    expect(rowCounts(shim)).toBe(before);
  });

  it("over HTTP: 422 with the reference list; the same request with a key leaves no receipt", async () => {
    const { repo, shim, post, seed, leaf, base } = await seedWithLeaf();
    await repo.deleteNode(leaf.id);
    const before = rowCounts(shim);
    const res = await post("/patches", { base, idempotencyKey: "k-removed", operations: [{ kind: "add_edge", edge: { sourceId: leaf.id, targetId: seed.q.id, type: "led_to" } }] });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string; references: Array<{ id: string; role: string }> };
    expect(body.code).toBe("REFERENCE_REMOVED_SINCE_BASE");
    expect(body.references).toMatchObject([{ id: leaf.id, role: "edge.sourceId" }]);
    expect(rowCounts(shim)).toBe(before);
  });

  it("attach_source to a deleted node is refused the same way", async () => {
    const { repo, shim, leaf, base } = await seedWithLeaf();
    await repo.deleteNode(leaf.id);
    const before = rowCounts(shim);
    await expect(
      repo.createPatchProposal({
        base,
        source: { kind: "markdown", origin: "external", name: "n.md", content: "> a quoted claim" },
        operations: [{ kind: "attach_source", nodeId: leaf.id, anchor: { startLine: 1, endLine: 1, quote: "a quoted claim" } as never }],
      }),
    ).rejects.toMatchObject({ code: "REFERENCE_REMOVED_SINCE_BASE", details: { references: [{ role: "attach_source.nodeId", id: leaf.id }] } });
    expect(rowCounts(shim)).toBe(before);
  });

  it("a merged node reports where it went, following a merge chain to a node still present", async () => {
    const { repo, shim, seed, leaf, base } = await seedWithLeaf();
    const { node: mid } = await repo.createNode({ type: "hypothesis", title: "middle", claimAttribution: { origin: "personal", speaker: null, evidence: null } });
    const baseWithMid = (await repo.getHead()).seq;
    await repo.mergeNodes(leaf.id, mid.id, { confirm: true } as never);
    await repo.mergeNodes(mid.id, seed.h.id, { confirm: true } as never);
    const before = rowCounts(shim);
    void base;
    await expect(repo.createPatchProposal({ base: baseWithMid, operations: [{ kind: "add_edge", edge: { sourceId: seed.q.id, targetId: leaf.id, type: "led_to" } }] })).rejects.toMatchObject({
      code: "REFERENCE_REMOVED_SINCE_BASE",
      details: { references: [{ id: leaf.id, mergedInto: seed.h.id }] },
    });
    expect(rowCounts(shim)).toBe(before);
  });

  it("a node created in the same patch, or still present, is never reported; modifying ops keep #6's conflict behaviour", async () => {
    const { repo, seed, leaf, base } = await seedWithLeaf();
    await repo.deleteNode(leaf.id);
    const created = await repo.createPatchProposal({
      base,
      operations: [
        { opId: "n", kind: "add_node", node: { id: "fresh", type: "hypothesis", title: "fresh" } },
        { opId: "e", kind: "add_edge", edge: { sourceId: seed.q.id, targetId: "fresh", type: "led_to" }, dependsOn: ["n"] },
        // Only modifies the removed node: no FK-bound draft row, so it is stored and #6 marks it stale.
        { opId: "m", kind: "update_node", nodeId: leaf.id, set: { body: "edit of a node that is gone" } },
      ],
    });
    expect(created.proposal.status).toBe("open");
    expect(created.preview.blocked?.map((b) => b.opId)).toContain("m");
    expect(created.preview.blocked?.map((b) => b.opId)).not.toContain("e");
  });

  it("race: the node is removed after the existence check and before the creation batch → 409, batch rolled back, no 500", async () => {
    const { repo, shim, seed, leaf, base, post } = await seedWithLeaf();
    await repo.updateNode(seed.q.id, { body: "head moves so base < head" });
    const second = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
    // The first write batch of the creation is the proposal batch; remove the node right before it, through the real write path.
    let before = "";
    shim.beforeBatch = async () => {
      shim.beforeBatch = undefined;
      await second.deleteNode(leaf.id);
      before = rowCounts(shim); // the concurrent delete's own rows are not the creation's
    };
    const res = await post("/patches", { base, idempotencyKey: "k-race", operations: [{ kind: "add_edge", edge: { sourceId: seed.q.id, targetId: leaf.id, type: "led_to" } }] });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; references: Array<{ id: string }> };
    expect(body.code).toBe("REFERENCE_REMOVED_SINCE_BASE");
    expect(body.references[0]!.id).toBe(leaf.id);
    expect(rowCounts(shim)).toBe(before);
    expect(shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM proposal_creation_requests`).get()).toEqual({ n: 0 });
  });

  it("race: a foreign-key failure with every reference still present is 409 PREVIEW_STALE, zero writes", async () => {
    const { shim, seed, leaf, base, post, repo } = await seedWithLeaf();
    await repo.updateNode(seed.q.id, { body: "head moves so base < head" });
    const second = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
    let before = "";
    shim.beforeBatch = async () => {
      shim.beforeBatch = undefined;
      // the head moves again between the creation's own read and its batch (#17 §5.3: drift explains the failure)
      await second.updateNode(seed.q.id, { body: "head moves during the creation" });
      before = rowCounts(shim);
      throw new Error("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT");
    };
    const res = await post("/patches", { base, idempotencyKey: "k-stale", operations: [{ kind: "add_edge", edge: { sourceId: seed.q.id, targetId: leaf.id, type: "led_to" } }] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("PREVIEW_STALE");
    expect(rowCounts(shim)).toBe(before);
  });

  it("a foreign-key failure without an explicit base is not rewritten as PREVIEW_STALE", async () => {
    const { shim, seed, leaf, post } = await seedWithLeaf();
    shim.beforeBatch = () => {
      shim.beforeBatch = undefined;
      throw new Error("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT");
    };
    const res = await post("/patches", { idempotencyKey: "k-nobase", operations: [{ kind: "add_edge", edge: { sourceId: seed.q.id, targetId: leaf.id, type: "led_to" } }] });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(await res.json())).not.toContain("PREVIEW_STALE");
  });
});

describe("a base that cannot exist is refused before the lazy baseline is written", () => {
  it("a fresh workspace with a future base: 422 and not one row (no baseline revision, no last_seen)", async () => {
    const { shim, post } = harness();
    const tables = ["graph_revisions", "graph_cursors", "proposals", "proposal_operations", "nodes", "edges", "sources", "proposal_creation_requests"];
    const snapshot = () => JSON.stringify(tables.map((t) => shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()));
    const before = snapshot();
    const res = await post("/patches", { base: 5, idempotencyKey: "fresh", operations: [{ kind: "add_node", node: { type: "hypothesis", title: "x" } }] });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("BASE_REVISION_UNKNOWN");
    expect(snapshot()).toBe(before);
  });
});
