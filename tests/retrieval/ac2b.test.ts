import { beforeAll, describe, expect, it } from "vitest";
import { postingsOf } from "../../src/retrieval/postings";
import { ensureRetrievalReady } from "../../src/retrieval/searchIndex";
import { GraphQueryService } from "../../src/retrieval/service";
import type { QueryContext } from "../../src/retrieval/types";
import { SqlGraphRepository } from "../../src/storage/sqlGraphRepository";
import { openFixtureCopy } from "../fixtures/retrievalDb";
import type { RetrievalFixture } from "../fixtures/retrievalFixture";
import type { NodeSqliteDatabase } from "../nodeSqlite";

const ctx: QueryContext = { workspaceId: "default", principal: { kind: "user", id: "t" } };
let db: NodeSqliteDatabase;
let fx: RetrievalFixture;
let repo: SqlGraphRepository;

beforeAll(async () => {
  ({ db, fixture: fx } = await openFixtureCopy());
  repo = new SqlGraphRepository(db, { workspaceId: "default", maintainSearchIndex: false });
}, 120_000);

async function commitOps(operations: Parameters<SqlGraphRepository["createPatchProposal"]>[0]["operations"]): Promise<number> {
  const created = await repo.createPatchProposal({ domain: "fixture", operations });
  await repo.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: `ac2b-${created.proposal.id}` });
  return (await repo.getHead()).seq;
}

async function parity(ids: string[]): Promise<string[]> {
  const head = (await repo.getHead()).seq;
  const at = await repo.getGraphAt(head);
  const byId = new Map(at.nodes.map((n) => [n.id, n]));
  const bad: string[] = [];
  for (const id of ids) {
    const node = byId.get(id);
    const stored = await db.all<{ term: string; entity_type: string; entity_id: string; field: string; tfw: number; w: number }>(
      `SELECT term, entity_type, entity_id, field, tfw, w FROM graph_search_terms WHERE workspace_id = ? AND node_id = ?`,
      ["default", id],
    );
    const anchors = at.anchors.filter((a) => a.nodeId === id).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, 32);
    const want = node
      ? postingsOf(
          { id, title: node.title, domain: node.domain, stopNote: node.stopNote, body: node.body, provenanceQuote: node.provenance.anchor?.quote ?? null },
          anchors.map((a) => ({ id: a.id, quote: a.anchor?.quote ?? null })),
        )
      : [];
    const key = (r: { term: string; entityType?: string; entity_type?: string; entityId?: string; entity_id?: string; field: string; tfw: number; w: number }) =>
      [r.term, r.entityType ?? r.entity_type, r.entityId ?? r.entity_id, r.field, r.tfw, r.w].join("|");
    const a = stored.map(key).sort();
    const b = want.map(key).sort();
    if (JSON.stringify(a) !== JSON.stringify(b)) bad.push(`${id}: stored ${a.length} vs computed ${b.length}`);
  }
  return bad;
}

describe("AC2 scoring parity (R4)", () => {
  it("postingsOf equals the stored postings after a rebuild, including the high-anchor node", async () => {
    const sample = ["hub", "anchor-heavy", "sim-personal", "exact-bytes-node", "large-source-node", "merge-into", fx.ids["en-distant-target"]!, fx.ids["zh-distant-target"]!, "filler-00007", "t05-c06"];
    expect(await parity(sample)).toEqual([]);
    const heavy = await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM graph_search_terms WHERE workspace_id = ? AND node_id = ? AND entity_type = 'anchor' GROUP BY entity_id`, ["default", "anchor-heavy"]);
    expect(heavy.length).toBeLessThanOrEqual(32);
    expect(heavy.length).toBeGreaterThan(0);
  });

  it("holds after N catch-ups, including a node whose title was corrected and a deleted node", async () => {
    const touched = ["parity-new"];
    for (let i = 0; i < 3; i++) {
      await commitOps([
        { opId: `pn-${i}`, kind: "add_node", node: { id: `parity-new-${i}`, type: "hypothesis", title: `parity pineapple ${i}`, body: `body ${i} quokka`, domain: "fixture" } },
        { opId: `pu-${i}`, kind: "update_node", nodeId: "sim-personal", set: { title: `corrected personal title ${i}` } },
      ]);
      touched.push(`parity-new-${i}`);
      expect((await ensureRetrievalReady(db, "default", { maxSteps: Infinity })).status).toBe("ready");
    }
    await repo.deleteNode("parity-new-0");
    expect((await ensureRetrievalReady(db, "default", { maxSteps: Infinity })).status).toBe("ready");
    expect(await parity([...touched, "sim-personal", "anchor-heavy", "hub"])).toEqual([]);
    const svc = new GraphQueryService(db);
    const r = await svc.search(ctx, { query: "corrected personal title 2", limit: 3 });
    expect(r.data.items[0]!.id).toBe("sim-personal");
    expect((await svc.search(ctx, { query: "pineapple", limit: 10 })).data.items.map((n) => n.id).sort()).toEqual(["parity-new-1", "parity-new-2"]);
  });
});

describe("AC2 writer lease and fence", () => {
  it("a writer that lost its lease writes nothing more and reports busy/lost", async () => {
    await commitOps([{ opId: "fence-n", kind: "add_node", node: { id: "fence-node", type: "hypothesis", title: "fencing kumquat", body: "x", domain: "fixture" } }]);
    await db.batch([{ sql: `UPDATE graph_search_index_state SET tokenizer_version = 't0' WHERE workspace_id = ?`, params: ["default"] }]); // forces a multi-step rebuild
    const count = async () => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM graph_search_terms WHERE workspace_id = ?`, ["default"]))!.n;
    let stolen = false;
    let afterSteal = 0;
    const outcome = await ensureRetrievalReady(db, "default", {
      maxSteps: Infinity,
      owner: "slow-writer",
      afterStep: async ({ step }) => {
        if (step === 3 && !stolen) {
          stolen = true;
          await db.batch([{ sql: `UPDATE graph_search_index_state SET lease_owner = 'thief', lease_expires_at = '2999-01-01T00:00:00.000Z' WHERE workspace_id = ?`, params: ["default"] }]);
          afterSteal = await count();
        }
      },
    }).then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    expect(stolen).toBe(true);
    // The fenced batch fails as a whole: no posting row was written after the lease was taken.
    expect(await count()).toBe(afterSteal);
    if (outcome.ok) expect(outcome.r.status).not.toBe("ready");
    const state = await db.first<{ lease_owner: string; status: string }>(`SELECT lease_owner, status FROM graph_search_index_state WHERE workspace_id = ?`, ["default"]);
    expect(state!.lease_owner).toBe("thief");
    expect(state!.status).toBe("building");
    // Queries refuse an index that is not ready rather than answering from a half-built one.
    await expect(new GraphQueryService(db).search(ctx, { query: "kumquat" })).rejects.toMatchObject({ code: "SEARCH_INDEX_UNAVAILABLE" });
    // The thief's lease expires; a new writer finishes the build and the node is found.
    await db.batch([{ sql: `UPDATE graph_search_index_state SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE workspace_id = ?`, params: ["default"] }]);
    expect((await ensureRetrievalReady(db, "default", { maxSteps: Infinity, owner: "finisher" })).status).toBe("ready");
    const found = await new GraphQueryService(db).search(ctx, { query: "kumquat" });
    expect(found.data.items.map((n) => n.id)).toContain("fence-node");
  });
});
