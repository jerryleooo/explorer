import { describe, expect, it } from "vitest";
import { SqlGraphRepository } from "../../src/storage/sqlGraphRepository";
import { GraphQueryService } from "../../src/retrieval/service";
import { NodeSqliteDatabase } from "../nodeSqlite";

const ctx = { workspaceId: "default", principal: { kind: "user" as const, id: "t" } };

describe("smoke", () => {
  it("indexes and searches", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const a = await repo.createNode({ type: "question", title: "Withdrawal delay causes arbitrage spread", body: "Delays widen the spread between exchanges.", domain: "arb" });
    const b = await repo.createNode({ type: "hypothesis", title: "提现延迟导致跨所价差", body: "提现延迟越长价差越大", domain: "arb", parentId: a.node.id } as never);
    await repo.ensureRetrievalReady({ maxSteps: Infinity });
    const svc = new GraphQueryService(db);
    const res = await svc.search(ctx, { query: "withdrawal delay" });
    console.log(JSON.stringify(res, null, 1).slice(0, 2500));
    expect(res.data.items[0]!.id).toBe(a.node.id);
    const zh = await svc.search(ctx, { query: "提现延迟" });
    expect(zh.data.items[0]!.id).toBe(b.node.id);
    const ctxRes = await svc.retrieveContext(ctx, { purpose: "qa", query: "withdrawal delay spread" });
    console.log(ctxRes.completeness, ctxRes.partialReasons, ctxRes.trace, ctxRes.data.pack.text.slice(0, 600));
    expect(ctxRes.data.nodes.length).toBeGreaterThan(0);
  });
});
