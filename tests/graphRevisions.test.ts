import { describe, expect, it } from "vitest";
import { ConflictError, UnprocessableError } from "../src/domain/repository";
import { conflictingClaimToPatchOps } from "../src/import/extractionToPatch";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase, SqlStatement, SqlValue } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { D1Shim } from "./d1Shim";
import { buildInputBPatch, seedGraphA } from "./fixtures/graphA";
import { NodeSqliteDatabase } from "./nodeSqlite";

interface DriverFactory {
  name: string;
  create(): {
    db: SqlDatabase;
    /** Creates a second repository pointing at the SAME underlying database (simulates reload / concurrency). */
    reopen(): SqlGraphRepository;
    /** Raw SQL query helper for direct table assertions (e.g. orphan checks, row counts). */
    queryAll<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
    /** Sets fault injection for the N-th (1-based) statement of the next batch(). */
    setFailAt(n: number | null): void;
    /** Installs a beforeBatch hook for concurrency barrier testing. */
    setBeforeBatch(fn: ((statements?: SqlStatement[]) => Promise<void>) | undefined): void;
    /** Last batch statement count. */
    getLastBatchSize(): number;
  };
}

class InstrumentableNodeSqlite implements SqlDatabase {
  readonly inner = new NodeSqliteDatabase();
  failAt: number | null = null;
  beforeBatch?: (statements?: SqlStatement[]) => Promise<void>;
  lastBatchSize = 0;

  all<T>(sql: string, params?: SqlValue[]): Promise<T[]> {
    return this.inner.all<T>(sql, params);
  }
  first<T>(sql: string, params?: SqlValue[]): Promise<T | null> {
    return this.inner.first<T>(sql, params);
  }
  async batch(statements: SqlStatement[]): Promise<void> {
    this.lastBatchSize = statements.length;
    if (this.beforeBatch) await this.beforeBatch(statements);
    const failAt = this.failAt;
    this.inner.db.exec("BEGIN");
    try {
      for (let i = 0; i < statements.length; i++) {
        if (failAt != null && i + 1 === failAt) {
          throw new Error(`INJECTED_WRITE_FAILURE at statement ${i + 1}`);
        }
        const s = statements[i]!;
        this.inner.db.prepare(s.sql).run(...(s.params ?? []));
      }
      this.inner.db.exec("COMMIT");
    } catch (err) {
      this.inner.db.exec("ROLLBACK");
      throw err;
    }
  }
}

const DRIVERS: DriverFactory[] = [
  {
    name: "NodeSqliteDatabase",
    create() {
      const db = new InstrumentableNodeSqlite();
      return {
        db,
        reopen: () => new SqlGraphRepository(db, { now: () => new Date("2026-12-08T12:00:00.000Z") }),
        queryAll: <T,>(sql: string, params?: SqlValue[]) => db.all<T>(sql, params),
        setFailAt: (n) => {
          db.failAt = n;
        },
        setBeforeBatch: (fn) => {
          db.beforeBatch = fn;
        },
        getLastBatchSize: () => db.lastBatchSize,
      };
    },
  },
  {
    name: "D1SqlDatabase(d1Shim)",
    create() {
      const shim = new D1Shim();
      const db = new D1SqlDatabase(shim.asD1Database());
      return {
        db,
        reopen: () => new SqlGraphRepository(new D1SqlDatabase(new D1Shim({ sqlite: shim.sqlite, skipMigrations: true }).asD1Database()), { now: () => new Date("2026-12-08T12:00:00.000Z") }),
        queryAll: <T,>(sql: string, params?: SqlValue[]) => db.all<T>(sql, params),
        setFailAt: (n) => {
          shim.failAtStatementIndex = n;
        },
        setBeforeBatch: (fn) => {
          shim.beforeBatch = fn;
        },
        getLastBatchSize: () => shim.lastBatchStatementCount,
      };
    },
  },
];

for (const driver of DRIVERS) {
  describe(`[${driver.name}] Versioned Graph Diff`, () => {
    describe("AC1: preview semantic changes without mutating accepted Graph A", () => {
      it("AC1: stores base_revision_seq, produces exact preview summary and field-level diff, and leaves accepted Graph A byte-identical", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);

        const graphBefore = await repo.getGraph();
        const headBefore = await repo.getHead();
        const revListBefore = await repo.listGraphRevisions();

        const created = await repo.createPatchProposal(buildInputBPatch(seed));
        expect(created.proposal.baseRevisionSeq).toBe(seed.headSeq);
        expect(created.proposal.status).toBe("open");

        const propDiff = await repo.getProposalDiff(created.proposal.id);
        expect(propDiff.available).toBe(true);
        if (!propDiff.available) return;

        expect(propDiff.preview.summary).toMatchObject({
          nodesAdded: 1,
          nodesChanged: 1,
          nodesRemoved: 0,
          nodesMerged: 0,
          edgesAdded: 2,
          linksBetweenExisting: 1,
          edgesChanged: 0,
          edgesRemoved: 0,
          frontierOpened: 0,
          frontierReopened: 1,
          frontierResolved: 0,
          frontierChanged: 0,
          sourcesAttached: 1,
        });

        const hChange = propDiff.preview.entries.find((e) => e.kind === "changed" && e.entityType === "node" && e.entityId === seed.h.id);
        expect(hChange).toBeDefined();
        expect(hChange?.fields).toEqual(
          expect.arrayContaining([
            { field: "body", before: seed.h.body, after: "Updated packaging bottleneck thesis with Q2 capacity figures" },
            { field: "confidence", before: null, after: 0.82 },
          ]),
        );
        expect(hChange?.changeId).toMatch(new RegExp(`^node:${seed.h.id}@r\\d+\\.\\.d`));

        // Accepted Graph A, head, and revision count MUST be byte-identical before approval
        expect(await repo.getGraph()).toEqual(graphBefore);
        expect(await repo.getHead()).toEqual(headBefore);
        expect(await repo.listGraphRevisions()).toEqual(revListBefore);
      });
    });

    describe("AC2: selective acceptance with dependency checks, stable IDs, attribution, and reload", () => {
      it("AC2: enforces DEPENDENCY_REQUIRED, commits selected ops atomically, preserves stable IDs/attribution/anchors, rejects cleanly, and matches on reload", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);
        const created = await repo.createPatchProposal(buildInputBPatch(seed, "stable-e2", "stable-e2-h", "stable-q-e1"));

        // Accepting add_edge E2->H without add_node E2 -> 422 DEPENDENCY_REQUIRED
        await expect(
          repo.decideOperations(created.proposal.id, { accept: ["op-edge-e2-h"], idempotencyKey: "k-fail" }),
        ).rejects.toSatisfy((err: unknown) => err instanceof UnprocessableError && err.code === "DEPENDENCY_REQUIRED");

        // Accept {E2->H (with includeDependencies -> pulls in E2), H update} and reject {Q->E1}
        const decision = await repo.decideOperations(created.proposal.id, {
          accept: ["op-edge-e2-h", "op-update-h"],
          reject: ["op-edge-q-e1"],
          includeDependencies: true,
          idempotencyKey: "k-ac2-1",
        });

        expect(decision.revision).not.toBeNull();
        expect(decision.revision!.seq).toBe(seed.headSeq + 1);
        expect(decision.includedDependencies).toEqual(["op-add-e2"]);

        const acceptedGraph = await repo.getGraph();
        const e2 = acceptedGraph.nodes.find((n) => n.id === "stable-e2")!;
        expect(e2).toBeDefined();
        expect(e2.authorship).toBe("ai");
        expect(e2.provenance.generationType).toBe("ai_extracted");
        expect(e2.claimAttribution).toEqual({ origin: "external", speaker: "Supply Chain Report", evidence: "Q2 update" });
        expect(e2.provenance.anchor?.quote).toContain("TSMC raised 2027 CoWoS capacity target by 20%");
        expect(e2.approvedByHuman).toBe(true);
        expect(e2.approvedAt).toBe("2026-12-08T10:00:00.000Z");

        expect(acceptedGraph.edges.find((e) => e.id === "stable-e2-h")).toBeDefined();
        expect(acceptedGraph.edges.find((e) => e.id === "stable-q-e1")).toBeUndefined();

        const view = await repo.getProposal(created.proposal.id);
        expect(view.operations.find((o) => o.id === "op-edge-q-e1")?.status).toBe("rejected");

        const committedDiff = await repo.diffRevisions(seed.headSeq, decision.revision!.seq);
        expect(committedDiff.summary).toMatchObject({
          nodesAdded: 1,
          edgesAdded: 1,
          linksBetweenExisting: 0,
          nodesChanged: 1,
        });

        // Reload via a brand new repository instance on the same DB
        const reloaded = ctx.reopen();
        expect(await reloaded.getGraph()).toEqual(acceptedGraph);
        expect(await reloaded.getHead()).toEqual(await repo.getHead());
        expect(await reloaded.diffRevisions(seed.headSeq, decision.revision!.seq)).toEqual(committedDiff);
      });
    });

    describe("AC3: no-op reimport, attach_source deduplication, and conflicting external claim protection", () => {
      it("AC3: identical reimport yields no_change + source reuse; extra evidence attaches without duplicating claim; external update on personal H returns 422 while adapter adds contradicts node", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);

        const doc = "> Analyst (SemiAnalysis): Evidence: HBM3e packaging yield reached 85% in Q2";
        const p1 = await importSource(repo, new HeuristicExtractor(), {
          kind: "markdown",
          origin: "external",
          name: "yield-v1.md",
          content: doc,
          domain: "Semiconductors",
        });
        expect(p1.status).toBe("open");
        await repo.acceptProposal(p1.id);
        const headAfterFirst = (await repo.getHead()).seq;
        const sourceCountBefore = (await repo.listSources()).length;
        const nodeCountBefore = (await repo.getGraph()).nodes.length;

        // Identical reimport -> status = no_change, 0 ops, no new revision, no new source row
        const p2 = await importSource(repo, new HeuristicExtractor(), {
          kind: "markdown",
          origin: "external",
          name: "yield-v1-copy.md",
          content: doc,
          domain: "Semiconductors",
        });
        expect(p2.status).toBe("no_change");
        expect(p2.operationCount).toBe(0);
        expect((await repo.getHead()).seq).toBe(headAfterFirst);
        expect((await repo.listSources()).length).toBe(sourceCountBefore);

        // Same claim from a NEW source -> single attach_source op, node count unchanged after accept
        const p3 = await importSource(repo, new HeuristicExtractor(), {
          kind: "markdown",
          origin: "external",
          name: "yield-v2.md",
          content: "> Analyst (SemiAnalysis): Evidence: HBM3e packaging yield reached 85% in Q2\nSome extra context line.",
          domain: "Semiconductors",
        });
        expect(p3.status).toBe("open");
        const v3 = await repo.getProposal(p3.id);
        expect(v3.operations).toHaveLength(1);
        expect(v3.operations[0]!.op.kind).toBe("attach_source");
        await repo.acceptProposal(p3.id);
        expect((await repo.getGraph()).nodes.length).toBe(nodeCountBefore);
        const anchors = await ctx.queryAll<{ id: string }>(`SELECT id FROM node_source_anchors`);
        expect(anchors.length).toBeGreaterThanOrEqual(1);

        // External patch trying to update personal H -> 422 CONFLICTING_CLAIM_ORIGIN
        await expect(
          repo.createPatchProposal({
            producingClaimOrigin: "external",
            operations: [
              {
                kind: "update_node",
                nodeId: seed.h.id,
                set: { body: "External report overrides personal thesis" },
              },
            ],
          }),
        ).rejects.toSatisfy((err: unknown) => err instanceof UnprocessableError && err.code === "INVALID_PATCH");

        // Adapter expresses conflicting external claim as separate add_node + contradicts edge
        let idCounter = 0;
        const conflictOps = conflictingClaimToPatchOps(
          seed.h.id,
          {
            type: "evidence",
            title: "CoWoS capacity is no longer the primary bottleneck",
            body: "Alternative channel view",
            domain: "Semiconductors",
            claimAttribution: { origin: "external", speaker: "CounterAnalyst", evidence: "Channel check" },
            relation: "contradicts",
          },
          () => `conflict-${++idCounter}`,
        );
        const conflictProp = await repo.createPatchProposal({
          producingClaimOrigin: "external",
          operations: conflictOps,
        });
        await repo.decideOperations(conflictProp.proposal.id, { accept: "all", idempotencyKey: "k-conflict-claim" });

        const hAfter = (await repo.getNode(seed.h.id))!;
        expect(hAfter.title).toBe(seed.h.title);
        expect(hAfter.body).toBe(seed.h.body);
        expect(hAfter.claimAttribution).toEqual(seed.h.claimAttribution);
        const graphNow = await repo.getGraph();
        expect(graphNow.edges.some((e) => e.targetId === seed.h.id && e.type === "contradicts")).toBe(true);
      });
    });

    describe("AC4: delete/merge/retype/remove retain historical values, no orphans, visual-only excluded, edit-then-revert coalesced", () => {
      it("AC4: verifies patch + manual removals/merges/retypes, zero orphan edges, layout-only no-ops, and edit-then-revert coalescing", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);
        const startSeq = seed.headSeq;

        // Visual-only move/pin creates NO revision and empty diff
        await repo.updateNode(seed.h.id, { x: 800, y: 600, pinned: true });
        expect((await repo.getHead()).seq).toBe(startSeq);
        expect((await repo.diffRevisions(startSeq, "head")).entries).toEqual([]);

        // Edit-then-revert across two revisions -> composed diff drops entity
        await repo.updateNode(seed.q.id, { title: "Temp title" });
        await repo.updateNode(seed.q.id, { title: seed.q.title });
        const revertDiff = await repo.diffRevisions(startSeq, "head");
        expect(revertDiff.entries).toEqual([]);

        // Retype edge via patch, merge E1 into H via patch, remove R via manual
        const seqBeforeMutations = (await repo.getHead()).seq;
        const mutPatch = await repo.createPatchProposal({
          operations: [
            { opId: "op-retype", kind: "update_edge", edgeId: seed.edgeQH.id, set: { type: "derived_from" } },
            { opId: "op-merge", kind: "merge_nodes", fromId: seed.e1.id, intoId: seed.h.id },
          ],
        });
        await repo.decideOperations(mutPatch.proposal.id, { accept: "all", idempotencyKey: "k-ac4-mut" });
        await repo.deleteNode(seed.r.id);

        const diff = await repo.diffRevisions(seqBeforeMutations, "head");
        const retyped = diff.entries.find((e) => e.kind === "changed" && e.entityType === "edge" && e.entityId === seed.edgeQH.id);
        expect(retyped).toBeDefined();

        const merged = diff.entries.find((e) => e.kind === "merged" && e.entityType === "node" && e.entityId === seed.e1.id);
        expect(merged).toBeDefined();
        expect(merged?.before && "title" in merged.before && merged.before.title).toBe(seed.e1.title);
        expect(merged?.before && "claimAttribution" in merged.before && merged.before.claimAttribution.origin).toBe("external");
        expect(merged?.before && "position" in merged.before && merged.before.position?.x).toBe(540);
        expect(diff.entries.some((e) => e.entityType === "edge" && e.entityId === seed.edgeE1H.id && (e.kind === "removed" || e.facets.endpointsChanged))).toBe(true);

        const removed = diff.entries.find((e) => e.kind === "removed" && e.entityType === "node" && e.entityId === seed.r.id);
        expect(removed).toBeDefined();
        expect(removed?.before && "title" in removed.before && removed.before.title).toBe(seed.r.title);
        expect(removed?.before && "position" in removed.before && removed.before.position?.x).toBe(320);

        // Direct SQL check: zero orphan edges
        const orphans = await ctx.queryAll<{ id: string }>(
          `SELECT e.id FROM edges e
           LEFT JOIN nodes s ON s.id = e.source_node_id
           LEFT JOIN nodes t ON t.id = e.target_node_id
           WHERE e.proposal_id IS NULL AND (s.id IS NULL OR t.id IS NULL)`,
        );
        expect(orphans).toEqual([]);
      });
    });

    describe("AC5: concurrency, conflict detection, rebase, idempotency, and fault injection", () => {
      it("AC5: handles overlapping stale conflicts + refresh + re-accept, non-overlapping rebase, barrier HEAD_MOVED, idempotent replay, and N-th statement rollback", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);

        // (a) Two drafts P1, P2 on same base both update H
        const p1 = await repo.createPatchProposal({
          operations: [{ opId: "p1-h", kind: "update_node", nodeId: seed.h.id, set: { body: "P1 body" } }],
        });
        const p2 = await repo.createPatchProposal({
          operations: [{ opId: "p2-h", kind: "update_node", nodeId: seed.h.id, set: { body: "P2 body" } }],
        });
        // (b) Non-overlapping P3 on same base updates Q
        const p3 = await repo.createPatchProposal({
          operations: [{ opId: "p3-q", kind: "update_node", nodeId: seed.q.id, set: { body: "P3 body on Q" } }],
        });

        const r1 = await repo.decideOperations(p1.proposal.id, { accept: "all", idempotencyKey: "k-p1" });
        expect(r1.revision!.seq).toBe(seed.headSeq + 1);

        // P2 -> 409 STALE_CONFLICT naming H and changedInSeq
        await expect(
          repo.decideOperations(p2.proposal.id, { accept: "all", idempotencyKey: "k-p2-conflict" }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ConflictError &&
            err.code === "STALE_CONFLICT" &&
            Array.isArray(err.details?.conflicts) &&
            (err.details.conflicts as Array<{ entityId: string; changedInSeq: number }>).some(
              (c) => c.entityId === seed.h.id && c.changedInSeq === r1.revision!.seq,
            ),
        );

        // Refresh P2 -> op marked conflict; explicit re-accept commits in order
        const refreshed = await repo.refreshProposal(p2.proposal.id);
        expect(refreshed.conflicts).toHaveLength(1);
        expect(refreshed.operations[0]!.status).toBe("conflict");
        const r2 = await repo.decideOperations(p2.proposal.id, { accept: ["p2-h"], idempotencyKey: "k-p2-ok" });
        expect(r2.revision!.seq).toBe(r1.revision!.seq + 1);
        expect((await repo.getNode(seed.h.id))!.body).toBe("P2 body");

        // (b) Non-overlapping P3 commits with rebased: true
        const r3 = await repo.decideOperations(p3.proposal.id, { accept: "all", idempotencyKey: "k-p3" });
        expect(r3.rebased).toBe(true);
        expect(r3.revision!.reviewBaseSeq).toBe(seed.headSeq);
        expect(r3.revision!.parentSeq).toBe(r2.revision!.seq);

        // (d) Idempotent retry with same idempotencyKey -> replayed: true, revision count unchanged
        const revCountBeforeReplay = (await repo.listGraphRevisions()).length;
        const replay = await repo.decideOperations(p3.proposal.id, { accept: "all", idempotencyKey: "k-p3" });
        expect(replay.replayed).toBe(true);
        expect(replay.revision!.id).toBe(r3.revision!.id);
        expect((await repo.listGraphRevisions()).length).toBe(revCountBeforeReplay);

        // (c) Concurrency barrier: interleave two accepts after read phase -> 1 succeeds, 1 gets 409 HEAD_MOVED
        const pa = await repo.createPatchProposal({
          operations: [{ opId: "pa-1", kind: "add_node", node: { type: "finding", title: "Concurrent A" } }],
        });
        const pb = await repo.createPatchProposal({
          operations: [{ opId: "pb-1", kind: "add_node", node: { type: "finding", title: "Concurrent B" } }],
        });
        let arrived = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        ctx.setBeforeBatch(async () => {
          arrived++;
          if (arrived === 2) release();
          await gate;
        });
        const [resA, resB] = await Promise.allSettled([
          repo.decideOperations(pa.proposal.id, { accept: "all", idempotencyKey: "k-conc-a" }),
          repo.decideOperations(pb.proposal.id, { accept: "all", idempotencyKey: "k-conc-b" }),
        ]);
        ctx.setBeforeBatch(undefined);

        const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
        const rejected = [resA, resB].filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect((rejected[0] as PromiseRejectedResult).reason).toSatisfy(
          (err: unknown) => err instanceof ConflictError && err.code === "HEAD_MOVED",
        );

        // (e) Fault injection: fail on the N-th batch statement for every N, verify full rollback, then succeed cleanly
        const pf = await repo.createPatchProposal({
          operations: [
            { opId: "pf-n", kind: "add_node", node: { id: "pf-node", type: "evidence", title: "Fault-test node" } },
            { opId: "pf-e", kind: "add_edge", edge: { id: "pf-edge", sourceId: "pf-node", targetId: seed.h.id, type: "supports" }, dependsOn: ["pf-n"] },
          ],
        });
        const snapshotCounts = async () => ({
          revs: (await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM graph_revisions`))[0]!.c,
          changes: (await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM graph_revision_changes`))[0]!.c,
          acceptedOps: (await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM proposal_operations WHERE status = 'accepted'`))[0]!.c,
          acceptedNodes: (await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM nodes WHERE proposal_id IS NULL`))[0]!.c,
          events: (await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM session_events`))[0]!.c,
        });
        const baselineCounts = await snapshotCounts();

        // Discover batch size by failing on statement 1 first, then sweep N = 1..batchSize
        ctx.setFailAt(1);
        await expect(repo.decideOperations(pf.proposal.id, { accept: "all", idempotencyKey: "k-fault" })).rejects.toThrow(/INJECTED_WRITE_FAILURE/);
        expect(await snapshotCounts()).toEqual(baselineCounts);
        const batchSize = ctx.getLastBatchSize();
        expect(batchSize).toBeGreaterThan(3);

        for (let n = 2; n <= batchSize; n++) {
          ctx.setFailAt(n);
          await expect(repo.decideOperations(pf.proposal.id, { accept: "all", idempotencyKey: "k-fault" })).rejects.toThrow(/INJECTED_WRITE_FAILURE/);
          expect(await snapshotCounts()).toEqual(baselineCounts);
        }

        // Clear fault injection -> retry succeeds once cleanly
        ctx.setFailAt(null);
        const recovered = await repo.decideOperations(pf.proposal.id, { accept: "all", idempotencyKey: "k-fault" });
        expect(recovered.revision).not.toBeNull();
        expect((await snapshotCounts()).revs).toBe(baselineCounts.revs + 1);
      });

      it("AC5: accept versus reject of the same op yields one review row and REVIEW_CONFLICT", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);
        const created = await repo.createPatchProposal({
          operations: [{ opId: "race-op", kind: "update_node", nodeId: seed.h.id, set: { body: "race" } }],
        });
        let arrived = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        ctx.setBeforeBatch(async () => {
          arrived++;
          if (arrived === 2) release();
          await gate;
        });
        const [accepted, rejected] = await Promise.allSettled([
          repo.decideOperations(created.proposal.id, { accept: ["race-op"], idempotencyKey: "race-accept" }),
          repo.decideOperations(created.proposal.id, { reject: ["race-op"], idempotencyKey: "race-reject" }),
        ]);
        ctx.setBeforeBatch(undefined);
        const outcomes = [accepted, rejected];
        expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
        const loser = outcomes.find((item) => item.status === "rejected") as PromiseRejectedResult;
        expect(loser.reason).toSatisfy((err: unknown) => err instanceof ConflictError && err.code === "REVIEW_CONFLICT" && Array.isArray((err as ConflictError).details?.operations));
        const rows = await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM proposal_review_log WHERE proposal_id = ?`, [created.proposal.id]);
        expect(rows[0]!.c).toBe(1);
        const op = await ctx.queryAll<{ status: string }>(`SELECT status FROM proposal_operations WHERE id = ?`, ["race-op"]);
        expect(["accepted", "rejected"]).toContain(op[0]!.status);
      });

      it.each(["accept", "reject"] as const)("AC5: %s wins the same slot and the loser is REVIEW_CONFLICT", async (winner) => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);
        const created = await repo.createPatchProposal({
          operations: [{ opId: `ord-${winner}`, kind: "update_node", nodeId: seed.h.id, set: { title: "After" } }],
        });
        const titleBefore = seed.h.title;
        let seen = 0;
        let releaseAccept!: () => void;
        let releaseReject!: () => void;
        const acceptGate = new Promise<void>((resolve) => { releaseAccept = resolve; });
        const rejectGate = new Promise<void>((resolve) => { releaseReject = resolve; });
        ctx.setBeforeBatch(async (statements) => {
          const kind = (statements ?? []).some((s) => s.sql.includes("INSERT INTO graph_revisions")) ? "accept" : "reject";
          seen++;
          if (seen === 2) {
            const releaseWinner = winner === "accept" ? releaseAccept : releaseReject;
            const releaseLoser = winner === "accept" ? releaseReject : releaseAccept;
            releaseWinner();
            setImmediate(releaseLoser);
          }
          await (kind === "accept" ? acceptGate : rejectGate);
        });
        const [accepted, rejected] = await Promise.allSettled([
          repo.decideOperations(created.proposal.id, { accept: [`ord-${winner}`], idempotencyKey: `ord-accept-${winner}` }),
          repo.decideOperations(created.proposal.id, { reject: [`ord-${winner}`], idempotencyKey: `ord-reject-${winner}` }),
        ]);
        ctx.setBeforeBatch(undefined);
        const loser = [accepted, rejected].find((item) => item.status === "rejected") as PromiseRejectedResult;
        const expectedStatus = winner === "accept" ? "accepted" : "rejected";
        expect(loser.reason).toMatchObject({
          code: "REVIEW_CONFLICT",
          details: { operations: expect.arrayContaining([{ opId: `ord-${winner}`, status: expectedStatus }]) },
        });
        const op = await ctx.queryAll<{ status: string }>(`SELECT status FROM proposal_operations WHERE id = ?`, [`ord-${winner}`]);
        expect(op[0]!.status).toBe(expectedStatus);
        const title = await ctx.queryAll<{ title: string }>(`SELECT title FROM nodes WHERE id = ?`, [seed.h.id]);
        expect(title[0]!.title).toBe(winner === "accept" ? "After" : titleBefore);
      });

      it("AC5: reject committed after pending was observed does not apply the stale accept", async () => {
        const ctx = driver.create();
        let proposalId = "";
        let armed = false;
        const repo = new SqlGraphRepository(ctx.db, {
          now: () => new Date("2026-12-08T10:00:00.000Z"),
          beforeDecisionCommit: async () => {
            if (!armed) return;
            const other = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
            await other.decideOperations(proposalId, { reject: ["stale-op"], idempotencyKey: "stale-reject" });
          },
        });
        const seed = await seedGraphA(repo);
        const created = await repo.createPatchProposal({
          operations: [{ opId: "stale-op", kind: "update_node", nodeId: seed.h.id, set: { title: "After" } }],
        });
        proposalId = created.proposal.id;
        armed = true;
        const headBefore = await ctx.queryAll<{ seq: number }>(`SELECT MAX(seq) AS seq FROM graph_revisions`);
        await expect(repo.decideOperations(created.proposal.id, { accept: ["stale-op"], idempotencyKey: "stale-accept" })).
          rejects.toMatchObject({
            code: "REVIEW_CONFLICT",
            details: { operations: expect.arrayContaining([{ opId: "stale-op", status: "rejected" }]) },
          });
        const op = await ctx.queryAll<{ status: string }>(`SELECT status FROM proposal_operations WHERE id = ?`, ["stale-op"]);
        expect(op[0]!.status).toBe("rejected");
        const title = await ctx.queryAll<{ title: string }>(`SELECT title FROM nodes WHERE id = ?`, [seed.h.id]);
        expect(title[0]!.title).toBe(seed.h.title);
        const logs = await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM proposal_review_log WHERE proposal_id = ?`, [created.proposal.id]);
        expect(logs[0]!.c).toBe(1);
        const headAfter = await ctx.queryAll<{ seq: number }>(`SELECT MAX(seq) AS seq FROM graph_revisions`);
        expect(headAfter[0]!.seq).toBe(headBefore[0]!.seq);
        const proposal = await ctx.queryAll<{ status: string }>(`SELECT status FROM proposals WHERE id = ?`, [created.proposal.id]);
        expect(proposal[0]!.status).toBe("discarded");
      });

      it("AC5: reject versus reject of the same op yields one review row and REVIEW_CONFLICT", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);
        const created = await repo.createPatchProposal({
          operations: [{ opId: "rej-op", kind: "update_node", nodeId: seed.h.id, set: { body: "reject race" } }],
        });
        let arrived = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        ctx.setBeforeBatch(async () => {
          arrived++;
          if (arrived === 2) release();
          await gate;
        });
        const [left, right] = await Promise.allSettled([
          repo.decideOperations(created.proposal.id, { reject: ["rej-op"], idempotencyKey: "rej-a" }),
          repo.decideOperations(created.proposal.id, { reject: ["rej-op"], idempotencyKey: "rej-b" }),
        ]);
        ctx.setBeforeBatch(undefined);
        const outcomes = [left, right];
        expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
        const loser = outcomes.find((item) => item.status === "rejected") as PromiseRejectedResult;
        expect(loser.reason).toSatisfy((err: unknown) => err instanceof ConflictError && err.code === "REVIEW_CONFLICT");
        const rows = await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM proposal_review_log WHERE proposal_id = ?`, [created.proposal.id]);
        expect(rows[0]!.c).toBe(1);
        const events = await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM session_events WHERE entity_id = ? AND event_type = 'discarded'`, [created.proposal.id]);
        expect(events[0]!.c).toBeLessThanOrEqual(1);
      });
    });

    describe("AC5: review interleavings (PR #14 review 6240166550)", () => {
      const NOW = () => new Date("2026-12-08T10:00:00.000Z");

      /** Runs `during` after the first request has planned, right before its batch. */
      async function twoOps(during: (other: SqlGraphRepository, proposalId: string, seedId: string) => Promise<void>) {
        const ctx = driver.create();
        let armed = false;
        let proposalId = "";
        let hId = "";
        const repo = new SqlGraphRepository(ctx.db, {
          now: NOW,
          beforeDecisionCommit: async () => {
            if (!armed) return;
            armed = false;
            await during(new SqlGraphRepository(ctx.db, { now: NOW }), proposalId, hId);
          },
        });
        const seed = await seedGraphA(repo);
        hId = seed.h.id;
        const created = await repo.createPatchProposal({
          operations: [
            { opId: "op-a", kind: "update_node", nodeId: seed.h.id, set: { title: "After" } },
            { opId: "op-b", kind: "update_node", nodeId: seed.q.id, set: { body: "B" } },
          ],
        });
        proposalId = created.proposal.id;
        armed = true;
        const state = async () => ({
          ops: await ctx.queryAll<{ id: string; status: string }>(`SELECT id, status FROM proposal_operations WHERE proposal_id = ? ORDER BY ord`, [proposalId]),
          proposal: (await ctx.queryAll<{ status: string }>(`SELECT status FROM proposals WHERE id = ?`, [proposalId]))[0]!.status,
          logs: (await ctx.queryAll<{ c: number }>(`SELECT COUNT(*) AS c FROM proposal_review_log WHERE proposal_id = ?`, [proposalId]))[0]!.c,
          head: (await ctx.queryAll<{ seq: number }>(`SELECT MAX(seq) AS seq FROM graph_revisions`))[0]!.seq,
        });
        return { ctx, repo, seed, proposalId, state };
      }

      it("a reject of a different op that commits first makes the planned accept a REVIEW_CONFLICT; the retry closes the proposal", async () => {
        const run = await twoOps(async (other, proposalId) => {
          await other.decideOperations(proposalId, { reject: ["op-b"], idempotencyKey: "diff-reject" });
        });
        const headBefore = run.seed.headSeq;
        await expect(run.repo.decideOperations(run.proposalId, { accept: ["op-a"], idempotencyKey: "diff-accept" })).rejects.toMatchObject({
          code: "REVIEW_CONFLICT",
        });
        expect(await run.state()).toEqual({
          ops: [{ id: "op-a", status: "pending" }, { id: "op-b", status: "rejected" }],
          proposal: "open",
          logs: 1,
          head: headBefore,
        });

        await run.repo.decideOperations(run.proposalId, { accept: ["op-a"], idempotencyKey: "diff-accept" });
        expect(await run.state()).toEqual({
          ops: [{ id: "op-a", status: "accepted" }, { id: "op-b", status: "rejected" }],
          proposal: "accepted",
          logs: 2,
          head: headBefore + 1,
        });
      });

      it.each(["accept", "reject"] as const)("a duplicate %s with the same key and body replays when the twin commits first", async (action) => {
        const input = { [action]: ["op-a"], idempotencyKey: `twin-${action}` };
        let twin: unknown;
        const run = await twoOps(async (other, proposalId) => {
          twin = await other.decideOperations(proposalId, input);
        });
        const result = await run.repo.decideOperations(run.proposalId, input);
        expect(twin).toMatchObject({ replayed: false });
        expect(result.replayed).toBe(true);
        expect(result.revision?.seq ?? null).toBe(action === "accept" ? run.seed.headSeq + 1 : null);
        const after = await run.state();
        expect(after.logs).toBe(1);
        expect(after.head).toBe(run.seed.headSeq + (action === "accept" ? 1 : 0));
      });

      it("the same key with a different body is not replayed", async () => {
        const run = await twoOps(async (other, proposalId) => {
          await other.decideOperations(proposalId, { reject: ["op-b"], idempotencyKey: "shared" });
        });
        await expect(run.repo.decideOperations(run.proposalId, { reject: ["op-a"], idempotencyKey: "shared" })).rejects.toMatchObject({
          code: "IDEMPOTENCY_KEY_REUSED",
        });
        expect((await run.state()).logs).toBe(1);
      });
    });

    describe("AC6: per-input comparisons, persisted last-seen cursor across reloads", () => {
      it("AC6: tracks separate bases for partial-accept B1, draft B2, no-op B3, and never advances last-seen until explicit forward-only ack", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const seed = await seedGraphA(repo);

        // Ack last_seen at seed.headSeq
        await repo.ackCursor(seed.headSeq);
        expect((await repo.getCursor()).revisionSeq).toBe(seed.headSeq);

        // B1: partially accepted across two decision calls -> two revisions
        const b1 = await repo.createPatchProposal(buildInputBPatch(seed, "b1-e2", "b1-e2-h", "b1-q-e1"));
        await repo.decideOperations(b1.proposal.id, { accept: ["op-add-e2"], idempotencyKey: "b1-step1" });
        await repo.decideOperations(b1.proposal.id, { accept: ["op-edge-e2-h", "op-update-h"], idempotencyKey: "b1-step2" });

        // B2: draft only
        const b2 = await repo.createPatchProposal({
          operations: [{ opId: "b2-n", kind: "add_node", node: { type: "question", title: "Draft-only question" } }],
        });

        // B3: no-op
        const b3 = await repo.createPatchProposal({ operations: [] });
        expect(b3.proposal.status).toBe("no_change");

        const d1 = await repo.getProposalDiff(b1.proposal.id);
        const d2 = await repo.getProposalDiff(b2.proposal.id);
        const d3 = await repo.getProposalDiff(b3.proposal.id);
        expect(d1.available && d2.available && d3.available).toBe(true);
        if (!d1.available || !d2.available || !d3.available) return;

        expect(d1.base.seq).toBe(seed.headSeq);
        expect(d1.committed?.summary).toMatchObject({ nodesAdded: 1, edgesAdded: 1, nodesChanged: 1 });
        expect(d1.preview.summary.frontierReopened).toBe(1); // remaining pending ops on B1

        expect(d2.base.seq).toBe(seed.headSeq + 2);
        expect(d2.committed?.entries).toEqual([]);
        expect(d2.preview.summary.nodesAdded).toBe(1);

        expect(d3.committed?.entries).toEqual([]);
        expect(d3.preview.entries).toEqual([]);

        // Reading graph, diff, cursor, or committing never advances last_seen
        await repo.getGraph();
        const sinceLast = await repo.diffRevisions("last_seen", "head");
        expect(sinceLast.from.seq).toBe(seed.headSeq);
        expect(sinceLast.summary).toMatchObject({ nodesAdded: 1, edgesAdded: 1, nodesChanged: 1 });
        expect((await repo.getCursor()).revisionSeq).toBe(seed.headSeq);

        // Moving cursor backwards -> 422
        await expect(repo.ackCursor(seed.headSeq - 1)).rejects.toSatisfy(
          (err: unknown) => err instanceof UnprocessableError && err.code === "CURSOR_BACKWARD",
        );

        // Reload and verify since-last-seen diff is stable
        const reloaded = ctx.reopen();
        expect(await reloaded.diffRevisions("last_seen", "head")).toEqual(sinceLast);
        await reloaded.ackCursor((await reloaded.getHead()).seq);
        expect((await reloaded.diffRevisions("last_seen", "head")).entries).toEqual([]);
      });
    });

    describe("Confirmed extension: 1,000-node persisted graph completeness", () => {
      it("computes complete authoritative diff on a persisted 1,000-node multi-domain deep-branch graph without dropping changes", async () => {
        const ctx = driver.create();
        const repo = new SqlGraphRepository(ctx.db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        await repo.getHead();

        // Seed 1,000 nodes across 5 domains with deep chains in two large patch proposals
        const domains = ["Semis", "Energy", "Macro", "AI", "Bio"];
        const ops1: Parameters<typeof repo.createPatchProposal>[0]["operations"] = [];
        for (let i = 0; i < 1000; i++) {
          const dom = domains[i % domains.length]!;
          ops1.push({
            opId: `op-n-${i}`,
            kind: "add_node",
            node: { id: `n-${i}`, type: i % 3 === 0 ? "question" : i % 3 === 1 ? "hypothesis" : "evidence", title: `Node ${i}`, domain: dom },
          });
          if (i >= 5) {
            ops1.push({
              opId: `op-e-${i}`,
              kind: "add_edge",
              edge: { id: `e-${i}`, sourceId: `n-${i - 5}`, targetId: `n-${i}`, type: "led_to" },
              dependsOn: [`op-n-${i - 5}`, `op-n-${i}`],
            });
          }
        }
        const seedProp = await repo.createPatchProposal({ operations: ops1 });
        const rev1 = await repo.decideOperations(seedProp.proposal.id, { accept: "all", idempotencyKey: "scale-seed" });
        expect((await repo.getGraph()).nodes).toHaveLength(1000);

        // Apply cross-domain move, edge-only addition, and removal on top of the 1,000-node graph
        const deltaProp = await repo.createPatchProposal({
          operations: [
            { opId: "d-move", kind: "update_node", nodeId: "n-500", set: { domain: "Bio", body: "Moved across domains" } },
            { opId: "d-link", kind: "add_edge", edge: { id: "e-cross", sourceId: "n-10", targetId: "n-990", type: "supports" } },
            { opId: "d-rem", kind: "remove_node", nodeId: "n-999" },
          ],
        });
        const rev2 = await repo.decideOperations(deltaProp.proposal.id, { accept: "all", idempotencyKey: "scale-delta" });

        const diff = await repo.diffRevisions(rev1.revision!.seq, rev2.revision!.seq);
        expect(diff.summary).toMatchObject({
          nodesChanged: 1,
          nodesRemoved: 1,
          edgesAdded: 1,
          linksBetweenExisting: 1,
          edgesRemoved: 1, // incident edge e-999 auto-removed with n-999
        });
        const moved = diff.entries.find((e) => e.entityKey === "node:n-500");
        expect(moved?.facets.movedDomain).toEqual({ from: "Semis", to: "Bio" });
        const crossEdge = diff.entries.find((e) => e.entityKey === "edge:e-cross");
        expect(crossEdge?.facets.betweenExisting).toBe(true);
        expect(crossEdge?.after && "source" in crossEdge.after && crossEdge.after.source.nodeId).toBe("n-10");
        expect(crossEdge?.after && "target" in crossEdge.after && crossEdge.after.target.nodeId).toBe("n-990");
      });
    });
  });
}
