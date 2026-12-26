import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { TurnService } from "../src/conversation/turnService";
import { MAX_AI_INPUT_CHARS } from "../src/conversation/types";
import { ConflictError, UnprocessableError, ValidationError } from "../src/domain/repository";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { EXCLUDED_TABLES, RECORD_SPECS } from "../src/interchange/archive/codec";
import { entryDigest, manifestDigestOf, recordContentDigest } from "../src/interchange/archive/manifest";
import {
  RESTORE_CONFIRMATION,
  RestoreCrash,
  cleanupExpiredJobs,
  cleanupJobRow,
  insertOrder,
  isWorkspaceEmpty,
  restoreArchive,
  type BatchInfo,
  type RestoreDeps,
} from "../src/interchange/archive/restore";
import { validateArchiveFiles } from "../src/interchange/archive/validate";
import type { ArchiveFiles } from "../src/interchange/archive/zip";
import { canonicalize } from "../src/interchange/canonical";
import { LimitExceededError } from "../src/interchange/errors";
import { API_LIMITS } from "../src/interchange/limits";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { DRIVERS, completionFor, textPlan } from "./conversationHelpers";
import { buildInputBPatch, seedGraphA } from "./fixtures/graphA";
import { seedGraphF } from "./fixtures/graphF";
import { NodeSqliteDatabase } from "./nodeSqlite";

const enc = new TextEncoder();
const dec = new TextDecoder();
type Rec = Record<string, any>;

// ---------------------------------------------------------------- fixtures

/** Graph F, two sources with identical text, and a completed conversation turn (the AC1 base). */
async function sourceWorkspace() {
  const db = new NodeSqliteDatabase();
  const repo = new SqlGraphRepository(db);
  const seed = await seedGraphF(repo);
  const stamp = "2026-12-01T00:00:00.000Z";
  for (const [id, kind, origin, name] of [["twin-a", "text", "personal", "twin-a.txt"], ["twin-b", "markdown", "external", "twin-b.md"]] as const) {
    db.db.prepare(`INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at) VALUES (?, 'default', ?, ?, ?, 'twin text\nline two', ?)`).run(id, kind, origin, name, stamp);
  }
  const admitted = await repo.conversation.admitTurn(textPlan("c1", "Hypothesis: onboarding is too long"));
  const head = await repo.getHead();
  await repo.conversation.completeTurnWithProposal(completionFor(admitted.turn.id, 1, admitted.sources[0]!.id, head.seq, ["Onboarding is too long"]));
  return { db, repo, seed };
}

/** The states the real #6 write path reaches (edits, merge-candidate rewrite, partial accept, manual delete, refresh), plus a converted #9 turn. */
async function lifecycleWorkspace() {
  const db = new NodeSqliteDatabase();
  const repo = new SqlGraphRepository(db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
  const seed = await seedGraphA(repo);
  const patch = buildInputBPatch(seed);
  patch.operations.push({ opId: "op-add-dup", kind: "add_node", node: { id: "node-dup", type: "hypothesis", title: "Packaging limits HBM" } });
  patch.operations.push({ opId: "op-edge-dup", kind: "add_edge", edge: { id: "edge-dup", sourceId: "node-dup", targetId: seed.q.id, type: "led_to", generationType: "ai_extracted" }, dependsOn: ["op-add-dup"] });
  patch.mergeCandidates = [{ proposedNodeId: "node-dup", existingNodeId: seed.h.id, likelihood: 0.8, reason: "same idea" }];
  const { proposal } = await repo.createPatchProposal(patch);
  const id = proposal.id;
  await repo.editOperation(id, "op-add-e2", { node: { title: "Edited title", body: "Edited body" }, idempotencyKey: "s1" });
  await repo.resolveMergeCandidate(id, "node-dup", seed.h.id, "merge");
  await repo.decideOperations(id, { accept: ["op-add-e2"], idempotencyKey: "s5" });
  await repo.updateNode("node-e2-stable", { title: "Manual rename" });
  await repo.deleteNode("node-e2-stable");
  await repo.refreshProposal(id, { idempotencyKey: "s7" });
  // An original #9 turn that failed before any AI call, and the structural turn converted from it.
  const service = new TurnService(repo, { ai: { produce: async () => { throw new Error("never called"); } }, timeoutMs: 200 });
  const long = `Question: long\n${"filler line\n".repeat(Math.ceil(MAX_AI_INPUT_CHARS / 12))}`;
  const failed = await service.submit({ clientTurnId: "long", intent: "organize", mode: "ai", text: long, textOrigin: "external" });
  const converted = await service.submit({ clientTurnId: "conv", intent: "organize", mode: "structural", copyFromTurnId: failed.turn.id });
  return { db, repo, proposalId: id, turns: { original: failed.turn.id, converted: converted.turn.id } };
}

const exportOf = (db: SqlDatabase, workspaceId = "default") =>
  exportArchiveFiles({ db, workspaceId, repo: new SqlGraphRepository(db, { workspaceId }), namespaces: new SqlNamespaceStore(db, workspaceId) }, { deterministic: true });

const request = (files: ArchiveFiles, key = "key-1") => ({ files, confirm: RESTORE_CONFIRMATION, idempotencyKey: key });
/**
 * Reads without an ORDER BY return rows in storage order, which a restored workspace does not share with its source
 * (an archive is sorted by ID). Collections of identified items are compared as sets.
 */
function stable<T>(value: T): T {
  if (Array.isArray(value)) {
    const items = value.map(stable) as unknown[];
    if (items.length > 0 && items.every((i) => typeof i === "object" && i !== null && typeof (i as { id?: unknown }).id === "string")) {
      items.sort((a, b) => ((a as { id: string }).id < (b as { id: string }).id ? -1 : 1));
    }
    return items as unknown as T;
  }
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stable(v)])) as T;
  return value;
}
const hoursLater = (hours: number) => () => new Date(Date.now() + hours * 3_600_000);
const later = hoursLater(3);

/** Every row of every archived table, workspace-neutral, in a stable order. */
function dump(sqlite: DatabaseSync, workspaceId = "default"): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const spec of RECORD_SPECS) {
    if (!sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(spec.table)) continue;
    const rows = sqlite.prepare(`SELECT * FROM ${spec.table} WHERE ${spec.scope ?? "workspace_id = ?"}`).all(workspaceId) as Array<Record<string, unknown>>;
    out[spec.table] = rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => k !== "workspace_id").sort(([a], [b]) => (a < b ? -1 : 1))))).sort();
  }
  return out;
}

/** Rows left under any staging workspace, per table (the owned tables through their owners). */
function stagedRows(sqlite: DatabaseSync): number {
  let total = 0;
  for (const spec of RECORD_SPECS) {
    if (!sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(spec.table)) continue;
    const where = (spec.scope ?? "workspace_id = ?").replace("= ?", "LIKE '__egf_staging__%'");
    total += (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${spec.table} WHERE ${where}`).get() as { n: number }).n;
  }
  return total;
}

const jobs = (sqlite: DatabaseSync) => sqlite.prepare(`SELECT id, status, idempotency_key, lease_token FROM interchange_jobs ORDER BY created_at`).all() as Array<{ id: string; status: string; idempotency_key: string | null; lease_token: string | null }>;

const jsonl = (files: ArchiveFiles, path: string): Rec[] => dec.decode(files.get(path)!).split("\n").filter(Boolean).map((l) => JSON.parse(l));

async function reseal(files: ArchiveFiles): Promise<ArchiveFiles> {
  const manifest = JSON.parse(dec.decode(files.get("manifest.json")!));
  for (const entry of manifest.entries) {
    const bytes = files.get(entry.path)!;
    entry.bytes = bytes.byteLength;
    entry.sha256 = await entryDigest(bytes);
    entry.count = dec.decode(bytes).split("\n").filter(Boolean).length;
  }
  manifest.contentDigest = await recordContentDigest(manifest.entries);
  manifest.manifestDigest = await manifestDigestOf(manifest);
  const out = new Map(files);
  out.set("manifest.json", enc.encode(JSON.stringify(manifest, null, 2)));
  return out;
}

async function edited(files: ArchiveFiles, path: string, change: (lines: Rec[]) => Rec[]): Promise<ArchiveFiles> {
  const out = new Map(files);
  out.set(path, enc.encode(change(jsonl(files, path)).map((l) => `${canonicalize(l)}\n`).join("")));
  return reseal(out);
}

/** A hook that runs `action` the first time a matching batch is about to run. */
function onBatch(match: (info: BatchInfo) => boolean, action: (info: BatchInfo) => void | Promise<void>): NonNullable<RestoreDeps["hooks"]> {
  let done = false;
  return {
    beforeBatch: async (info) => {
      if (done || !match(info)) return;
      done = true;
      await action(info);
    },
  };
}

// ---------------------------------------------------------------- AC1

describe.each(DRIVERS)("[%s] restore: AC1 lossless round trip into a separate empty database", (_name, factory) => {
  it("re-exports to the same digest with deep-equal rows, equal diffs, an open proposal that still needs a decision, and the restored origin", async () => {
    const source = await sourceWorkspace();
    const { files, manifest } = await exportOf(source.db);
    const before = dump(source.db.db);

    const target = factory();
    const result = await restoreArchive({ db: target.db, workspaceId: "default" }, request(files));
    expect(result).toMatchObject({ status: "published", replayed: false, contentDigest: manifest.contentDigest, manifestDigest: manifest.manifestDigest, namespace: manifest.namespace });

    const again = await exportOf(target.db);
    expect(again.manifest.contentDigest).toBe(manifest.contentDigest);
    expect(again.manifest.head).toEqual(manifest.head);
    expect(dump(target.sqlite)).toEqual(before);
    expect((await validateArchiveFiles(again.files)).level).toBe("full");
    expect(dump(source.db.db)).toEqual(before); // exporting never changes the source

    const workspace = target.sqlite.prepare(`SELECT namespace, origin, restored_from FROM workspaces WHERE workspace_id = 'default'`).get() as { namespace: string; origin: string; restored_from: string };
    expect(workspace).toMatchObject({ namespace: manifest.namespace, origin: "restored" });
    expect(JSON.parse(workspace.restored_from)).toMatchObject({ jobId: result.jobId, contentDigest: manifest.contentDigest, archiveHead: manifest.head });
    expect(stagedRows(target.sqlite)).toBe(0);
    expect(jobs(target.sqlite)).toEqual([expect.objectContaining({ id: result.jobId, status: "published", idempotency_key: "key-1" })]);

    // The restored workspace is a working one: same head, same diffs, same proposals.
    const restored = new SqlGraphRepository(target.db);
    const head = (await source.repo.getHead()).seq;
    expect((await restored.getHead()).seq).toBe(head);
    for (const [from, to] of [[head - 1, head], [Math.max(0, head - 4), head], ["baseline", head]] as const) {
      expect(stable(await restored.diffRevisions(from, to))).toEqual(stable(await source.repo.diffRevisions(from, to)));
    }
    expect(stable(await restored.getGraph())).toEqual(stable(await source.repo.getGraph()));
    const proposals = await source.repo.listProposals();
    expect(proposals.length).toBeGreaterThan(0);
    for (const p of proposals) {
      expect(stable(await restored.getProposal(p.id))).toEqual(stable(await source.repo.getProposal(p.id)));
      expect(stable(await restored.getProposalDiff(p.id))).toEqual(stable(await source.repo.getProposalDiff(p.id)));
    }
  });

  it("restores what the real write paths produce, with an original turn and its converted copy in different batches", async () => {
    const source = await lifecycleWorkspace();
    const { files, manifest } = await exportOf(source.db);
    const target = factory();
    const batches: BatchInfo[] = [];
    const result = await restoreArchive({ db: target.db, workspaceId: "default", chunkRows: 1, hooks: { beforeBatch: (i) => void batches.push(i) } }, request(files));
    expect(result.contentDigest).toBe(manifest.contentDigest);
    // Chunk size 1: the original turn and the one converted from it were written by different guarded batches.
    expect(batches.filter((b) => b.phase === "stage" && b.table === "conversation_turns").length).toBe(2);
    const turns = target.sqlite.prepare(`SELECT id, copied_from_turn_id FROM conversation_turns ORDER BY created_at`).all() as Array<{ id: string; copied_from_turn_id: string | null }>;
    expect(turns).toEqual([{ id: source.turns.original, copied_from_turn_id: null }, { id: source.turns.converted, copied_from_turn_id: source.turns.original }]);

    const again = await exportOf(target.db);
    expect(again.manifest.contentDigest).toBe(manifest.contentDigest);
    const restored = new SqlGraphRepository(target.db);
    // The open proposal still needs a fresh decision: its remaining operations are pending or in conflict.
    const proposal = await restored.getProposal(source.proposalId);
    expect(stable(proposal)).toEqual(stable(await source.repo.getProposal(source.proposalId)));
    expect(proposal.operations.some((o) => o.status === "pending" || o.status === "conflict")).toBe(true);
  });
});

// ---------------------------------------------------------------- target rules

describe("AC1 — restore: the target", () => {
  it("needs the confirmation and an idempotency key, and writes nothing without them", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    await expect(restoreArchive({ db: target, workspaceId: "default" }, { files, confirm: undefined, idempotencyKey: "k" })).rejects.toBeInstanceOf(ValidationError);
    await expect(restoreArchive({ db: target, workspaceId: "default" }, { files, confirm: "yes", idempotencyKey: "k" })).rejects.toBeInstanceOf(ValidationError);
    await expect(restoreArchive({ db: target, workspaceId: "default" }, { files, confirm: RESTORE_CONFIRMATION, idempotencyKey: "" })).rejects.toBeInstanceOf(ValidationError);
    await expect(restoreArchive({ db: target, workspaceId: "default" }, { files, confirm: RESTORE_CONFIRMATION, idempotencyKey: "has space" })).rejects.toBeInstanceOf(ValidationError);
    expect(jobs(target.db)).toEqual([]);
  });

  it("takes a workspace that only has its fresh baseline, replaces it with the archive's history, and drops a derived index that would be stale", async () => {
    const source = await sourceWorkspace();
    const { files, manifest } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const targetRepo = new SqlGraphRepository(target);
    expect((await targetRepo.getHead()).seq).toBe(0); // the lazy baseline and `last_seen` cursor now exist
    expect(await isWorkspaceEmpty(target, "default")).toBe(true);
    target.db.prepare(`INSERT OR REPLACE INTO graph_search_index_state (workspace_id, status, indexed_through_seq, generation, updated_at) VALUES ('default', 'ready', 0, 1, '2026-12-01T00:00:00.000Z')`).run();
    await restoreArchive({ db: target, workspaceId: "default" }, request(files));
    expect((await exportOf(target)).manifest.contentDigest).toBe(manifest.contentDigest);
    expect(target.db.prepare(`SELECT COUNT(*) AS n FROM graph_revisions WHERE workspace_id = 'default'`).get()).toEqual({ n: manifest.counts.revisions });
    expect(target.db.prepare(`SELECT COUNT(*) AS n FROM graph_search_index_state WHERE workspace_id = 'default'`).get()).toEqual({ n: 0 });
  });

  it("refuses a workspace that has data, and leaves it exactly as it was", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(target);
    await repo.createNode({ type: "question", title: "Already here", domain: "chips" } as never);
    const before = dump(target.db);
    await expect(restoreArchive({ db: target, workspaceId: "default" }, request(files))).rejects.toMatchObject({ code: "WORKSPACE_NOT_EMPTY" });
    expect(dump(target.db)).toEqual(before);
    expect(jobs(target.db)).toEqual([]);
  });

  it("refuses an archive whose IDs exist in this database under any workspace, with a count and no IDs", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const before = dump(source.db.db);
    const error = await restoreArchive({ db: source.db, workspaceId: "second" }, request(files)).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.code).toBe("ID_COLLISION");
    expect(error.details.count).toBeGreaterThan(0);
    const ids = (source.db.db.prepare(`SELECT id FROM nodes UNION SELECT id FROM sources UNION SELECT id FROM proposals`).all() as Array<{ id: string }>).map((r) => r.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(JSON.stringify({ message: error.message, details: error.details })).not.toMatch(new RegExp(ids.join("|")));
    expect(dump(source.db.db)).toEqual(before);
    expect(stagedRows(source.db.db)).toBe(0);
    expect(jobs(source.db.db)).toEqual([]);
  });

  it("refuses an archive with data this database has no tables for", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    target.db.exec(`PRAGMA foreign_keys = OFF; DROP TABLE conversation_thread_locks; DROP TABLE conversation_messages; DROP TABLE conversation_turn_attempts; DROP TABLE conversation_turn_outcomes; DROP TABLE proposal_sources; DROP TABLE conversation_turns; DROP TABLE conversation_threads; PRAGMA foreign_keys = ON;`);
    await expect(restoreArchive({ db: target, workspaceId: "default" }, request(files))).rejects.toMatchObject({ code: "FEATURE_UNAVAILABLE" });
    expect(jobs(target.db)).toEqual([]);
  });

  it("sends an archive that needs more batches than the API allows to the CLI before any write", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const error = await restoreArchive({ db: target, workspaceId: "default", limits: { ...API_LIMITS, restoreBatches: 2 } }, request(files)).catch((e) => e);
    expect(error).toBeInstanceOf(LimitExceededError);
    expect(error.limit).toBe("restoreBatches");
    expect(jobs(target.db)).toEqual([]);
  });
});

// ---------------------------------------------------------------- hostile archives

describe("AC3 — restore: hostile archives write nothing", () => {
  it("rejects a forged proposal link with its diagnostic and no job row", async () => {
    const source = await lifecycleWorkspace();
    const { files } = await exportOf(source.db);
    const forged = await edited(files, "proposals/operations.jsonl", (lines) => {
      const index = lines.findIndex((l) => l.status === "accepted" && l.decision);
      return lines.map((l, i) => (i === index ? { ...l, decision: { ...l.decision, reviewLogId: "foreign-log" }, decisionText: undefined } : l));
    });
    const target = new NodeSqliteDatabase();
    const before = dump(target.db);
    const error = await restoreArchive({ db: target, workspaceId: "default" }, request(forged)).catch((e) => e);
    expect(error).toBeInstanceOf(UnprocessableError);
    expect(error.details.errors.length).toBeGreaterThan(0);
    expect(dump(target.db)).toEqual(before);
    expect(jobs(target.db)).toEqual([]);
  });

  it("rejects an archive whose records name another workspace's source, turn or proposal (two-workspace fixture)", async () => {
    const victim = await sourceWorkspace(); // workspace "default" of this database holds twin-a, twin-b and a turn
    const attacker = await lifecycleWorkspace();
    const { files } = await exportOf(attacker.db);
    const sourceOfVictim = "twin-a";
    const forged = await edited(files, "proposals/proposal-sources.jsonl", (lines) => lines.map((l, i) => (i === 0 ? { ...l, sourceId: sourceOfVictim } : l)));
    const before = dump(victim.db.db);
    const error = await restoreArchive({ db: victim.db, workspaceId: "second" }, request(forged)).catch((e) => e);
    expect(error).toBeInstanceOf(UnprocessableError);
    expect(error.code).toBe("UNKNOWN_REFERENCE");
    expect(dump(victim.db.db)).toEqual(before);
    expect(stagedRows(victim.db.db)).toBe(0);
    expect(jobs(victim.db.db)).toEqual([]);
  });

  it("rejects an archive past a validation limit with 413 and no write", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const error = await restoreArchive({ db: target, workspaceId: "default", limits: { ...API_LIMITS, replayWork: 1 } }, request(files)).catch((e) => e);
    expect(error).toBeInstanceOf(LimitExceededError);
    expect(jobs(target.db)).toEqual([]);
  });
});

// ---------------------------------------------------------------- idempotency

describe("AC1 — restore: idempotency (spec §6.7)", () => {
  it("replays the finished job for the same key and archive, and refuses the key for a different archive", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const first = await restoreArchive({ db: target, workspaceId: "default" }, request(files, "same"));
    const replay = await restoreArchive({ db: target, workspaceId: "default" }, request(files, "same"));
    expect(replay).toEqual({ ...first, replayed: true });
    expect(jobs(target.db)).toHaveLength(1);

    // Identical record files, different namespace: another request, never a replay (the manifest digest tells them apart).
    const manifest = JSON.parse(dec.decode(files.get("manifest.json")!));
    manifest.namespace = "00000000-0000-4000-8000-000000000000";
    manifest.head = { ...manifest.head, namespace: manifest.namespace };
    manifest.manifestDigest = await manifestDigestOf(manifest);
    const other = new Map(files);
    other.set("manifest.json", enc.encode(JSON.stringify(manifest, null, 2)));
    await expect(restoreArchive({ db: target, workspaceId: "default" }, request(other, "same"))).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("answers JOB_IN_PROGRESS to the same key while staging, and ID_COLLISION to another key that staged rows already hold", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    let sameKey: unknown;
    let otherKey: unknown;
    const hooks = onBatch((i) => i.phase === "stage" && i.step === 2, async () => {
      sameKey = await restoreArchive({ db: target, workspaceId: "default" }, request(files, "k")).catch((e) => e);
      otherKey = await restoreArchive({ db: target, workspaceId: "default" }, request(files, "other")).catch((e) => e);
    });
    await restoreArchive({ db: target, workspaceId: "default", hooks }, request(files, "k"));
    expect(sameKey).toMatchObject({ code: "JOB_IN_PROGRESS" });
    expect(otherKey).toMatchObject({ code: "ID_COLLISION" });
    expect(jobs(target.db)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- failures leave no trace

describe("AC3 — restore: a failure before publication leaves the target untouched and the key reusable", () => {
  it("cleans staged rows after an injected staging failure, then a retry with the same key restores", async () => {
    const source = await sourceWorkspace();
    const { files, manifest } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const before = dump(target.db);
    const hooks = onBatch((i) => i.phase === "stage" && i.step === 4, () => {
      throw new Error("injected staging failure");
    });
    await expect(restoreArchive({ db: target, workspaceId: "default", chunkRows: 3, hooks }, request(files, "retry"))).rejects.toThrow("injected staging failure");
    expect(stagedRows(target.db)).toBe(0);
    expect(dump(target.db)).toEqual(before);
    expect(jobs(target.db)).toEqual([expect.objectContaining({ status: "failed", idempotency_key: null })]);

    const result = await restoreArchive({ db: target, workspaceId: "default" }, request(files, "retry"));
    expect(result.contentDigest).toBe(manifest.contentDigest);
    expect(jobs(target.db).map((j) => j.status)).toEqual(["failed", "published"]);
  });

  it("never publishes a staged copy whose verification fails", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const before = dump(target.db);
    const hooks = onBatch((i) => i.phase === "stage" && i.table === "graph_revision_changes", () => {
      target.db.prepare(`UPDATE sources SET name = name || ' (tampered)' WHERE workspace_id LIKE '__egf_staging__%'`).run();
    });
    await expect(restoreArchive({ db: target, workspaceId: "default", hooks }, request(files))).rejects.toMatchObject({ code: "RESTORE_VERIFY_FAILED" });
    expect(dump(target.db)).toEqual(before);
    expect(stagedRows(target.db)).toBe(0);
    expect(jobs(target.db)[0]).toMatchObject({ status: "failed", idempotency_key: null });
  });

  it("loses the publication guard when the target gained a row after verification", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const hooks = onBatch((i) => i.phase === "publish", () => {
      target.db.prepare(`INSERT INTO sources (id, workspace_id, kind, name, content, created_at) VALUES ('late-write', 'default', 'text', 'late.txt', 'written meanwhile', '2026-12-10T00:00:00.000Z')`).run();
    });
    await expect(restoreArchive({ db: target, workspaceId: "default", hooks }, request(files))).rejects.toMatchObject({ code: "WORKSPACE_NOT_EMPTY" });
    expect(target.db.prepare(`SELECT id FROM sources WHERE workspace_id = 'default'`).all()).toEqual([{ id: "late-write" }]);
    expect(target.db.prepare(`SELECT COUNT(*) AS n FROM nodes WHERE workspace_id = 'default'`).get()).toEqual({ n: 0 });
    expect(stagedRows(target.db)).toBe(0);
    expect(jobs(target.db)[0]).toMatchObject({ status: "failed", idempotency_key: null });
    expect(target.db.prepare(`SELECT COUNT(*) AS n FROM interchange_publications`).get()).toEqual({ n: 0 });
  });

  it("loses the publication guard when the verified copy changed after verification", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const hooks = onBatch((i) => i.phase === "publish", () => {
      target.db.prepare(`DELETE FROM graph_revision_changes WHERE workspace_id LIKE '__egf_staging__%' AND rowid = (SELECT MIN(rowid) FROM graph_revision_changes WHERE workspace_id LIKE '__egf_staging__%')`).run();
    });
    await expect(restoreArchive({ db: target, workspaceId: "default", hooks }, request(files))).rejects.toMatchObject({ code: "WORKSPACE_NOT_EMPTY" });
    expect(target.db.prepare(`SELECT COUNT(*) AS n FROM graph_revision_changes WHERE workspace_id = 'default'`).get()).toEqual({ n: 0 });
    expect(stagedRows(target.db)).toBe(0);
  });
});

// ---------------------------------------------------------------- ownership, races, crashes

describe("AC1 — restore: ownership and cleanup (spec §6.3)", () => {
  it("cleanup first: a cleaner that takes the job before publication wins, and the owner's publish fails its guard", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const before = dump(target.db);
    const hooks = onBatch((i) => i.phase === "publish", async () => {
      const summary = await cleanupExpiredJobs({ db: target, workspaceId: "default", now: later });
      expect(summary.cleaned).toHaveLength(1);
    });
    await expect(restoreArchive({ db: target, workspaceId: "default", hooks }, request(files))).rejects.toMatchObject({ code: "JOB_LOST" });
    expect(dump(target.db)).toEqual(before);
    expect(stagedRows(target.db)).toBe(0);
    expect(jobs(target.db)).toEqual([expect.objectContaining({ status: "failed", idempotency_key: null })]);
  });

  it("publish first: a cleaner that read the job before publication fails its claim and leaves the restored workspace alone", async () => {
    const source = await sourceWorkspace();
    const { files, manifest } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    let stale: Parameters<typeof cleanupJobRow>[1] | undefined;
    const hooks = onBatch((i) => i.phase === "publish", () => {
      stale = target.db.prepare(`SELECT * FROM interchange_jobs`).get() as never;
    });
    const result = await restoreArchive({ db: target, workspaceId: "default", hooks }, request(files));
    // Pretend the lease had run out when the cleaner read the row.
    expect(await cleanupJobRow({ db: target, workspaceId: "default", now: later }, stale!)).toBe("lost");
    expect(jobs(target.db)).toEqual([expect.objectContaining({ id: result.jobId, status: "published" })]);
    expect((await exportOf(target)).manifest.contentDigest).toBe(manifest.contentDigest);
  });

  it("an owner whose job was cleaned cannot write again", async () => {
    const source = await sourceWorkspace();
    const { files } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const hooks = onBatch((i) => i.phase === "stage" && i.step === 3, async () => {
      await cleanupExpiredJobs({ db: target, workspaceId: "default", now: later });
    });
    await expect(restoreArchive({ db: target, workspaceId: "default", chunkRows: 5, hooks }, request(files))).rejects.toMatchObject({ code: "JOB_LOST" });
    expect(stagedRows(target.db)).toBe(0);
  });

  it("takes over a cleaner that crashed after its claim and another that crashed mid-cleanup, releases the key, and then restores", async () => {
    const source = await sourceWorkspace();
    const { files, manifest } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    // The owner dies in the middle of staging.
    const crash = onBatch((i) => i.phase === "stage" && i.step === 6, () => {
      throw new RestoreCrash("process died");
    });
    await expect(restoreArchive({ db: target, workspaceId: "default", chunkRows: 5, hooks: crash }, request(files, "crashy"))).rejects.toBeInstanceOf(RestoreCrash);
    const initial = stagedRows(target.db);
    expect(initial).toBeGreaterThan(0);
    expect(jobs(target.db)[0]).toMatchObject({ status: "staging" });
    // While its lease is alive the key stays reserved and nobody may clean it.
    expect(await cleanupExpiredJobs({ db: target, workspaceId: "default" })).toEqual({ cleaned: [], skipped: [] });
    await expect(restoreArchive({ db: target, workspaceId: "default" }, request(files, "crashy"))).rejects.toMatchObject({ code: "JOB_IN_PROGRESS" });

    // First cleaner: crashes right after its claim.
    const afterClaim = onBatch((i) => i.phase === "clean", () => {
      throw new RestoreCrash("cleaner died after claim");
    });
    await expect(cleanupExpiredJobs({ db: target, workspaceId: "default", now: later, hooks: afterClaim })).rejects.toBeInstanceOf(RestoreCrash);
    expect(jobs(target.db)[0]).toMatchObject({ status: "abandoned" });
    // Second cleaner (its lease is not over yet) cannot take over; a later one can, and crashes mid-chunks.
    expect(await cleanupExpiredJobs({ db: target, workspaceId: "default", now: () => new Date(Date.now() + 60_000) })).toEqual({ cleaned: [], skipped: [] });
    let cleanBatches = 0;
    const midway: NonNullable<RestoreDeps["hooks"]> = {
      beforeBatch: (i) => {
        if (i.phase === "clean" && ++cleanBatches === 3) throw new RestoreCrash("cleaner died mid-cleanup");
      },
    };
    await expect(cleanupExpiredJobs({ db: target, workspaceId: "default", now: hoursLater(6), hooks: midway })).rejects.toBeInstanceOf(RestoreCrash);
    const partial = stagedRows(target.db);
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(initial);
    expect(jobs(target.db)[0]).toMatchObject({ status: "abandoned" });
    // A third cleaner finishes, the key is released, and a fresh restore with the same key succeeds.
    const done = await cleanupExpiredJobs({ db: target, workspaceId: "default", now: hoursLater(12) });
    expect(done.cleaned).toHaveLength(1);
    expect(stagedRows(target.db)).toBe(0);
    expect(jobs(target.db)[0]).toMatchObject({ status: "failed", idempotency_key: null });
    const result = await restoreArchive({ db: target, workspaceId: "default" }, request(files, "crashy"));
    expect(result.contentDigest).toBe(manifest.contentDigest);
  });

  it("a restore request cleans expired jobs first, so their staged IDs and key no longer block it", async () => {
    const source = await sourceWorkspace();
    const { files, manifest } = await exportOf(source.db);
    const target = new NodeSqliteDatabase();
    const crash = onBatch((i) => i.phase === "stage" && i.step === 4, () => {
      throw new RestoreCrash("process died");
    });
    await expect(restoreArchive({ db: target, workspaceId: "default", chunkRows: 5, hooks: crash }, request(files, "left-behind"))).rejects.toBeInstanceOf(RestoreCrash);
    const result = await restoreArchive({ db: target, workspaceId: "default", now: later }, request(files, "left-behind"));
    expect(result.contentDigest).toBe(manifest.contentDigest);
    expect(jobs(target.db).map((j) => j.status)).toEqual(["failed", "published"]);
    expect(stagedRows(target.db)).toBe(0);
  });
});

// ---------------------------------------------------------------- the schema stays covered

describe("AC1 — restore: table coverage", () => {
  const db = new NodeSqliteDatabase();
  const all = (sql: string) => db.db.prepare(sql).all() as Array<Record<string, any>>;

  it("inserts every table after the tables its real foreign keys reference", () => {
    const order = insertOrder(new Set(["core", "conversations", "map-placements"])).map((s) => s.table);
    expect(order.length).toBe(RECORD_SPECS.length);
    for (const table of order) {
      for (const fk of all(`PRAGMA foreign_key_list(${table})`)) {
        if (fk.table === table) continue; // self references are ordered per row
        const parent = order.indexOf(fk.table);
        // A foreign key into a table that is not archived would be a table restore cannot stage.
        expect(parent, `${table} -> ${fk.table}`).toBeGreaterThanOrEqual(0);
        expect(parent, `${table} -> ${fk.table}`).toBeLessThan(order.indexOf(table));
      }
    }
  });

  it("knows what restore does with every table that has a workspace_id column", () => {
    // Emptiness (target must hold none), wiped at publication (derived), or operational (the job log itself; #21's grants and
    // audit are never archived or restored, and a grant pinned to a revision the restore replaced fails its live check).
    const handled = new Set(["proposal_creation_requests", "graph_search_terms", "graph_search_index_state", "graph_source_lines", "interchange_jobs", "workspaces", "agent_tool_grants", "agent_tool_audit", "captures", "capture_receipts", "capture_device_requests", "capture_oauth_codes", "capture_connections"]);
    const archived = new Set(RECORD_SPECS.map((s) => s.table));
    for (const { name } of all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)) {
      if (!all(`PRAGMA table_info(${name})`).some((c) => c.name === "workspace_id")) continue;
      expect(archived.has(name) || handled.has(name), `${name} has a workspace_id and restore does not know it`).toBe(true);
    }
    for (const table of handled) if (table !== "workspaces") expect(EXCLUDED_TABLES[table], table).toBeDefined();
  });
});

// ---------------------------------------------------------------- across schema levels

describe("AC1 — restore: an archive from an older schema", () => {
  /** A database migrated only up to `last` (e.g. 0007: before the conversation and index migrations). */
  const migratedThrough = (last: string) => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON");
    const dir = join(import.meta.dirname, "..", "migrations");
    for (const file of readdirSync(dir).sort()) if (file.slice(0, 4) <= last) raw.exec(readFileSync(join(dir, file), "utf8"));
    return new NodeSqliteDatabase(raw);
  };

  it("restores into a newer schema and re-exports to its own digest with the feature set it was written with", async () => {
    const old = migratedThrough("0007");
    const repo = new SqlGraphRepository(old);
    await repo.createNode({ type: "question", title: "Written before conversations existed", domain: "x" } as never);
    const { files, manifest } = await exportOf(old);
    expect(manifest.features).not.toContain("conversations");

    const target = new NodeSqliteDatabase(); // 0001-0009
    await restoreArchive({ db: target, workspaceId: "default" }, request(files));
    // The same data, projected onto the features the archive had, is the archive again (and the job proved it).
    const same = await exportArchiveFiles(
      { db: target, workspaceId: "default", repo: new SqlGraphRepository(target), namespaces: new SqlNamespaceStore(target) },
      { deterministic: true, features: manifest.features },
    );
    expect(same.manifest.contentDigest).toBe(manifest.contentDigest);
    // The default export of the newer schema also carries the sets its tables allow: another archive of the same data.
    const defaults = await exportOf(target);
    expect(defaults.manifest.features).toContain("conversations");
    expect(defaults.manifest.contentDigest).not.toBe(manifest.contentDigest);
    const recorded = JSON.parse((target.db.prepare(`SELECT restored_from FROM workspaces WHERE workspace_id = 'default'`).get() as { restored_from: string }).restored_from);
    expect(recorded.features).toEqual(manifest.features);
    // Leaving a feature out is only allowed while it holds no data: a pinned placement would be lost, so the export is refused.
    const mapped = await exportOf(target); // has map-placements
    expect(mapped.manifest.features).toContain("map-placements");
    const nodeId = (target.db.prepare(`SELECT id FROM nodes WHERE workspace_id = 'default' LIMIT 1`).get() as { id: string }).id;
    target.db.prepare(`INSERT OR REPLACE INTO map_placements (workspace_id, view_id, node_id, x, y, pinned, updated_at) VALUES ('default', 'hybrid-map', ?, 10, 20, 1, '2026-12-10T00:00:00.000Z')`).run(nodeId);
    const lossy = await exportArchiveFiles(
      { db: target, workspaceId: "default", repo: new SqlGraphRepository(target), namespaces: new SqlNamespaceStore(target) },
      { deterministic: true, features: [] },
    ).catch((e) => e);
    expect(lossy).toBeInstanceOf(UnprocessableError);
    expect(lossy.code).toBe("FEATURE_NOT_EMPTY");
    expect(lossy.details.omitted[0]).toContain("map-placements");
    // A feature-gated column of a core table counts too (a proposal that came from a conversation turn).
    target.db.prepare(`DELETE FROM map_placements WHERE workspace_id = 'default'`).run();
    target.db.prepare(`INSERT INTO sources (id, workspace_id, kind, name, content, created_at) VALUES ('gs', 'default', 'text', 'g', 'g', '2026-12-10T00:00:00.000Z')`).run();
    target.db.prepare(`INSERT INTO proposals (id, workspace_id, source_id, extractor, created_at, turn_id) VALUES ('gp', 'default', 'gs', 'x', '2026-12-10T00:00:00.000Z', 'some-turn')`).run();
    const gated = await exportArchiveFiles(
      { db: target, workspaceId: "default", repo: new SqlGraphRepository(target), namespaces: new SqlNamespaceStore(target) },
      { deterministic: true, features: ["map-placements"] },
    ).catch((e) => e);
    expect(gated.code).toBe("FEATURE_NOT_EMPTY");
    expect(gated.details.omitted).toEqual(["conversations (proposals.turn_id)"]);
    // A feature the database cannot export is refused, not skipped.
    await expect(exportArchiveFiles({ db: old, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(old) }, { features: ["conversations"] })).rejects.toBeInstanceOf(ValidationError);
  });
});
