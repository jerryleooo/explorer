import { describe, expect, it } from "vitest";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { buildTimeline } from "./fixtures/timeline";
import { NodeSqliteDatabase } from "./nodeSqlite";

describe("AC8: persisted non-adjacent revisions", () => {
  it("coalesces net changes and keeps a merge chain that ends in deletion", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const tl = await buildTimeline(repo);
    const mid = await repo.diffRevisions(tl.r1, tl.r10);
    const keys = mid.entries.map((e) => e.entityKey);
    expect(keys.filter((key) => key === `node:${tl.ids.x}` || key === `node:${tl.ids.h}`)).toEqual([]);
    expect(mid.entries.find((e) => e.entityId === tl.ids.m1)).toMatchObject({ kind: "merged", mergedInto: tl.ids.m2 });
    expect(mid.entries.find((e) => e.entityId === tl.ids.d)?.facets.movedDomain).toEqual({ from: "Arbitrage", to: "AI" });
    expect(mid.entries.find((e) => e.entityId === tl.ids.e1)?.kind).toBe("removed");
    expect(mid.entries.find((e) => e.entityId === tl.ids.n)?.kind).toBe("removed");
    expect(mid.entries.find((e) => e.entityId === tl.ids.link)).toMatchObject({ kind: "added", facets: { betweenExisting: true } });
    expect(mid.entries.find((e) => e.entityId === tl.ids.e2)?.kind).toBe("changed");
    expect(new Set(keys).size).toBe(keys.length);

    const end = await repo.diffRevisions(tl.r1, tl.r14);
    const p = end.entries.find((e) => e.entityId === tl.ids.p);
    expect(p).toMatchObject({
      kind: "merged",
      mergedInto: tl.ids.s,
      mergeTerminal: { presentAtTo: false, removedAtSeq: tl.r14 },
    });
    expect(p?.mergeChain?.map((hop) => hop.intoId)).toEqual([tl.ids.q, tl.ids.s]);
    expect(end.entries.find((e) => e.entityId === tl.ids.s)?.kind).toBe("removed");
    expect(end.entries.find((e) => e.entityId === tl.ids.y)).toBeUndefined();
    expect(end.summary.nodesMerged).toBeGreaterThanOrEqual(2);
    expect(end.summary.nodesRemoved).toBeGreaterThanOrEqual(1);

    const at = await repo.resolveRevisionAt("2026-12-08T10:00:00.000Z");
    expect(at.available).toBe(true);
  });
});
