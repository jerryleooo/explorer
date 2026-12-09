import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { LARGE_DOMAINS, LARGE_SUMMARY, buildLargeGraph } from "./fixtures/largeGraph";
import { NodeSqliteDatabase } from "./nodeSqlite";

const DRIVERS: Array<[string, () => { db: SqlDatabase; reload: () => SqlDatabase }]> = [
  [
    "NodeSqliteDatabase",
    () => {
      const db = new NodeSqliteDatabase();
      return { db, reload: () => db };
    },
  ],
  [
    "D1SqlDatabase(d1Shim)",
    () => {
      const shim = new D1Shim();
      return {
        db: new D1SqlDatabase(shim.asD1Database()),
        reload: () => new D1SqlDatabase(new D1Shim({ sqlite: shim.sqlite, skipMigrations: true }).asD1Database()),
      };
    },
  ],
];

describe.each(DRIVERS)("[%s] AC9: 1,200-node persisted diff", (name, makeDriver) => {
  it("is complete and identical across reload, paging, filters and layout-only moves", { timeout: 60_000 }, async () => {
    const driver = makeDriver();
    const repo = new SqlGraphRepository(driver.db);
    const { base, head, expectedIds } = await buildLargeGraph(repo);
    expect((await repo.getGraph()).nodes).toHaveLength(1204);
    await repo.ackCursor(base);

    const started = performance.now();
    const full = await repo.diffRevisions(base, head);
    const elapsed = performance.now() - started;
    console.info(`AC9 ${name}: full diff of ${full.entries.length} entries in ${elapsed.toFixed(0)} ms`);
    expect(elapsed).toBeLessThan(5_000);

    const ids = (diff: { entries: Array<{ changeId: string }> }) => diff.entries.map((e) => e.changeId);
    expect([...ids(full)].sort()).toEqual(expectedIds);
    expect(full.totalSummary).toMatchObject(LARGE_SUMMARY);
    expect(ids(await repo.diffRevisions(base, head))).toEqual(ids(full));
    expect(ids(await new SqlGraphRepository(driver.reload()).diffRevisions(base, head))).toEqual(ids(full));

    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await repo.diffRevisions(base, "head", { limit: 25, cursor });
      paged.push(...ids(page));
      cursor = page.page.nextCursor ?? undefined;
    } while (cursor);
    expect(paged).toEqual(ids(full));

    const seen = new Set<string>();
    for (const domain of LARGE_DOMAINS) {
      const filtered = await repo.diffRevisions(base, head, { domain });
      expect(filtered.totalSummary).toEqual(full.totalSummary);
      expect(ids(full)).toEqual(expect.arrayContaining(ids(filtered)));
      ids(filtered).forEach((id) => seen.add(id));
    }
    expect([...seen].sort()).toEqual(expectedIds);

    const cursorBefore = await repo.getCursor();
    for (let i = 0; i < 500; i++) await repo.updateNode(`lg-${i % 20}-${Math.floor(i / 20)}`, { x: 900_000 + i, y: -900_000, pinned: true });
    expect((await repo.getHead()).seq).toBe(head);
    expect(await repo.getCursor()).toEqual(cursorBefore);
    expect(ids(await repo.diffRevisions(base, "head"))).toEqual(ids(full));
  });

  it("keeps a page sequence pinned while new revisions arrive", { timeout: 60_000 }, async () => {
    const repo = new SqlGraphRepository(makeDriver().db);
    const { base, head, expectedIds } = await buildLargeGraph(repo);
    const first = await repo.diffRevisions(base, "head", { limit: 50 });
    await repo.createNode({ type: "question", title: "arrived between pages" });
    const second = await repo.diffRevisions(base, "head", { limit: 50, cursor: first.page.nextCursor! });
    expect(second.to).toMatchObject({ seq: head });
    expect([...first.entries, ...second.entries].map((e) => e.changeId).sort()).toEqual(expectedIds);
    await expect(repo.diffRevisions(base, "head", { cursor: "nonsense" })).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  });
});
