import { beforeAll, describe, expect, it } from "vitest";
import { compareEdgeOrder } from "../../src/retrieval/rank";
import { ensureRetrievalReady } from "../../src/retrieval/searchIndex";
import { GraphQueryService } from "../../src/retrieval/service";
import type { QueryContext } from "../../src/retrieval/types";
import { SqlGraphRepository } from "../../src/storage/sqlGraphRepository";
import { openFixtureCopy } from "../fixtures/retrievalDb";
import type { RetrievalFixture } from "../fixtures/retrievalFixture";
import type { NodeSqliteDatabase } from "../nodeSqlite";

const ctx: QueryContext = { workspaceId: "default", principal: { kind: "user", id: "t" } };
const ctxB: QueryContext = { workspaceId: "ws-b", principal: { kind: "user", id: "t" } };
let db: NodeSqliteDatabase;
let fx: RetrievalFixture;
let repo: SqlGraphRepository;
let svc: GraphQueryService;

beforeAll(async () => {
  ({ db, fixture: fx } = await openFixtureCopy());
  repo = new SqlGraphRepository(db, { workspaceId: "default", maintainSearchIndex: false });
  svc = new GraphQueryService(db);
}, 120_000);

/** Accepts a one-op patch, exactly like any other write. */
async function commitOps(operations: Parameters<SqlGraphRepository["createPatchProposal"]>[0]["operations"]): Promise<number> {
  const created = await repo.createPatchProposal({ domain: "fixture", operations });
  await repo.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: `ac2-${created.proposal.id}` });
  return (await repo.getHead()).seq;
}

const stride = <T>(list: T[], n: number): T[] => {
  const step = Math.max(1, Math.floor(list.length / n));
  return list.filter((_, i) => i % step === 0).slice(0, n);
};

describe("AC2 historical oracle", () => {
  it("matches getGraphAt(r) for every fixture revision (nodes, absent nodes, edges, search)", async () => {
    const rs = Array.from({ length: fx.headSeq }, (_, i) => i + 1);
    expect(rs.length).toBeGreaterThanOrEqual(10);
    const head = await repo.getGraph();
    const headIds = head.nodes.map((n) => n.id).sort();
    let compared = 0;
    for (const r of rs) {
      const delta = (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM graph_revision_changes c JOIN graph_revisions v ON v.id = c.revision_id WHERE c.workspace_id = ? AND v.seq > ?`, ["default", r]))!.n;
      if (delta > 2_000) {
        // Too far from the index: refused with a typed error, never answered wrongly or by a full scan.
        await expect(svc.getNodes(ctx, { ids: ["hub"], revision: r })).rejects.toMatchObject({ code: "HISTORICAL_DELTA_TOO_LARGE" });
        continue;
      }
      compared += 1;
      const at = await repo.getGraphAt(r);
      const byId = new Map(at.nodes.map((n) => [n.id, n]));
      const sample = [...stride(at.nodes.map((n) => n.id).sort(), 70), ...["merge-from", "merge-into", "deleted-solo"], ...stride(headIds.filter((id) => !byId.has(id)), 20)];
      const unique = [...new Set(sample)].slice(0, 100);
      const got = await svc.getNodes(ctx, { ids: unique, revision: r, maxBodyChars: 4_000 });
      expect(got.revision.seq).toBe(r);
      const present = unique.filter((id) => byId.has(id));
      expect(got.data.nodes.map((n) => n.id).sort()).toEqual([...present].sort());
      for (const n of got.data.nodes) {
        const want = byId.get(n.id)!;
        expect([n.title, n.body, n.status, n.domain]).toEqual([want.title, want.body.length <= 4_000 ? want.body : n.body, want.status, want.domain]);
      }
      expect(got.missing.map((m) => m.id).sort()).toEqual(unique.filter((id) => !byId.has(id)).sort());

      // Edges: the first `fanout` incident edges of a node, in the fixed edge order, are the oracle's.
      for (const id of ["merge-into", "merge-from"].filter((x) => byId.has(x))) {
        for (const direction of ["out", "in"] as const) {
          const nb = await svc.getNeighborhood(ctx, { ids: [id], direction, depth: 1, fanout: 2, revision: r });
          const want = at.edges
            .filter((e) => (direction === "out" ? e.sourceId === id : e.targetId === id) && e.sourceId !== e.targetId)
            .sort(compareEdgeOrder)
            .slice(0, 2)
            .map((e) => e.id);
          const reported = nb.data.edges.filter((e) => (direction === "out" ? e.sourceId === id : e.targetId === id)).map((e) => e.id);
          expect(new Set(reported)).toEqual(new Set(want));
        }
      }

      // Search: every hit exists at r with that title; every probe node at r is found.
      const s = await svc.search(ctx, { query: "renamed-probe", limit: 100, revision: r });
      expect(s.revision.seq).toBe(r);
      for (const hit of s.data.items) expect(byId.get(hit.id)?.title).toBe(hit.title);
      const expectedProbes = at.nodes.filter((n) => /renamed-probe/.test(n.title)).map((n) => n.id).sort();
      expect(s.data.items.map((i) => i.id).filter((id) => expectedProbes.includes(id)).sort()).toEqual(expectedProbes);
    }
    expect(compared).toBeGreaterThanOrEqual(8);
  }, 600_000);

  it("a deleted or merged node is absent after the change and present before it", async () => {
    const before = await svc.getNodes(ctx, { ids: ["deleted-solo"], revision: fx.seqs.r_before_delete });
    expect(before.data.nodes.map((n) => n.id)).toEqual(["deleted-solo"]);
    const after = await svc.getNodes(ctx, { ids: ["deleted-solo"], revision: fx.seqs.after_delete });
    expect(after.data.nodes).toEqual([]);
    expect(after.missing).toEqual([{ type: "node", id: "deleted-solo" }]);
    const mergedBefore = await svc.getNodes(ctx, { ids: ["merge-from"], revision: fx.seqs.r_before_merge });
    expect(mergedBefore.data.nodes).toHaveLength(1);
    const mergedAfter = await svc.getNodes(ctx, { ids: ["merge-from"], revision: fx.seqs.after_merge });
    expect(mergedAfter.data.nodes).toHaveLength(0);
  });
});

describe("AC2 concurrency", () => {
  it("a commit between rounds never mixes revisions", async () => {
    const head = (await repo.getHead()).seq;
    const before = await svc.retrieveContext(ctx, { purpose: "qa", query: "withdrawal delay arbitrage spread" });
    let committed = 0;
    const racing = new GraphQueryService(db, {
      betweenRounds: async ({ round }) => {
        if (round === 2 && !committed) committed = await commitOps([{ opId: "u", kind: "update_node", nodeId: fx.ids["en-distant-target"]!, set: { title: "racing replacement title" } }]);
      },
    });
    const res = await racing.retrieveContext(ctx, { purpose: "qa", query: "withdrawal delay arbitrage spread" });
    expect(committed).toBeGreaterThan(head);
    expect(res.revision.seq).toBe(head);
    expect(res.data.nodes.find((n) => n.id === fx.ids["en-distant-target"])?.title).toBe(before.data.nodes.find((n) => n.id === fx.ids["en-distant-target"])?.title);
    expect(JSON.stringify(res.data)).not.toContain("racing replacement title");
    // A later query sees it.
    const later = await svc.getNodes(ctx, { ids: [fx.ids["en-distant-target"]!] });
    expect(later.data.nodes[0]!.title).toBe("racing replacement title");
    expect(later.revision.seq).toBe(committed);
  });

  it("pages stay pinned across a commit that moves a node across the page boundary", async () => {
    const probes = new Set(fx.ids.probeIds!.split(","));
    const whole = (await svc.search(ctx, { query: "renamed-probe", limit: 20 })).data.items.map((n) => n.id).filter((id) => probes.has(id));
    const first = await svc.search(ctx, { query: "renamed-probe", limit: 5 });
    const cursor = first.page!.nextCursor!;
    expect(cursor).toBeTruthy();
    // Retitle a not-yet-shown probe so that it would sort elsewhere at head, and delete another.
    const moved = whole[whole.length - 1]!;
    await commitOps([{ opId: "m", kind: "update_node", nodeId: moved, set: { title: "completely different words" } }]);
    const rest: string[] = [];
    let next: string | undefined = cursor;
    while (next) {
      const page = await svc.search(ctx, { query: "renamed-probe", limit: 5, cursor: next });
      expect(page.revision.seq).toBe(first.revision.seq);
      rest.push(...page.data.items.map((n) => n.id));
      next = page.page?.nextCursor ?? undefined;
    }
    const concatenated = [...first.data.items.map((n) => n.id), ...rest].filter((id) => probes.has(id));
    expect(concatenated).toEqual(whole);
  });
});

describe("AC2 index lag and the writer", () => {
  it("serves queries over an index that lags the head, then catches up in bounded steps", async () => {
    const created = await commitOps([
      { opId: "n-lag", kind: "add_node", node: { id: "lag-node", type: "hypothesis", title: "lagging pomegranate fjord", body: "lagging pomegranate fjord body", domain: "fixture" } },
    ]);
    const lagged = await svc.search(ctx, { query: "pomegranate", limit: 5 });
    expect(lagged.data.items.map((n) => n.id)).toContain("lag-node");
    expect(lagged.trace.indexLagSeqs).toBeGreaterThan(0);
    expect(lagged.trace.deltaRows).toBeGreaterThan(0);
    expect(lagged.revision.seq).toBe(created);
    let steps = 0;
    let status = "building";
    while (status !== "ready" && steps < 20) {
      const r = await ensureRetrievalReady(db, "default", { maxSteps: 1 });
      status = r.status;
      steps += 1;
    }
    expect(status).toBe("ready");
    expect(steps).toBeLessThan(20);
    const caught = await svc.search(ctx, { query: "pomegranate", limit: 5 });
    expect(caught.data.items.map((n) => n.id)).toContain("lag-node");
    expect(caught.trace.indexLagSeqs).toBe(0);
    expect(caught.trace.deltaRows).toBe(0);
  });

  it("resumes an interrupted build from its durable cursor once the lease has expired", async () => {
    await commitOps([{ opId: "n-resume", kind: "add_node", node: { id: "resume-node", type: "hypothesis", title: "resumable tangerine delta", body: "x", domain: "fixture" } }]);
    // Force a rebuild so there is a multi-step build to interrupt.
    await db.batch([{ sql: `UPDATE graph_search_index_state SET tokenizer_version = 't0' WHERE workspace_id = ?`, params: ["default"] }]);
    let t = Date.parse("2026-12-09T00:00:00Z");
    const now = () => new Date(t);
    let crashed = false;
    await expect(
      ensureRetrievalReady(db, "default", {
        maxSteps: Infinity,
        owner: "crashing-writer",
        leaseMs: 1_000,
        now,
        keepLease: true,
        afterStep: ({ step }) => {
          if (step === 2) {
            crashed = true;
            throw new Error("simulated crash");
          }
        },
      }),
    ).rejects.toThrow("simulated crash");
    expect(crashed).toBe(true);
    const mid = await db.first<{ build_phase: string | null; build_cursor_part: string | null; lease_owner: string | null }>(`SELECT * FROM graph_search_index_state WHERE workspace_id = ?`, ["default"]);
    expect(mid!.lease_owner).toBe("crashing-writer");
    // While the lease is live another writer backs off and queries stay correct (unindexed-state fallback).
    const busy = await ensureRetrievalReady(db, "default", { maxSteps: 1, owner: "other", now });
    expect(busy.status).toBe("busy");
    t += 5_000;
    const resumed = await ensureRetrievalReady(db, "default", { maxSteps: Infinity, owner: "second-writer", now });
    expect(resumed.status).toBe("ready");
    const res = await svc.search(ctx, { query: "tangerine", limit: 5 });
    expect(res.data.items.map((n) => n.id)).toContain("resume-node");
    expect(res.trace.indexLagSeqs).toBe(0);
  });
});

describe("AC2 isolation and errors", () => {
  it("never leaks another workspace, drafts or foreign anchors; they all look 'missing'", async () => {
    const b = await svc.search(ctxB, { query: "withdrawal delay arbitrage spread", limit: 20 });
    expect(b.data.items.map((n) => n.id)).toContain("ws-b-node");
    expect(b.data.items.map((n) => n.id)).not.toContain(fx.ids["en-distant-target"]);
    const a = await svc.search(ctx, { query: "withdrawal delay arbitrage spread", limit: 100 });
    expect(a.data.items.map((n) => n.id)).not.toContain("ws-b-node");
    const ev = await svc.getEvidence(ctx, {
      refs: [
        { nodeId: "draft-only-node", anchorId: null, sourceId: fx.sources.heavy! },
        { nodeId: "ws-b-node", anchorId: null, sourceId: "nope" },
        { nodeId: "hub", anchorId: "no-such-anchor", sourceId: fx.sources.heavy! },
      ],
    });
    expect(ev.data.items).toEqual([]);
    expect(ev.missing).toHaveLength(3);
  });

  it("maps every failure to a typed error", async () => {
    await expect(svc.search(ctx, { query: "x", revision: 999_999 })).rejects.toMatchObject({ code: "REVISION_NOT_FOUND" });
    const head = await repo.getHead();
    await expect(new GraphQueryService(db).search({ ...ctx, pinnedRevision: { seq: head.seq, revisionId: "wrong" } }, { query: "x" })).rejects.toMatchObject({ code: "REVISION_MISMATCH" });
    await expect(svc.search({ ...ctx, pinnedRevision: { seq: head.seq, revisionId: head.revision.id } }, { query: "x", revision: head.seq - 1 })).rejects.toMatchObject({ code: "REVISION_NOT_GRANTED" });
    await expect(svc.search(ctx, { query: "x", cursor: "garbage" })).rejects.toMatchObject({ code: "CURSOR_INVALID" });
    const page = await svc.search(ctx, { query: "renamed-probe", limit: 2 });
    await expect(svc.search(ctx, { query: "something else", limit: 2, cursor: page.page!.nextCursor! })).rejects.toMatchObject({ code: "CURSOR_INVALID" });
    await expect(svc.search(ctx, { query: "x", filters: { nodeTypes: ["bogus" as never] } })).rejects.toMatchObject({ code: "INVALID_QUERY" });
    await expect(svc.retrieveContext(ctx, { purpose: "qa", query: "withdrawal delay arbitrage spread", budget: { maxChars: 10 } })).rejects.toMatchObject({ code: "BUDGET_TOO_SMALL" });
  });
});
