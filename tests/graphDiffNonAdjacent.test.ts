import { describe, expect, it } from "vitest";
import { summarizeEntries } from "../src/domain/diff";
import type { DiffEntry, GraphDiff } from "../src/domain/types";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { buildTimeline } from "./fixtures/timeline";
import { NodeSqliteDatabase } from "./nodeSqlite";

const DRIVERS: Array<[string, () => SqlDatabase]> = [
  ["NodeSqliteDatabase", () => new NodeSqliteDatabase()],
  ["D1SqlDatabase(d1Shim)", () => new D1SqlDatabase(new D1Shim().asD1Database())],
];

const kinds = (diff: GraphDiff) => Object.fromEntries(diff.entries.map((e) => [e.entityKey, e.kind]));
const entry = (diff: GraphDiff, key: string): DiffEntry => diff.entries.find((e) => e.entityKey === key)!;

describe.each(DRIVERS)("[%s] AC8: persisted non-adjacent revisions", (_name, makeDb) => {
  async function build() {
    const repo = new SqlGraphRepository(makeDb(), { now: () => new Date("2026-12-08T10:00:00.000Z") });
    return { repo, tl: await buildTimeline(repo) };
  }

  it("diff(r1, r10) holds exactly the net changes, once each", async () => {
    const { repo, tl } = await build();
    const { ids, anchors } = tl;
    const diff = await repo.diffRevisions(tl.r1, tl.r10);
    expect(kinds(diff)).toEqual({
      [`node:${ids.m1}`]: "merged",
      [`node:${ids.d}`]: "changed",
      [`node:${ids.n}`]: "removed",
      [`anchor:${anchors.n}`]: "removed",
      [`anchor:${anchors.m1}`]: "changed",
      [`edge:${ids.e1}`]: "removed",
      [`edge:${ids.link}`]: "added",
      [`edge:${ids.e2}`]: "changed",
      [`edge:${ids.m1h}`]: "changed",
    });
    expect(entry(diff, `node:${ids.m1}`)).toMatchObject({
      mergedInto: ids.m2,
      repointedEdgeChangeIds: [entry(diff, `edge:${ids.m1h}`).changeId],
      movedAnchorChangeIds: [entry(diff, `anchor:${anchors.m1}`).changeId],
    });
    expect(entry(diff, `node:${ids.d}`).facets.movedDomain).toEqual({ from: "Arbitrage", to: "AI" });
    expect(entry(diff, `edge:${ids.m1h}`).facets.endpointsChanged).toBe(true);
    expect(entry(diff, `edge:${ids.link}`).facets.betweenExisting).toBe(true);
    expect(diff.totalSummary).toEqual(summarizeEntries(diff.entries));

    // Historical values of what is gone stay resolvable from the r1 side.
    expect(entry(diff, `node:${ids.n}`).before).toMatchObject({
      title: "N",
      domain: "Arbitrage",
      anchors: expect.arrayContaining([expect.objectContaining({ anchorId: anchors.n, quote: "N quote" })]),
      provenance: expect.objectContaining({ generationType: expect.any(String) }),
      existsAtHead: false,
    });
    expect(entry(diff, `edge:${ids.e1}`).before).toMatchObject({
      source: { nodeId: ids.n, title: "N", existsAtHead: false },
      target: { nodeId: ids.h, existsAtHead: true },
    });
    const atR1 = await repo.getGraphAt(tl.r1);
    const head = await repo.getGraph();
    for (const id of [ids.n, ids.m1]) {
      expect(atR1.nodes.some((n) => n.id === id)).toBe(true);
      expect(head.nodes.some((n) => n.id === id)).toBe(false);
    }

    const adjacent: string[] = [];
    for (let seq = tl.r1; seq < tl.r10; seq++) adjacent.push(...(await repo.diffRevisions(seq, seq + 1)).entries.map((e) => e.entityKey));
    expect(adjacent.length).toBeGreaterThan(diff.entries.length);
    expect(adjacent).toContain(`node:${ids.x}`);

    for (const domain of ["Arbitrage", "AI"]) {
      const filtered = await repo.diffRevisions(tl.r1, tl.r10, { domain });
      expect(filtered.totalSummary).toEqual(diff.totalSummary);
      const found = filtered.entries.map((e) => e.changeId);
      expect(found).toEqual(expect.arrayContaining([entry(diff, `node:${ids.d}`).changeId, entry(diff, `edge:${ids.e2}`).changeId]));
      expect(diff.entries.map((e) => e.changeId)).toEqual(expect.arrayContaining(found));
    }
    const aiOnly = await repo.diffRevisions(tl.r1, tl.r10, { domain: "AI" });
    expect(aiOnly.entries.map((e) => e.entityKey).sort()).toEqual([`edge:${ids.e2}`, `node:${ids.d}`]);
    const arbitrage = await repo.diffRevisions(tl.r1, tl.r10, { domain: "Arbitrage" });
    expect(arbitrage.entries.map((e) => e.entityKey)).toContain(`anchor:${anchors.n}`);
  });

  it("keeps a merge chain that ends in deletion", async () => {
    const { repo, tl } = await build();
    const { ids, anchors } = tl;
    const end = await repo.diffRevisions(tl.r1, tl.r14);
    const terminal = entry(end, `node:${ids.s}`);
    const p = entry(end, `node:${ids.p}`);
    expect(p).toMatchObject({
      kind: "merged",
      mergedInto: ids.s,
      mergeTerminal: { entityKey: `node:${ids.s}`, presentAtTo: false, removedAtSeq: tl.r14, entryChangeId: terminal.changeId },
    });
    expect(p.mergeChain).toMatchObject([
      { fromId: ids.p, intoId: ids.q, seq: tl.r11 },
      { fromId: ids.q, intoId: ids.s, seq: tl.r13 },
    ]);
    expect(entry(end, `node:${ids.q}`)).toMatchObject({ kind: "merged", mergedInto: ids.s, mergeChain: [{ fromId: ids.q, intoId: ids.s, seq: tl.r13 }] });
    expect(terminal.kind).toBe("removed");
    expect(entry(end, `node:${ids.y}`)).toBeUndefined();

    const edge = entry(end, `edge:${ids.pk}`);
    const anchor = entry(end, `anchor:${anchors.p}`);
    expect(edge).toMatchObject({ kind: "removed", before: { source: { nodeId: ids.p } } });
    expect(anchor).toMatchObject({ kind: "removed", before: { nodeId: ids.p } });
    for (const moved of [edge, anchor]) {
      expect(moved.transitions.map((t) => (t.cause as { mergedInto?: string } | null)?.mergedInto).filter(Boolean)).toEqual([ids.q, ids.s]);
    }
    expect(p.repointedEdgeChangeIds).toContain(edge.changeId);
    expect(p.movedAnchorChangeIds).toContain(anchor.changeId);
    expect(p.mergeTerminal!.locator).toMatchObject({
      title: "S",
      domain: "AI",
      anchors: expect.arrayContaining([expect.objectContaining({ anchorId: anchors.p })]),
    });
    expect(new Set(end.entries.map((e) => e.entityKey)).size).toBe(end.entries.length);
    expect(end.totalSummary).toMatchObject({ nodesMerged: 3, nodesRemoved: 2 });

    const at13 = await repo.getGraphAt(tl.r13);
    expect(at13.nodes.some((n) => n.id === ids.s)).toBe(true);
    expect(at13.anchors.find((a) => a.id === anchors.p)?.nodeId).toBe(ids.s);
    const at14 = await repo.getGraphAt(tl.r14);
    expect(at14.nodes.some((n) => n.id === ids.s)).toBe(false);
    expect(at14.anchors.some((a) => a.id === anchors.p)).toBe(false);

    const alive = await repo.diffRevisions(tl.r1, tl.r13);
    for (const id of [ids.p, ids.q]) expect(entry(alive, `node:${id}`)).toMatchObject({ kind: "merged", mergeTerminal: { presentAtTo: true } });
    expect(entry(alive, `node:${ids.s}`).kind).toBe("changed");
  });
});

describe.each(DRIVERS)("[%s] AC8: temporal boundaries", (_name, makeDb) => {
  async function commitsAt(db: SqlDatabase, times: string[]) {
    let now = "2026-10-01T00:00:00.000Z";
    const repo = new SqlGraphRepository(db, { now: () => new Date(now) });
    await repo.getHead();
    for (const [i, time] of times.entries()) {
      now = time;
      await repo.createNode({ type: "question", title: `n${i}` });
    }
    return repo;
  }

  it("resolves week, month and custom half-open ranges, ties, empty ranges and fresh-workspace history", async () => {
    // seq 1..5; seq 2 and 3 share an instant.
    const repo = await commitsAt(makeDb(), [
      "2026-11-01T00:00:00.000Z",
      "2026-11-09T00:00:00.000Z",
      "2026-11-09T00:00:00.000Z",
      "2026-11-16T00:00:00.000Z",
      "2026-12-01T00:00:00.000Z",
    ]);
    expect(await repo.resolveTimeRange("2026-11-09T00:00:00Z", "2026-11-16T00:00:00Z")).toMatchObject({ fromSeq: 1, toSeq: 3, rule: "half-open", empty: false });
    expect(await repo.resolveTimeRange("2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z")).toMatchObject({ fromSeq: 0, toSeq: 4 });
    // An offset names the same instant as its UTC form.
    expect(await repo.resolveTimeRange("2026-11-16T08:00:00+08:00", "2026-12-02T00:00:00Z")).toMatchObject({ fromSeq: 3, toSeq: 5 });
    expect(await repo.resolveTimeRange("2026-11-20T00:00:00Z", "2026-11-25T00:00:00Z")).toMatchObject({ fromSeq: 4, toSeq: 4, empty: true });
    expect(await repo.resolveRevisionAt("2026-11-09T00:00:00Z")).toMatchObject({ available: true, seq: 3 });
    expect(await repo.resolveRevisionAt("2020-01-01T00:00:00Z")).toMatchObject({ available: true, seq: 0 });
    await expect(repo.resolveRevisionAt("2026-11-09")).rejects.toMatchObject({ code: "INVALID_TIME" });
    await expect(repo.resolveTimeRange("2026-12-01T00:00:00Z", "2026-11-01T00:00:00Z")).rejects.toMatchObject({ code: "INVALID_TIME_RANGE" });
  });

  it("refuses to invent history before the migration baseline", async () => {
    const db = makeDb();
    await db.batch([
      {
        sql: `INSERT INTO nodes (id, workspace_id, type, title, body, status, domain, source_refs, claim_origin, pinned, authorship, generation_type, provenance, approved_by_human, created_at, updated_at)
              VALUES ('old', 'default', 'question', 'Old', '', 'open', '', '[]', 'personal', 0, 'human', 'human', '{"generationType":"human"}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      },
    ]);
    const repo = await commitsAt(db, ["2026-11-01T00:00:00.000Z"]);
    const unavailable = { available: false, reason: "pre_migration_history", earliestAvailable: { seq: 0 } };
    expect(await repo.resolveRevisionAt("2026-09-01T00:00:00Z")).toMatchObject(unavailable);
    expect(await repo.resolveTimeRange("2026-09-01T00:00:00Z", "2026-12-01T00:00:00Z")).toMatchObject(unavailable);
  });
});
