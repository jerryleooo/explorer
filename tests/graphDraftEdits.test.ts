import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

const DRIVERS: Array<[string, () => SqlDatabase]> = [
  ["NodeSqliteDatabase", () => new NodeSqliteDatabase()],
  ["D1SqlDatabase(d1Shim)", () => new D1SqlDatabase(new D1Shim().asD1Database())],
];

describe.each(DRIVERS)("[%s] hand edits inside an open proposal keep legacy accept working (§7.3)", (_name, makeDb) => {
  async function setup(options: ConstructorParameters<typeof SqlGraphRepository>[1] = {}) {
    const db = makeDb();
    const repo = new SqlGraphRepository(db, options);
    const created = await repo.createPatchProposal({
      operations: [
        { opId: "a", kind: "add_node", node: { id: "A", type: "question", title: "A" } },
        { opId: "b", kind: "add_node", node: { id: "B", type: "question", title: "B" } },
        { opId: "e", kind: "add_edge", edge: { id: "AB", sourceId: "A", targetId: "B", type: "led_to" }, dependsOn: ["a", "b"] },
      ],
    });
    const id = created.proposal.id;
    const proposed = async () => {
      const diff = await repo.getProposalDiff(id);
      return JSON.stringify(diff.available ? diff.proposed : null);
    };
    const accepted = async () => {
      const graph = await repo.getGraph();
      return { nodes: graph.nodes.map((n) => n.title).sort(), edges: graph.edges.length };
    };
    return { db, repo, id, proposed, accepted, original: await proposed() };
  }

  const cases: Array<[string, (repo: SqlGraphRepository) => Promise<unknown>, { nodes: string[]; edges: number }]> = [
    ["a hand-added child", (r) => r.createNode({ type: "question", title: "HAND", parent: { nodeId: "A", edgeType: "led_to" } }), { nodes: ["A", "B", "HAND"], edges: 2 }],
    ["a hand-added edge", (r) => r.createEdge({ sourceId: "B", targetId: "A", type: "supports" }), { nodes: ["A", "B"], edges: 2 }],
    ["a deleted draft node", (r) => r.deleteNode("B"), { nodes: ["A"], edges: 0 }],
    ["a deleted draft edge", (r) => r.deleteEdge("AB"), { nodes: ["A", "B"], edges: 0 }],
    ["a draft merged into a draft", (r) => r.mergeNodes("B", "A"), { nodes: ["A"], edges: 0 }],
  ];

  it.each(cases)("accept-all includes exactly what is on screen after %s", async (_label, edit, expected) => {
    const run = await setup();
    await edit(run.repo);
    expect(await run.proposed()).toBe(run.original);
    await run.repo.acceptProposal(run.id);
    expect(await run.accepted()).toEqual(expected);
    expect((await run.repo.getProposal(run.id)).proposal.status).toBe("accepted");
    const head = (await run.repo.getHead()).seq;
    const snapshot = await run.repo.getGraphAt(head);
    expect({ nodes: snapshot.nodes.map((n) => n.title).sort(), edges: snapshot.edges.length }).toEqual(expected);
    expect(await run.proposed()).toBe(run.original);
  });

  it("a hand edit that lands after a decision was planned makes it a REVIEW_CONFLICT", async () => {
    let edit: (() => Promise<unknown>) | undefined;
    const run = await setup({
      beforeDecisionCommit: async () => {
        const pending = edit;
        edit = undefined;
        await pending?.();
      },
    });
    edit = () => new SqlGraphRepository(run.db).updateNode("A", { title: "renamed" });
    await expect(run.repo.decideOperations(run.id, { accept: "all", idempotencyKey: "late-edit" })).rejects.toMatchObject({ code: "REVIEW_CONFLICT" });
    await run.repo.decideOperations(run.id, { accept: "all", idempotencyKey: "late-edit" });
    const snapshot = await run.repo.getGraphAt((await run.repo.getHead()).seq);
    expect(snapshot.nodes.map((n) => n.title).sort()).toEqual(["B", "renamed"]);
  });

  it("an accepted node cannot be folded into an unapproved draft", async () => {
    const run = await setup();
    const { node } = await run.repo.createNode({ type: "question", title: "KEPT" });
    await expect(run.repo.mergeNodes(node.id, "A")).rejects.toThrow(/same proposal/);
    expect((await run.accepted()).nodes).toEqual(["KEPT"]);
  });

  it("deleting an accepted node drops other drafts' links to it without blocking their accept-all", async () => {
    const run = await setup();
    const { node } = await run.repo.createNode({ type: "question", title: "PARENT" });
    await run.repo.createEdge({ sourceId: node.id, targetId: "A", type: "led_to" });
    await run.repo.deleteNode(node.id);
    await run.repo.acceptProposal(run.id);
    expect(await run.accepted()).toEqual({ nodes: ["A", "B"], edges: 1 });
  });
});
