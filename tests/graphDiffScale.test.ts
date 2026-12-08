import { describe, expect, it } from "vitest";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { NodeSqliteDatabase } from "./nodeSqlite";

describe("AC9: 1200-node persisted diff identity", () => {
  it("pages, filters and ignores layout-only moves without moving the cursor", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const domains = ["Arbitrage", "AI", "Energy", "Macro", "Bio", "Climate"];
    const seedOps = [];
    for (let i = 0; i < 1200; i++) {
      seedOps.push({
        opId: `n-${i}`,
        kind: "add_node" as const,
        node: { id: `n-${i}`, type: "question" as const, title: `Node ${i}`, domain: domains[i % domains.length]!, x: i, y: i % 12 },
      });
      if (i >= 12) {
        seedOps.push({
          opId: `e-${i}`,
          kind: "add_edge" as const,
          edge: { id: `e-${i}`, sourceId: `n-${i - 12}`, targetId: `n-${i}`, type: "led_to" as const },
          dependsOn: [`n-${i - 12}`, `n-${i}`],
        });
      }
    }
    const seeded = await repo.createPatchProposal({ operations: seedOps, idempotencyKey: "scale-seed" });
    const base = await repo.decideOperations(seeded.proposal.id, { accept: "all", includeDependencies: true, idempotencyKey: "scale-seed-accept" });
    expect((await repo.getGraph()).nodes).toHaveLength(1200);
    await repo.ackCursor(base.revision!.seq);

    const expected = new Set<string>();
    for (let rev = 0; rev < 16; rev++) {
      const ops = [];
      for (let j = 0; j < 5; j++) {
        const id = rev * 5 + j;
        if (id < 40) {
          ops.push({ opId: `chg-${id}`, kind: "update_node" as const, nodeId: `n-${id * 20}`, set: { body: `change ${id}` } });
          expected.add(`node:n-${id * 20}`);
        } else if (id < 60) {
          const edgeId = `x-${id}`;
          ops.push({ opId: `edge-${id}`, kind: "add_edge" as const, edge: { id: edgeId, sourceId: `n-${id}`, targetId: `n-${id + 30}`, type: "supports" as const } });
          expected.add(`edge:${edgeId}`);
        } else if (id < 70) {
          ops.push({ opId: `move-${id}`, kind: "update_node" as const, nodeId: `n-${100 + id}`, set: { domain: "Moved" } });
          expected.add(`node:n-${100 + id}`);
        } else {
          ops.push({ opId: `title-${id}`, kind: "update_node" as const, nodeId: `n-${200 + id}`, set: { title: `Retitled ${id}` } });
          expected.add(`node:n-${200 + id}`);
        }
      }
      const created = await repo.createPatchProposal({ operations: ops, idempotencyKey: `scale-d-${rev}` });
      await repo.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: `scale-d-${rev}-accept` });
    }

    const head = await repo.getHead();
    const full = await repo.diffRevisions(base.revision!.seq, head.seq);
    expect(new Set(full.entries.map((e) => e.entityKey))).toEqual(expected);
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await repo.diffRevisions(base.revision!.seq, head.seq, { limit: 25, cursor });
      pages.push(...page.entries.map((e) => e.changeId));
      cursor = page.page.nextCursor ?? undefined;
    } while (cursor);
    expect(pages).toEqual(full.entries.map((e) => e.changeId));

    const filtered = await repo.diffRevisions(base.revision!.seq, head.seq, { domain: "Moved" });
    expect(filtered.totalSummary).toEqual(full.totalSummary);
    expect(filtered.entries.every((e) => full.entries.some((fullEntry) => fullEntry.changeId === e.changeId))).toBe(true);

    const cursorBefore = await repo.getCursor("last_seen");
    const revBefore = (await repo.getHead()).seq;
    for (let i = 0; i < 500; i++) await repo.updateNode(`n-${i}`, { x: 100000 + i, y: -100000, pinned: true });
    expect((await repo.getHead()).seq).toBe(revBefore);
    expect(await repo.getCursor("last_seen")).toEqual(cursorBefore);
    expect((await repo.diffRevisions(base.revision!.seq, head.seq)).entries.map((e) => e.changeId)).toEqual(full.entries.map((e) => e.changeId));
  });
});
