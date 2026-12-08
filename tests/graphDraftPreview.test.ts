import { describe, expect, it } from "vitest";
import type { DiffEntry, GraphDiff } from "../src/domain/types";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

const DRIVERS: Array<[string, () => SqlDatabase]> = [
  ["NodeSqliteDatabase", () => new NodeSqliteDatabase()],
  ["D1SqlDatabase(d1Shim)", () => new D1SqlDatabase(new D1Shim().asD1Database())],
];

describe.each(DRIVERS)("[%s] draft previews (§4.5, §6)", (_name, makeDb) => {
  async function setup() {
    const repo = new SqlGraphRepository(makeDb());
    const node = async (title: string) => (await repo.createNode({ type: "question", title })).node.id;
    const [a, b, c] = [await node("a"), await node("b"), await node("c")];
    const edge = await repo.createEdge({ sourceId: a, targetId: c, type: "led_to" });
    const diffOf = async (id: string) => {
      const diff = await repo.getProposalDiff(id);
      if (!diff.available) throw new Error("diff unavailable");
      return diff;
    };
    return { repo, a, b, c, edge, diffOf };
  }

  it("a pending or proposed merge says where the node goes, with stable ids across requests", async () => {
    const run = await setup();
    const { proposal } = await run.repo.createPatchProposal({
      operations: [{ opId: "m", kind: "merge_nodes", fromId: run.a, intoId: run.b }],
    });
    const first = await run.diffOf(proposal.id);
    const second = await run.diffOf(proposal.id);

    for (const part of [first.proposed as GraphDiff, first.pending as GraphDiff]) {
      const merged = part.entries.find((e) => e.kind === "merged") as DiffEntry;
      const repointed = part.entries.find((e) => e.entityKey === `edge:${run.edge.id}`) as DiffEntry;
      expect(merged.mergedInto).toBe(run.b);
      expect(merged.mergeChain?.map((hop) => [hop.fromId, hop.intoId])).toEqual([[run.a, run.b]]);
      expect(merged.mergeTerminal).toMatchObject({ entityKey: `node:${run.b}`, presentAtTo: true, removedAtSeq: null });
      expect(merged.repointedEdgeChangeIds).toEqual([repointed.changeId]);
    }
    expect(second.pending?.entries).toEqual(first.pending?.entries);
  });

  it("every dependent of a rejected operation is listed as blocked and previews nothing, even after the head moves", async () => {
    const run = await setup();
    const { proposal } = await run.repo.createPatchProposal({
      operations: [
        { opId: "x", kind: "add_node", node: { id: "X", type: "question", title: "x" } },
        { opId: "xe", kind: "add_edge", edge: { id: "XB", sourceId: "X", targetId: run.b, type: "led_to" }, dependsOn: ["x"] },
        { opId: "after", kind: "set_status", nodeId: run.c, status: "parked", dependsOn: ["xe"] },
      ],
    });
    await run.repo.decideOperations(proposal.id, { reject: ["x"], idempotencyKey: "reject-x" });
    const expected = [
      { opId: "xe", code: "rejected_dependency", dependencyOpIds: ["x"] },
      { opId: "after", code: "rejected_dependency", dependencyOpIds: ["xe"] },
    ];

    const current = (await run.diffOf(proposal.id)).pending as GraphDiff;
    expect(current.entries).toEqual([]);
    expect(current.blocked).toMatchObject(expected);
    expect(current.to).toMatchObject({ state: "current" });

    await run.repo.updateNode(run.b, { title: "moved on" });
    const moved = (await run.diffOf(proposal.id)).pending as GraphDiff;
    expect(moved.entries).toEqual([]);
    expect(moved.blocked).toMatchObject(expected);
  });

  it("an entry lists every operation behind it, before and after commit", async () => {
    const run = await setup();
    const { proposal } = await run.repo.createPatchProposal({
      operations: [
        { opId: "u", kind: "update_node", nodeId: run.b, set: { title: "renamed" } },
        { opId: "m", kind: "merge_nodes", fromId: run.a, intoId: run.b },
        { opId: "s", kind: "set_status", nodeId: run.c, status: "parked" },
        { opId: "f", kind: "set_frontier", nodeId: run.c, set: { potential: "high", uncertainty: null, nextAction: "look", blockedBy: null, reopenCondition: null } },
      ],
    });
    const opsOf = (part: GraphDiff | undefined, key: string) => [...(part?.entries.find((e) => e.entityKey === key)?.opIds ?? [])].sort();
    const expectAll = (part: GraphDiff | undefined) => {
      expect(opsOf(part, `node:${run.b}`)).toEqual(["m", "u"]);
      expect(opsOf(part, `frontier:${run.c}`)).toEqual(["f", "s"]);
    };

    const before = await run.diffOf(proposal.id);
    expectAll(before.pending);
    expectAll(before.proposed);

    await run.repo.decideOperations(proposal.id, { accept: "all", idempotencyKey: "all" });
    const after = await run.diffOf(proposal.id);
    expectAll(after.committed as GraphDiff);
    expectAll(after.committed?.segments[0] as unknown as GraphDiff);
  });

  it("a dependent of a stale operation is blocked_dependency", async () => {
    const run = await setup();
    const { proposal } = await run.repo.createPatchProposal({
      operations: [
        { opId: "u", kind: "update_node", nodeId: run.b, set: { title: "from input" } },
        { opId: "s", kind: "set_status", nodeId: run.c, status: "parked", dependsOn: ["u"] },
      ],
    });
    await run.repo.updateNode(run.b, { title: "by hand" });
    const pending = (await run.diffOf(proposal.id)).pending as GraphDiff;
    expect(pending.entries).toEqual([]);
    expect(pending.to).toMatchObject({ state: "conflicted" });
    expect(pending.blocked).toMatchObject([
      { opId: "u", entityId: run.b },
      { opId: "s", code: "blocked_dependency", dependencyOpIds: ["u"] },
    ]);
  });
});
