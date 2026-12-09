import { describe, expect, it } from "vitest";
import type { ProposalDiff } from "../src/domain/types";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { app } from "../worker/index";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

const DRIVERS: Array<[string, () => SqlDatabase]> = [
  ["NodeSqliteDatabase", () => new NodeSqliteDatabase()],
  ["D1SqlDatabase(d1Shim)", () => new D1SqlDatabase(new D1Shim().asD1Database())],
];

const OPERATIONS = [
  { opId: "a", kind: "add_node" as const, node: { id: "A", type: "question" as const, title: "A" } },
  { opId: "b", kind: "add_node" as const, node: { id: "B", type: "question" as const, title: "B" } },
];

const seqOf = (diff: ProposalDiff) => {
  if (!diff.available || diff.pending?.to.kind !== "draft") throw new Error("no pending preview");
  return diff.pending.to.reviewLogSeq!;
};

describe.each(DRIVERS)("[%s] expectedReviewSeq", (_name, makeDb) => {
  async function setup() {
    const db = makeDb();
    const repo = new SqlGraphRepository(db);
    const id = (await repo.createPatchProposal({ operations: OPERATIONS })).proposal.id;
    const seen = seqOf(await repo.getProposalDiff(id));
    // Another tab rewrites operation "a" after this one loaded the review.
    const editElsewhere = () => repo.editOperation(id, "a", { node: { title: "rewritten" }, idempotencyKey: "other-tab" });
    const state = async () => ({
      seq: seqOf(await repo.getProposalDiff(id)),
      entries: (await repo.getProposalDiff(id) as { pending?: { entries: unknown[] } }).pending?.entries.length,
      head: (await repo.getHead()).seq,
    });
    return { db, repo, id, seen, editElsewhere, state };
  }

  type Run = Awaited<ReturnType<typeof setup>>;
  const calls: Array<[string, (run: Run, expectedReviewSeq: number) => Promise<unknown>]> = [
    ["decisions accept", (r, expectedReviewSeq) => r.repo.decideOperations(r.id, { accept: ["a"], idempotencyKey: "k", expectedReviewSeq })],
    ["decisions reject", (r, expectedReviewSeq) => r.repo.decideOperations(r.id, { reject: ["a"], idempotencyKey: "k", expectedReviewSeq })],
    ["operation edit", (r, expectedReviewSeq) => r.repo.editOperation(r.id, "a", { node: { title: "mine" }, idempotencyKey: "k", expectedReviewSeq })],
    ["refresh", (r, expectedReviewSeq) => r.repo.refreshProposal(r.id, { idempotencyKey: "k", expectedReviewSeq })],
    ["accept", (r, expectedReviewSeq) => r.repo.acceptProposal(r.id, undefined, { expectedReviewSeq })],
    ["discard", (r, expectedReviewSeq) => r.repo.discardProposal(r.id, { expectedReviewSeq })],
    ["merge candidates", (r, expectedReviewSeq) => r.repo.resolveMergeCandidate(r.id, "A", "B", "keep", { expectedReviewSeq })],
  ];

  it.each(calls)("%s on an outdated view is REVIEW_CHANGED and writes nothing", async (_label, call) => {
    const run = await setup();
    await run.editElsewhere();
    const before = await run.state();

    await expect(call(run, run.seen)).rejects.toMatchObject({ code: "REVIEW_CHANGED", details: { reviewSeq: run.seen + 1 } });
    expect(await run.state()).toEqual(before);
  });

  it("a retry with the same key replays even though the review has moved on", async () => {
    const run = await setup();
    const input = { accept: ["a"], idempotencyKey: "k", expectedReviewSeq: run.seen };
    const first = await run.repo.decideOperations(run.id, input);
    await run.repo.decideOperations(run.id, { reject: ["b"], idempotencyKey: "later" });

    expect(await run.repo.decideOperations(run.id, input)).toMatchObject({ replayed: true, revision: { id: first.revision!.id } });
  });

  it("the preview never reports a review position newer than the content it shows", async () => {
    const run = await setup();
    let landed = false;
    const interrupted: SqlDatabase = {
      all: async <T,>(sql: string, params?: Parameters<SqlDatabase["all"]>[1]) => {
        const rows = await run.db.all<T>(sql, params);
        if (!landed && sql.includes("proposal_operations")) {
          landed = true;
          await run.editElsewhere();
        }
        return rows;
      },
      first: (sql, params) => run.db.first(sql, params),
      batch: (statements) => run.db.batch(statements),
    };
    const diff = await new SqlGraphRepository(interrupted).getProposalDiff(run.id);

    expect(landed).toBe(true);
    expect(seqOf(diff)).toBe(run.seen);
  });
});

describe("expectedReviewSeq over HTTP", () => {
  it("is read from the body of every review route and validated", async () => {
    const env = { DB: new D1Shim().asD1Database() } as unknown as Env;
    const send = async (path: string, body: unknown, method = "POST") => {
      const res = await app.request(
        `http://localhost/api${path}`,
        { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
        env,
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const created = await send("/patches", { idempotencyKey: "create", operations: OPERATIONS });
    const base = `/proposals/${(created.body.proposal as { id: string }).id}`;
    const stale = { idempotencyKey: "k", expectedReviewSeq: 7 };

    const routes: Array<[string, unknown, string?]> = [
      [`${base}/decisions`, { ...stale, accept: "all" }],
      [`${base}/operations/a`, { ...stale, node: { title: "x" } }, "PATCH"],
      [`${base}/refresh`, stale],
      [`${base}/accept`, { expectedReviewSeq: 7 }],
      [`${base}/discard`, { expectedReviewSeq: 7 }],
      [`${base}/merge-candidates`, { proposedNodeId: "A", existingNodeId: "B", decision: "keep", expectedReviewSeq: 7 }],
    ];
    for (const [path, body, method] of routes) {
      const res = await send(path, body, method);
      expect([path, res.status, res.body.code]).toEqual([path, 409, "REVIEW_CHANGED"]);
    }
    expect((await send(`${base}/discard`, { expectedReviewSeq: -1 })).status).toBe(400);
    expect((await send(`${base}/accept`, { expectedReviewSeq: 0 })).status).toBe(200);
  });
});
