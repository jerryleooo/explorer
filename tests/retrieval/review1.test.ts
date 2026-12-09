import { beforeAll, describe, expect, it } from "vitest";
import { ConflictError } from "../../src/domain/repository";
import { HeuristicExtractor } from "../../src/import/heuristicExtractor";
import { importSource } from "../../src/import/importSource";
import { buildExpectations } from "../fixtures/retrievalExpectations";
import { NodeStates, Round } from "../../src/retrieval/reader";
import { GraphQueryService } from "../../src/retrieval/service";
import { Session, type Planned } from "../../src/retrieval/session";
import { resolveEvidenceRefs, DEFAULT_EVIDENCE } from "../../src/retrieval/evidence";
import { DEFAULT_LIMITS } from "../../src/retrieval/types";
import { gated, type Gate } from "../layoutHarness";
import type { QueryContext } from "../../src/retrieval/types";
import { SqlGraphRepository } from "../../src/storage/sqlGraphRepository";
import { openFixtureCopy } from "../fixtures/retrievalDb";
import type { NodeSqliteDatabase } from "../nodeSqlite";

const ctx: QueryContext = { workspaceId: "default", principal: { kind: "user", id: "t" } };
let db: NodeSqliteDatabase;
let repo: SqlGraphRepository;

beforeAll(async () => {
  ({ db } = await openFixtureCopy());
  repo = new SqlGraphRepository(db, { workspaceId: "default" });
}, 120_000);

async function commitOps(operations: Parameters<SqlGraphRepository["createPatchProposal"]>[0]["operations"]): Promise<number> {
  const created = await repo.createPatchProposal({ domain: "fixture", operations });
  await repo.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: `rv1-${created.proposal.id}` });
  return (await repo.getHead()).seq;
}

describe("induced edges use the delta of their own snapshot", () => {
  it("edges added and deleted between selected nodes just before the induced batch equal a fresh query at the pin", async () => {
    const query = { ids: ["t00-root"], direction: "both" as const, depth: 1, fanout: 8 };
    const probe = await new GraphQueryService(db).getNeighborhood(ctx, query);
    const rounds = probe.trace.rounds;
    const selected = probe.data.nodes.map((n) => n.id);
    expect(selected).toContain("t00-c01");
    expect(selected).toContain("t00-target");
    expect(probe.data.edges.map((e) => e.id)).toContain("cyc-0");
    let landed = 0;
    const racing = new GraphQueryService(db, {
      betweenRounds: async ({ round }) => {
        if (round === rounds && !landed) {
          const added = await repo.createEdge({ sourceId: "t00-c01", targetId: "t00-target", type: "supports" });
          await repo.deleteEdge("cyc-0");
          landed = (await repo.getHead()).seq;
          expect(added.id).toBeTruthy();
        }
      },
    });
    const res = await racing.getNeighborhood(ctx, query);
    expect(landed).toBeGreaterThan(res.revision.seq);
    const fresh = await new GraphQueryService(db).getNeighborhood(ctx, { ...query, revision: res.revision.seq });
    expect(res.data.edges.map((e) => e.id).sort()).toEqual(fresh.data.edges.map((e) => e.id).sort());
    expect(res.data.edges.map((e) => e.id)).toContain("cyc-0"); // deleted after the pin: still there at the pin
    expect(res.data.edges.some((e) => e.sourceId === "t00-c01" && e.targetId === "t00-target")).toBe(false); // added after the pin
    expect(res.data.nodes.map((n) => n.id).sort()).toEqual(fresh.data.nodes.map((n) => n.id).sort());
  });
});

describe("filters apply before a window is certified, and to focus seeds", () => {
  async function mixedHub(name: string, excluded: number) {
    const ops: Parameters<SqlGraphRepository["createPatchProposal"]>[0]["operations"] = [{ opId: `${name}-h`, kind: "add_node", node: { id: name, type: "question", title: `${name} hub`, domain: "mix" } }];
    for (let i = 0; i < excluded; i++) {
      ops.push({ opId: `${name}-x${i}`, kind: "add_node", node: { id: `${name}-x${i}`, type: "evidence", title: `excluded ${i}`, domain: "mix" } });
      ops.push({ opId: `${name}-xe${i}`, kind: "add_edge", dependsOn: [`${name}-h`, `${name}-x${i}`], edge: { id: `${name}-s-${String(i).padStart(3, "0")}`, sourceId: name, targetId: `${name}-x${i}`, type: "supports" } });
    }
    ops.push({ opId: `${name}-q`, kind: "add_node", node: { id: `${name}-q`, type: "hypothesis", title: `${name} qualifying`, domain: "mix" } });
    ops.push({ opId: `${name}-qe`, kind: "add_edge", dependsOn: [`${name}-h`, `${name}-q`], edge: { id: `${name}-s-zzz`, sourceId: name, targetId: `${name}-q`, type: "supports" } });
    for (let i = 0; i < 5; i++) {
      ops.push({ opId: `${name}-l${i}`, kind: "add_node", node: { id: `${name}-l${i}`, type: "hypothesis", title: `${name} low ${i}`, domain: "mix" } });
      ops.push({ opId: `${name}-le${i}`, kind: "add_edge", dependsOn: [`${name}-h`, `${name}-l${i}`], edge: { id: `${name}-sim-${i}`, sourceId: name, targetId: `${name}-l${i}`, type: "similar_to" } });
    }
    await commitOps(ops);
  }
  const filtered = { ids: [] as string[], direction: "out" as const, depth: 1, fanout: 2, filters: { nodeTypes: ["question", "hypothesis"] as never } };

  it("a high-priority window that fits keeps its qualifying edge ahead of lower-priority survivors", async () => {
    await mixedHub("mh-small", 2);
    const r = await new GraphQueryService(db).getNeighborhood(ctx, { ...filtered, ids: ["mh-small"] });
    expect(r.completeness).toBe("complete");
    const edges = r.data.edges.map((e) => e.id);
    expect(edges).toContain("mh-small-s-zzz");
    expect(edges).not.toContain("mh-small-sim-1");
  });

  it("a high-priority window whose endpoints are all filtered out is never certified complete", async () => {
    await mixedHub("mh-big", 40);
    const r = await new GraphQueryService(db).getNeighborhood(ctx, { ...filtered, ids: ["mh-big"] });
    expect(r.completeness).toBe("partial");
    expect(r.partialReasons).toContain("scan_window");
  });

  it("an excluded focus ID is reported missing instead of seeding the result", async () => {
    const svc = new GraphQueryService(db);
    const n = await svc.getNeighborhood(ctx, { ids: ["mh-small", "mh-small-x0"], direction: "out", depth: 1, fanout: 2, filters: { nodeTypes: ["question", "hypothesis"] } });
    expect(n.data.nodes.map((x) => x.id)).not.toContain("mh-small-x0");
    expect(n.missing).toContainEqual({ type: "node", id: "mh-small-x0" });
    const c = await svc.retrieveContext(ctx, { purpose: "focus", focus: ["mh-small-x0"], filters: { nodeTypes: ["question", "hypothesis"] } });
    expect(c.data.nodes.map((x) => x.id)).not.toContain("mh-small-x0");
    expect(c.missing).toContainEqual({ type: "node", id: "mh-small-x0" });
    expect(c.data.outcome).toBe("no_match");
  });
});

describe("import proposals record the revision the extractor saw", () => {
  it("a commit during extraction is rejected with HEAD_MOVED instead of recording a newer input base", async () => {
    const extractor = new HeuristicExtractor();
    const racing = {
      info: extractor.info,
      extract: async (input: Parameters<typeof extractor.extract>[0]) => {
        await commitOps([{ opId: "rv1-race", kind: "update_node", nodeId: "filler-00010", set: { title: "edited during extraction" } }]);
        return extractor.extract(input);
      },
    };
    const before = (await repo.getHead()).seq;
    await expect(importSource(repo, racing, { kind: "markdown", origin: "personal", name: "race.md", content: "Q: what happened here?" })).rejects.toBeInstanceOf(ConflictError);
    expect((await repo.getHead()).seq).toBe(before + 1);
    // Retrying (no commit during the call) records the head it was read at.
    const ok = await importSource(repo, extractor, { kind: "markdown", origin: "personal", name: "race.md", content: "Q: what happened here?" });
    expect(ok.inputBaseRevisionSeq).toBe(before + 1);
  });
});

describe("evidence skipped by the work caps is omitted explicitly", () => {
  it("an excerpt that was not read is never replaced by its stored quote", async () => {
    const starved = new GraphQueryService(db, { limits: { maxSourceBytes: 1 } });
    const r = await starved.getNodes(ctx, { ids: ["exact-bytes-node"], evidencePerNode: 3 });
    const node = r.data.nodes[0]!;
    expect(node.evidence).toEqual([]);
    expect(r.completeness).toBe("partial");
    expect(r.partialReasons).toContain("work_cap");
    expect(r.truncation).toContainEqual(expect.objectContaining({ kind: "evidence", entityRef: { type: "node", id: "exact-bytes-node" }, hasMore: true }));
    const ref = (await new GraphQueryService(db).getNodes(ctx, { ids: ["exact-bytes-node"], evidencePerNode: 1 })).data.nodes[0]!.evidence[0]!.ref;
    const ev = await starved.getEvidence(ctx, { refs: [ref] });
    expect(ev.data.items.every((i) => i.quoteVerified)).toBe(true);
    expect(ev.truncation.some((t) => t.kind === "evidence")).toBe(true);
  });

  it("seed evidence is kept while neighbours beyond the cap are reported as cut", async () => {
    const r = await new GraphQueryService(db).retrieveContext(ctx, { purpose: "patch_matching", query: "withdrawal delay arbitrage spread" });
    const seeds = r.data.nodes.filter((n) => n.reasons.some((x) => x.kind === "lexical" || x.kind === "focus"));
    expect(seeds.length).toBeGreaterThan(0);
    for (const n of r.data.nodes) for (const e of n.evidence) expect(e.quoteVerified).toBe(true);
    expect(r.data.nodes.flatMap((n) => n.evidence).length).toBeGreaterThan(0);
    if (r.completeness === "partial") expect(r.partialReasons.length).toBeGreaterThan(0);
  });
});

describe("blocked induced edges (more than one 49-ID block)", () => {
  it("return exactly the accepted edges among the selected nodes, in 9 statements for 120 nodes", async () => {
    const c = buildExpectations(await import("../fixtures/retrievalDb").then((m) => m.builtFixture().then((b) => b.fixture))).cases.find((x) => x.id === "patch-01-zh")!;
    const r = await new GraphQueryService(db).retrieveContext(ctx, { purpose: c.purpose, query: c.query });
    const ids = r.data.nodes.map((n) => n.id);
    expect(ids.length).toBeGreaterThan(98); // three blocks
    expect(r.trace.statementsByLabel.induced_edges).toBe(Math.ceil(ids.length / 49) ** 2);
    expect(r.partialReasons).not.toContain("scan_window");
    const set = new Set(ids);
    const all = await db.all<{ id: string; source_node_id: string; target_node_id: string }>(`SELECT id, source_node_id, target_node_id FROM edges WHERE workspace_id = 'default' AND proposal_id IS NULL AND source_node_id <> target_node_id AND source_node_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]);
    const want = all.filter((e) => set.has(e.target_node_id)).map((e) => e.id).sort();
    expect(r.data.edges.map((e) => e.id).sort()).toEqual(want);
    expect(want.length).toBeGreaterThan(0);
  });
});

describe("review round 2", () => {
  it("a skipped source-history seek omits the excerpt instead of describing it with today's origin", async () => {
    const sourceId = (await new GraphQueryService(db).getNodes(ctx, { ids: ["ext-injection"], evidencePerNode: 1 })).data.nodes[0]!.evidence[0]!.ref.sourceId;
    const pin = (await repo.getHead()).seq;
    await repo.updateSource(sourceId, { origin: "personal", reason: "reclassified after the pin" });
    await commitOps([{ opId: "rv2-after-meta", kind: "update_node", nodeId: "filler-00001", set: { title: "after metadata write" } }]);
    // A session whose planner skips the history seek (as a tight cap can) while admitting every other statement.
    class SkipHistory extends Session {
      override async round(extra: Planned[]) {
        const kept = extra.map((p, i) => ({ p, i })).filter(({ p }) => p.label !== "source_meta_at");
        const res = await super.round(kept.map((k) => k.p));
        const out: Array<{ rows: unknown[] } | null> = extra.map(() => null);
        kept.forEach((k, n) => (out[k.i] = res[n] ?? null));
        return out;
      }
    }
    const mk = () => new SkipHistory(db, ctx, { ...DEFAULT_LIMITS }, { seq: pin, revisionId: null, fromCursor: false }, { useIndex: false, now: () => Date.now(), queryId: "rv2" });
    const session = mk();
    const states = new NodeStates(session);
    const r1 = new Round();
    states.want(r1, ["ext-injection"]);
    await r1.run(session);
    const ref = (await new GraphQueryService(db).getNodes(ctx, { ids: ["ext-injection"], evidencePerNode: 1, revision: pin })).data.nodes[0]!.evidence[0]!.ref;
    const items = await resolveEvidenceRefs(session, states, [ref], DEFAULT_EVIDENCE);
    expect(items).toEqual([]);
    expect(session.truncation).toContainEqual(expect.objectContaining({ kind: "evidence", entityRef: { type: "node", id: "ext-injection" } }));
    // The unrestricted pinned read still carries the pinned origin.
    const ok = await new GraphQueryService(db).getNodes(ctx, { ids: ["ext-injection"], evidencePerNode: 1, revision: pin });
    expect(ok.data.nodes[0]!.evidence[0]!.documentOrigin).toBe("external");
  });

  it("a commit after the head check and before the proposal write fails with HEAD_MOVED and writes nothing", async () => {
    const gate: Gate = {};
    const guarded = new SqlGraphRepository(gated(db, gate), { workspaceId: "default", maintainSearchIndex: false });
    const count = async () => (await db.first<{ n: number }>(`SELECT (SELECT COUNT(*) FROM sources WHERE name = 'barrier.md') + (SELECT COUNT(*) FROM proposals WHERE source_id IN (SELECT id FROM sources WHERE name = 'barrier.md')) AS n`))!.n;
    const base = (await repo.getHead()).seq;
    const before = await count();
    gate.run = async () => void (await commitOps([{ opId: "rv2-barrier", kind: "update_node", nodeId: "filler-00004", set: { title: "landed after the head check" } }]));
    const extraction = new HeuristicExtractor().extract({ source: { kind: "markdown", origin: "personal", name: "barrier.md", content: "Q: what lands late?" }, existing: [], domainHint: "fixture" });
    await expect(
      guarded.createProposal({ source: { kind: "markdown", origin: "personal", name: "barrier.md", content: "Q: what lands late?" }, domain: "fixture", extraction: await extraction, mergeCandidates: [], inputKind: "import", expectedBaseSeq: base }),
    ).rejects.toMatchObject({ code: "HEAD_MOVED" });
    expect(await count()).toBe(before);
    expect((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM map_layout_guards`))!.n).toBe(0);
  });
});
