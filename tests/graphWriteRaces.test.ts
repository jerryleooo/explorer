import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase, SqlStatement } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

const DRIVERS: Array<[string, () => SqlDatabase]> = [
  ["NodeSqliteDatabase", () => new NodeSqliteDatabase()],
  ["D1SqlDatabase(d1Shim)", () => new D1SqlDatabase(new D1Shim().asD1Database())],
];

/** Runs `next.run` once, after a writer has done its reads and before its batch. */
function withBarrier(db: SqlDatabase) {
  const next: { run?: () => Promise<unknown> } = {};
  const gated: SqlDatabase = {
    all: (sql, params) => db.all(sql, params),
    readBatch: (statements) => db.readBatch(statements),
    first: (sql, params) => db.first(sql, params),
    readSnapshot: (statements) => db.readSnapshot(statements),
    batch: async (statements: SqlStatement[]) => {
      const run = next.run;
      next.run = undefined;
      await run?.();
      return db.batch(statements);
    },
  };
  return { gated, next };
}

describe.each(DRIVERS)("[%s] layout writes racing knowledge writes", (_name, makeDb) => {
  async function setup() {
    const { gated, next } = withBarrier(makeDb());
    const repo = new SqlGraphRepository(gated);
    const { node } = await repo.createNode({ type: "question", title: "Before", x: 1, y: 2 });
    const move = () => repo.updateNode(node.id, { x: 10, y: 20, pinned: true });
    const live = async () => {
      const { title, x, y, pinned } = (await repo.getNode(node.id))!;
      return { title, x, y, pinned };
    };
    const lastRow = async () => {
      const detail = await repo.getGraphRevision((await repo.getHead()).seq);
      return detail.changes.find((c) => c.entityType === "node" && c.entityId === node.id)!;
    };
    return { repo, next, id: node.id, move, live, lastRow };
  }
  const moved = { x: 10, y: 20, pinned: true };

  it("a title edit keeps a layout write that landed in between, in the graph and in history", async () => {
    const run = await setup();
    run.next.run = run.move;
    const returned = await run.repo.updateNode(run.id, { title: "After" });

    expect(await run.live()).toEqual({ title: "After", ...moved });
    expect(returned).toMatchObject(moved);
    const row = await run.lastRow();
    expect(row.before).toMatchObject({ title: "Before", ...moved });
    expect(row.after).toMatchObject({ title: "After", ...moved });
  });

  it("a layout write keeps a title edit that landed in between, even if it repeats the old title", async () => {
    const run = await setup();
    run.next.run = () => run.repo.updateNode(run.id, { title: "After" });
    await run.repo.updateNode(run.id, { title: "Before", ...moved });

    expect(await run.live()).toEqual({ title: "After", ...moved });
    expect((await run.repo.getHead()).seq).toBe(2);
  });

  it("a mixed edit loses to a layout write that landed in between, with no partial write", async () => {
    const run = await setup();
    run.next.run = run.move;
    await expect(run.repo.updateNode(run.id, { title: "After", x: 30, y: 40 })).rejects.toMatchObject({ code: "STALE_LAYOUT" });

    expect(await run.live()).toEqual({ title: "Before", ...moved });
    expect((await run.repo.getHead()).seq).toBe(1);
  });

  it("a mixed edit records the layout it replaced and the layout it set", async () => {
    const run = await setup();
    await run.repo.updateNode(run.id, { title: "After", x: 30, y: 40 });

    const row = await run.lastRow();
    expect(row.before).toMatchObject({ title: "Before", x: 1, y: 2, pinned: false });
    expect(row.after).toMatchObject({ title: "After", x: 30, y: 40, pinned: false });
  });

  it.each(["delete", "accept"] as const)("%s records the layout as it was inside the commit", async (action) => {
    const run = await setup();
    let write: () => Promise<unknown>;
    if (action === "delete") {
      write = () => run.repo.deleteNode(run.id);
    } else {
      const { proposal } = await run.repo.createPatchProposal({
        operations: [{ opId: "u", kind: "update_node", nodeId: run.id, set: { title: "After" } }],
      });
      write = () => run.repo.decideOperations(proposal.id, { accept: "all", idempotencyKey: "k" });
    }
    run.next.run = run.move;
    await write();

    expect((await run.lastRow()).before).toMatchObject(moved);
  });
});

describe.each(DRIVERS)("[%s] operations with no effect create no revision (§4.1)", (_name, makeDb) => {
  async function setup(options: ConstructorParameters<typeof SqlGraphRepository>[1] = {}) {
    const repo = new SqlGraphRepository(makeDb(), options);
    const a = (await repo.createNode({ type: "question", title: "Before" })).node.id;
    const b = (await repo.createNode({ type: "question", title: "b" })).node.id;
    const edge = (await repo.createEdge({ sourceId: a, targetId: b, type: "led_to" })).id;
    await repo.setFrontier(b, { potential: "high", nextAction: "look" });
    const head = async () => (await repo.getHead()).seq;
    const statuses = async (id: string) => {
      const diff = await repo.getProposalDiff(id);
      if (!diff.available) throw new Error("diff unavailable");
      return { proposal: (await repo.getProposal(id)).proposal.status, committed: diff.committed?.entries.length };
    };
    return { repo, a, b, edge, head, statuses };
  }

  it("a patch that only repeats current values is a no_change input", async () => {
    const run = await setup();
    const before = await run.head();
    const result = await run.repo.createPatchProposal({
      operations: [
        { kind: "update_node", nodeId: run.a, set: { title: "Before" } },
        { kind: "set_status", nodeId: run.a, status: "open" },
        { kind: "update_edge", edgeId: run.edge, set: { type: "led_to" } },
        { kind: "set_frontier", nodeId: run.b, set: { potential: "high", uncertainty: null, nextAction: "look", blockedBy: null, reopenCondition: null } },
      ],
    });

    expect(result.proposal.status).toBe("no_change");
    expect(result.operations).toEqual([]);
    expect(result.preview.entries).toEqual([]);
    expect(await run.head()).toBe(before);
  });

  it("only the effective part of a mixed patch is committed", async () => {
    const run = await setup();
    const untouched = (await run.repo.getNode(run.a))!;
    const { proposal } = await run.repo.createPatchProposal({
      operations: [
        { opId: "same", kind: "update_node", nodeId: run.a, set: { title: "Before" } },
        { opId: "real", kind: "update_node", nodeId: run.b, set: { title: "B2" } },
      ],
    });
    const done = await run.repo.decideOperations(proposal.id, { accept: "all", idempotencyKey: "k" });
    const detail = await run.repo.getGraphRevision(done.revision!.seq);

    expect(detail.changes.map((c) => c.entityId)).toEqual([run.b]);
    expect((await run.repo.getNode(run.a))!.updatedAt).toBe(untouched.updatedAt);
    expect(done.proposal.status).toBe("accepted");
  });

  async function becameNoOp(run: Awaited<ReturnType<typeof setup>>) {
    const { proposal } = await run.repo.createPatchProposal({
      operations: [{ opId: "u", kind: "update_node", nodeId: run.a, set: { title: "After" } }],
    });
    await run.repo.updateNode(run.a, { title: "After" });
    await run.repo.refreshProposal(proposal.id, { idempotencyKey: "refresh" });
    return proposal.id;
  }

  it("approving a change the graph already has records the review without a revision, and replays", async () => {
    const run = await setup();
    const id = await becameNoOp(run);
    const before = await run.head();
    const input = { accept: ["u"], idempotencyKey: "accept" };

    const done = await run.repo.decideOperations(id, input);
    expect(done).toMatchObject({ revision: null, replayed: false, proposal: { status: "accepted" } });
    expect(await run.head()).toBe(before);
    expect(await run.statuses(id)).toEqual({ proposal: "accepted", committed: 0 });
    expect(await run.repo.decideOperations(id, input)).toMatchObject({ revision: null, replayed: true });
  });

  it("a head that moves while a no-effect approval is in flight is HEAD_MOVED and writes nothing", async () => {
    let race: (() => Promise<unknown>) | undefined;
    const run = await setup({ beforeDecisionCommit: async () => race?.() as Promise<void> });
    const id = await becameNoOp(run);
    race = () => run.repo.updateNode(run.a, { title: "Elsewhere" });

    await expect(run.repo.decideOperations(id, { accept: ["u"], idempotencyKey: "accept" })).rejects.toMatchObject({ code: "HEAD_MOVED" });
    expect(await run.statuses(id)).toEqual({ proposal: "open", committed: 0 });
  });
});
