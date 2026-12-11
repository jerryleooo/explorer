/**
 * Restore of a Workspace Archive into an empty workspace (spec §6).
 *
 * Nothing becomes visible until the staged copy has been verified: records are written under a private staging
 * workspace id in guarded, chunked batches, the staged workspace is re-exported and compared by digest and row counts,
 * and only then one atomic batch moves it to the target. Every batch of a job starts with a guard row that fails the whole
 * batch when the job lost its lease or changed state, so an owner that was taken over, or whose job was cleaned, can never
 * write again (§6.3). A job that does not finish is cleaned by its owner, or by any later restore or `egf cleanup` once
 * its lease has expired.
 *
 * Restore never reads outside the archive for references (validation is closed over the archive), never touches a row
 * of another workspace, and restores no approval: everything restored is historical record (§6.6).
 */
import { ConflictError, UnprocessableError, ValidationError } from "../../domain/repository";
import type { SqlDatabase, SqlStatement, SqlValue } from "../../storage/sql";
import { digestOf } from "../canonical";
import { boundDiagnostics, pureLimitFailure } from "../diagnostics";
import { LimitExceededError } from "../errors";
import { API_LIMITS, type InterchangeLimits } from "../limits";
import { exportArchiveFiles } from "./build";
import { RECORD_SPECS, activeColumns, camel, recordToRow, type ArchiveFeature, type ArchiveRecord, type RecordSpec } from "./codec";
import { validateArchiveFiles } from "./validate";
import type { ArchiveFiles } from "./zip";

export const RESTORE_CONFIRMATION = "restore-into-empty-workspace";
export const STAGING_PREFIX = "__egf_staging__:";
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_LEASE_MS = 10 * 60_000;
const DEFAULT_CHUNK_ROWS = 200;
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const DELETE_CHUNK = 500;
const MAX_PARAMS = 100;

/** Where a batch is about to run, for the fault-injection seam of the tests. */
export interface BatchInfo {
  jobId: string;
  phase: "stage" | "verify" | "publish" | "claim" | "clean" | "finish";
  step: number;
  table?: string;
}

export interface RestoreHooks {
  /** Called right before each guarded batch. Throwing a `RestoreCrash` simulates the process dying at that point. */
  beforeBatch?: (info: BatchInfo) => void | Promise<void>;
}

/** Thrown by a hook to simulate a process that dies on the spot: nothing is cleaned up, the job simply stops. */
export class RestoreCrash extends Error {}

export interface RestoreDeps {
  db: SqlDatabase;
  /** The target workspace (the request's workspace). */
  workspaceId: string;
  now?: () => Date;
  newId?: () => string;
  limits?: InterchangeLimits;
  leaseMs?: number;
  /** Rows per staging batch (tests force 1 to split an original turn and its converted copy across batches). */
  chunkRows?: number;
  hooks?: RestoreHooks;
  /** Expired jobs one restore request cleans before it starts (bounded, §6.3). */
  expiredJobsPerRequest?: number;
}

export interface RestoreRequest {
  files: ArchiveFiles;
  confirm: unknown;
  idempotencyKey: unknown;
}

export interface RestoreResult {
  jobId: string;
  status: "published";
  workspaceId: string;
  namespace: string;
  contentDigest: string;
  manifestDigest: string;
  head: { seq: number; revisionId: string };
  counts: Record<string, number>;
  /** True when this response replays a job that an earlier request with the same key completed. */
  replayed: boolean;
}

interface JobRow {
  id: string;
  workspace_id: string;
  kind: string;
  status: string;
  lease_token: string | null;
  lease_until: string | null;
  staging_workspace_id: string | null;
  request_hash: string;
  idempotency_key: string | null;
  report: string;
}

// ---------------------------------------------------------------- table plan

const dbTables = async (db: SqlDatabase): Promise<Set<string>> =>
  new Set((await db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)).map((r) => r.name));

const hasWorkspaceColumn = (spec: RecordSpec): boolean => spec.scope === undefined;
const stagedWhere = (spec: RecordSpec): string => spec.scope ?? "workspace_id = ?";

/** Specs of the features an archive carries, in the topological order of their real foreign keys (parents first). */
export function insertOrder(features: ReadonlySet<ArchiveFeature>): RecordSpec[] {
  const specs = RECORD_SPECS.filter((s) => features.has(s.feature));
  const byRecord = new Map(specs.map((s) => [s.record, s]));
  const dependencies = new Map<string, Set<string>>();
  for (const spec of specs) {
    const needs = new Set<string>();
    for (const col of activeColumns(spec, features)) {
      if (col.ref && !col.logical && col.ref !== spec.record && byRecord.has(col.ref)) needs.add(col.ref);
    }
    dependencies.set(spec.record, needs);
  }
  const out: RecordSpec[] = [];
  const done = new Set<string>();
  while (out.length < specs.length) {
    const next = specs.find((s) => !done.has(s.record) && [...dependencies.get(s.record)!].every((d) => done.has(d)));
    if (!next) throw new Error("the foreign keys of the archive tables form a cycle");
    out.push(next);
    done.add(next.record);
  }
  return out;
}

/** Columns that reference the same table (a row must be written after the row it names). */
function selfReferences(spec: RecordSpec, features: ReadonlySet<ArchiveFeature>): string[] {
  return activeColumns(spec, features).filter((c) => c.ref === spec.record && !c.logical).map((c) => c.column);
}

/** Row-level topological order for self-referencing tables: a referenced row strictly before its referrers. */
function orderRows(spec: RecordSpec, records: ArchiveRecord[], features: ReadonlySet<ArchiveFeature>): ArchiveRecord[] {
  const columns = selfReferences(spec, features).map(camel);
  if (columns.length === 0) return records;
  const idField = spec.key[0]!;
  const byId = new Map(records.map((r) => [String(r[idField]), r]));
  const ordered: ArchiveRecord[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (record: ArchiveRecord): void => {
    const id = String(record[idField]);
    const seen = state.get(id);
    if (seen === "done") return;
    if (seen === "visiting") throw new UnprocessableError("a table references itself in a cycle", "REFERENCE_CYCLE");
    state.set(id, "visiting");
    for (const column of columns) {
      const parent = typeof record[column] === "string" ? byId.get(record[column] as string) : undefined;
      if (parent) visit(parent);
    }
    state.set(id, "done");
    ordered.push(record);
  };
  for (const record of [...records].sort((a, b) => (String(a[idField]) < String(b[idField]) ? -1 : 1))) visit(record);
  return ordered;
}

// ---------------------------------------------------------------- emptiness

/**
 * `a AND b AND c …` parses as a left-deep tree whose depth grows with the number of terms. D1 rejects expressions deeper than 100
 * ("Expression tree is too large"); node:sqlite allows 1000, which is how a long chain went unnoticed. Grouping the terms in
 * parentheses keeps the order (so positional `?` parameters still line up) and bounds the depth to about 16 per level.
 */
export function balancedAnd(parts: string[], width = 16): string {
  if (parts.length <= width) return parts.join(" AND ");
  const size = Math.ceil(parts.length / width);
  const groups: string[] = [];
  for (let i = 0; i < parts.length; i += size) groups.push(`(${balancedAnd(parts.slice(i, i + size), width)})`);
  return groups.join(" AND ");
}

/** SQL condition (one `?` per table: the workspace) that holds when the workspace has no rows but a fresh baseline. */
function emptinessCondition(specs: RecordSpec[], tables: Set<string>, workspaceId: string): { sql: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  const add = (sql: string) => {
    parts.push(sql);
    params.push(workspaceId);
  };
  for (const spec of specs) {
    if (!tables.has(spec.table)) continue;
    if (spec.table === "graph_revisions") add(`NOT EXISTS (SELECT 1 FROM graph_revisions WHERE workspace_id = ? AND NOT (seq = 0 AND kind = 'baseline' AND history_complete = 1))`);
    else if (spec.table === "graph_cursors") add(`NOT EXISTS (SELECT 1 FROM graph_cursors WHERE workspace_id = ? AND name <> 'last_seen')`);
    else add(`NOT EXISTS (SELECT 1 FROM ${spec.table} WHERE ${stagedWhere(spec)})`);
  }
  if (tables.has("proposal_creation_requests")) add(`NOT EXISTS (SELECT 1 FROM proposal_creation_requests WHERE workspace_id = ?)`);
  return { sql: balancedAnd(parts), params };
}

export async function isWorkspaceEmpty(db: SqlDatabase, workspaceId: string): Promise<boolean> {
  const tables = await dbTables(db);
  const condition = emptinessCondition(RECORD_SPECS, tables, workspaceId);
  const row = await db.first<{ empty: number }>(`SELECT CASE WHEN ${condition.sql} THEN 1 ELSE 0 END AS empty`, condition.params);
  return row?.empty === 1;
}

// ---------------------------------------------------------------- errors

const GUARD_FAILURE = /NOT NULL constraint failed: interchange_job_steps\.guard|UNIQUE constraint failed: interchange_job_steps/i;
const PUBLICATION_REFUSED = /constraint failed: interchange_publications\./i;
const PRIMARY_KEY_COLLISION = /UNIQUE constraint failed: (?!interchange_)|PRIMARY KEY constraint/i;

const messageOf = (error: unknown): string => {
  const parts: string[] = [];
  for (let current: unknown = error, depth = 0; current != null && depth < 4; depth++) {
    if (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(" | ");
};

class JobLostError extends Error {}
class PublicationRefusedError extends Error {}

// ---------------------------------------------------------------- the engine

interface Plan {
  specs: RecordSpec[];
  features: Set<ArchiveFeature>;
  /** One entry per guarded staging batch. */
  batches: Array<{ table: string; statements: SqlStatement[] }>;
  counts: Map<string, number>;
}

function buildPlan(
  manifestFeatures: readonly string[],
  records: Map<string, ArchiveRecord[]>,
  contents: Map<string, string>,
  stagingId: string,
  chunkRows: number,
): Plan {
  const features = new Set<ArchiveFeature>(["core", ...(manifestFeatures as ArchiveFeature[])]);
  const specs = insertOrder(features);
  const batches: Plan["batches"] = [];
  const counts = new Map<string, number>();
  for (const spec of specs) {
    const rows = orderRows(spec, records.get(spec.record) ?? [], features);
    counts.set(spec.record, rows.length);
    const columns = [...(hasWorkspaceColumn(spec) ? ["workspace_id"] : []), ...activeColumns(spec, features).map((c) => c.column), ...(spec.record === "source" ? ["content"] : [])];
    if (columns.length > MAX_PARAMS) throw new Error(`${spec.table} has more than ${MAX_PARAMS} columns`);
    const sql = `INSERT INTO ${spec.table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
    let current: SqlStatement[] = [];
    let bytes = 0;
    const flush = () => {
      if (current.length > 0) batches.push({ table: spec.table, statements: current });
      current = [];
      bytes = 0;
    };
    for (const record of rows) {
      const row = recordToRow(spec, record, features);
      const params: SqlValue[] = [];
      if (hasWorkspaceColumn(spec)) params.push(stagingId);
      for (const col of activeColumns(spec, features)) params.push(row[col.column] as SqlValue);
      if (spec.record === "source") {
        const text = contents.get(String(record.contentDigest));
        if (text === undefined) throw new Error("a source has no text in the archive");
        params.push(text);
      }
      const size = params.reduce<number>((sum, p) => sum + (typeof p === "string" ? p.length : 8), 0);
      if (current.length > 0 && (current.length >= chunkRows || bytes + size > MAX_BATCH_BYTES)) flush();
      current.push({ sql, params });
      bytes += size;
    }
    flush();
  }
  return { specs, features, batches, counts };
}

const stringifyError = (error: unknown): { code: string; message: string } => ({
  code: error instanceof UnprocessableError || error instanceof ConflictError ? error.code : error instanceof LimitExceededError ? error.code : "RESTORE_FAILED",
  message: error instanceof Error ? error.message : "restore failed",
});

/** Lease and ownership primitives shared by staging, verify, publish and cleanup batches. */
class JobBatches {
  step: number;
  constructor(
    private readonly deps: RestoreDeps,
    readonly jobId: string,
    private readonly token: string,
    firstStep: number,
  ) {
    this.step = firstStep;
  }

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private leaseMs(): number {
    return this.deps.leaseMs ?? DEFAULT_LEASE_MS;
  }

  /** Runs `statements` as one batch behind the ownership guard (status, token and a live lease), renewing the lease. */
  async run(phase: BatchInfo["phase"], expectStatus: string, statements: SqlStatement[], extras: { table?: string } = {}): Promise<void> {
    this.step += 1;
    if (this.deps.hooks?.beforeBatch) await this.deps.hooks.beforeBatch({ jobId: this.jobId, phase, step: this.step, ...(extras.table ? { table: extras.table } : {}) });
    const now = this.now();
    const nowIso = now.toISOString();
    const guard: SqlStatement = {
      sql: `INSERT INTO interchange_job_steps (job_id, step, guard, at) VALUES (?, ?, (SELECT 1 FROM interchange_jobs WHERE id = ? AND status = ? AND lease_token = ? AND lease_until > ?), ?)`,
      params: [this.jobId, this.step, this.jobId, expectStatus, this.token, nowIso, nowIso],
    };
    const renew: SqlStatement = {
      sql: `UPDATE interchange_jobs SET lease_until = ? WHERE id = ? AND lease_token = ?`,
      params: [new Date(now.getTime() + this.leaseMs()).toISOString(), this.jobId, this.token],
    };
    try {
      await this.deps.db.batch([guard, renew, ...statements]);
    } catch (error) {
      const message = messageOf(error);
      if (GUARD_FAILURE.test(message)) throw new JobLostError(message);
      throw error;
    }
  }
}

export async function restoreArchive(deps: RestoreDeps, request: RestoreRequest): Promise<RestoreResult> {
  if (request.confirm !== RESTORE_CONFIRMATION) throw new ValidationError(`confirm must be "${RESTORE_CONFIRMATION}": a restore writes a whole workspace`);
  if (typeof request.idempotencyKey !== "string" || !KEY_PATTERN.test(request.idempotencyKey)) {
    throw new ValidationError("idempotencyKey is required: 1-128 characters of [A-Za-z0-9._:-]");
  }
  const idempotencyKey = request.idempotencyKey;
  const limits = deps.limits ?? API_LIMITS;
  const db = deps.db;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => crypto.randomUUID());

  // ---- validation: nothing is written, and the database is not consulted (§6.2)
  const checked = await validateArchiveFiles(request.files, { limits, keepRecords: true });
  if (!checked.valid || !checked.manifest || !checked.parsed) {
    const limit = pureLimitFailure(checked.diagnostics);
    if (limit) throw new LimitExceededError(limit.limit?.name ?? "archive", limit.limit?.max ?? limits.archiveUncompressedBytes, limit.message);
    const errors = boundDiagnostics(checked.diagnostics.filter((d) => d.severity === "error"), limits.diagnostics);
    throw new UnprocessableError("the archive failed validation; nothing was written", errors.diagnostics[0]?.code ?? "SCHEMA_INVALID", {
      errors: errors.diagnostics,
      ...(errors.truncated ? { truncated: true, total: errors.total } : {}),
    });
  }
  if (checked.level !== "full" || checked.deferred.length > 0) {
    throw new UnprocessableError(`the archive could not be validated in full (${checked.deferred.join(", ")}), and a restore only writes what was; nothing was written`, "ARCHIVE_NOT_FULLY_VALIDATED", { deferred: checked.deferred });
  }
  const manifest = checked.manifest;
  const { records, contents } = checked.parsed;

  // ---- jobs that were left behind are cleaned first (bounded), so their idempotency keys and staged IDs are free
  await cleanupExpiredJobs(deps, { max: deps.expiredJobsPerRequest ?? 5 });

  // ---- idempotency (§6.7)
  const requestHash = await digestOf({ endpoint: "POST /api/interchange/restores", targetWorkspace: deps.workspaceId, artifactKind: "archive", artifactIdentity: manifest.manifestDigest, options: {} });
  const replay = await replayOf(db, deps.workspaceId, idempotencyKey, requestHash);
  if (replay) return replay;

  // ---- target and database must be able to take the archive
  const tables = await dbTables(db);
  for (const feature of manifest.features) {
    const owners = RECORD_SPECS.filter((s) => s.feature === feature);
    if (owners.some((s) => !tables.has(s.table))) {
      throw new UnprocessableError(`the archive carries ${feature} data and this database has no table for it (apply the pending migrations first)`, "FEATURE_UNAVAILABLE");
    }
  }
  if (!(await isWorkspaceEmpty(db, deps.workspaceId))) {
    throw new ConflictError("the target workspace is not empty; a restore only writes an empty workspace (use reviewed import for a workspace that has data)", "WORKSPACE_NOT_EMPTY");
  }

  const jobId = newId();
  const stagingId = `${STAGING_PREFIX}${jobId}`;
  const plan = buildPlan(manifest.features, records, contents, stagingId, deps.chunkRows ?? DEFAULT_CHUNK_ROWS);
  if (plan.batches.length > limits.restoreBatches) {
    throw new LimitExceededError("restoreBatches", limits.restoreBatches, `this archive needs ${plan.batches.length} write batches; the limit here is ${limits.restoreBatches}. Restore it with the CLI`);
  }
  const collisions = await countCollisions(db, plan.specs, records);
  if (collisions > 0) {
    throw new ConflictError(`${collisions} rows of this archive already exist in this database under other IDs' owners; an archive can only be restored into a database that does not hold them (restore into a separate database)`, "ID_COLLISION", { count: collisions });
  }

  // ---- the job row reserves the idempotency key and the staging workspace
  const token = newId();
  const created = now();
  try {
    await db.batch([
      {
        sql: `INSERT INTO interchange_jobs (id, workspace_id, kind, status, lease_token, lease_until, artifact_kind, format_version, artifact_digest, artifact_namespace, declared_base, idempotency_key, request_hash, staging_workspace_id, report, created_at)
              VALUES (?, ?, 'restore', 'staging', ?, ?, 'archive', ?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
        params: [
          jobId, deps.workspaceId, token, new Date(created.getTime() + (deps.leaseMs ?? DEFAULT_LEASE_MS)).toISOString(), manifest.formatVersion, manifest.manifestDigest,
          manifest.namespace, JSON.stringify(manifest.head), idempotencyKey, requestHash, stagingId, created.toISOString(),
        ],
      },
    ]);
  } catch (error) {
    if (/UNIQUE constraint failed: interchange_jobs/i.test(messageOf(error))) {
      const raced = await replayOf(db, deps.workspaceId, idempotencyKey, requestHash);
      if (raced) return raced;
    }
    throw error;
  }

  const batches = new JobBatches(deps, jobId, token, 0);
  let status = "staging";
  try {
    // ---- staging (§6.4): guarded chunks under the staging workspace id
    for (const batch of plan.batches) await batches.run("stage", "staging", batch.statements, { table: batch.table });

    // ---- verification (§6.5): the staged copy, re-exported, must be the archive
    const stagedExport = await exportArchiveFiles(
      { db, workspaceId: stagingId, repo: undefined as never, namespaces: undefined as never, limits },
      { deterministic: true, staged: { namespace: manifest.namespace, features: manifest.features } },
    );
    if (stagedExport.manifest.contentDigest !== manifest.contentDigest) {
      throw new UnprocessableError("the staged copy does not reproduce the archive (digest mismatch); the target was not touched", "RESTORE_VERIFY_FAILED");
    }
    const counts = await stagedCounts(db, plan.specs, stagingId);
    for (const spec of plan.specs) {
      if (counts.get(spec.table) !== plan.counts.get(spec.record)) {
        throw new UnprocessableError(`the staged copy has ${counts.get(spec.table)} ${spec.table} rows, the archive ${plan.counts.get(spec.record)}; the target was not touched`, "RESTORE_VERIFY_FAILED");
      }
    }
    const countsJson = JSON.stringify(Object.fromEntries(counts));
    await batches.run("verify", "staging", [
      { sql: `UPDATE interchange_jobs SET status = 'verified', verified_digest = ?, verified_counts = ? WHERE id = ?`, params: [manifest.contentDigest, countsJson, jobId] },
    ]);
    status = "verified";

    // ---- publication (§6.5): one atomic batch
    const result: RestoreResult = {
      jobId,
      status: "published",
      workspaceId: deps.workspaceId,
      namespace: manifest.namespace,
      contentDigest: manifest.contentDigest,
      manifestDigest: manifest.manifestDigest,
      head: { seq: manifest.head.seq, revisionId: manifest.head.revisionId },
      counts: Object.fromEntries(plan.counts),
      replayed: false,
    };
    await publish(deps, batches, { tables, plan, stagingId, counts, manifest, result, token });
    return result;
  } catch (error) {
    // A simulated crash stops the process on the spot (nothing is cleaned); a lost lease means someone else owns the job now.
    if (error instanceof RestoreCrash) throw error;
    if (error instanceof JobLostError) throw new ConflictError("this restore lost its lease (it was cleaned up or taken over); the target was not touched", "JOB_LOST");
    const mapped = mapFailure(error);
    // If the owner cannot clean up now (the database is failing too), the job stays cleanable: its lease runs out and any
    // later restore request or `egf cleanup` finishes the work. The original failure is what the caller must see.
    await cleanupJob(deps, { id: jobId, status, token, staging: stagingId }, { kind: "owner" }, stringifyError(mapped)).catch((cleanupError) => {
      if (cleanupError instanceof RestoreCrash) throw cleanupError;
    });
    throw mapped;
  }
}

function mapFailure(error: unknown): unknown {
  const message = messageOf(error);
  if (error instanceof PublicationRefusedError) return new ConflictError("the target workspace is no longer empty, or the verified copy changed, since the restore was verified; nothing was published", "WORKSPACE_NOT_EMPTY");
  if (error instanceof UnprocessableError || error instanceof ConflictError || error instanceof LimitExceededError) return error;
  if (PRIMARY_KEY_COLLISION.test(message)) return new ConflictError("rows of this archive appeared in this database while it was being restored; nothing was published", "ID_COLLISION");
  return error;
}

async function replayOf(db: SqlDatabase, workspaceId: string, key: string, requestHash: string): Promise<RestoreResult | null> {
  const job = await db.first<JobRow>(`SELECT * FROM interchange_jobs WHERE workspace_id = ? AND idempotency_key = ?`, [workspaceId, key]);
  if (!job) return null;
  if (job.request_hash !== requestHash) {
    throw new UnprocessableError("this idempotency key was used for a different archive or request", "IDEMPOTENCY_KEY_REUSED");
  }
  if (job.status === "published") {
    const stored = (JSON.parse(job.report) as { result?: RestoreResult }).result;
    if (stored) return { ...stored, replayed: true };
  }
  throw new ConflictError("a restore with this idempotency key is still in progress", "JOB_IN_PROGRESS", { jobId: job.id, status: job.status });
}

/** Rows of the archive whose global primary key already exists in this database, in any workspace (§6.1). */
async function countCollisions(db: SqlDatabase, specs: RecordSpec[], records: Map<string, ArchiveRecord[]>): Promise<number> {
  const statements: SqlStatement[] = [];
  for (const spec of specs) {
    const info = await db.all<{ name: string; pk: number }>(`PRAGMA table_info(${spec.table})`);
    const keys = info.filter((c) => c.pk > 0);
    // Keys that include the workspace are per workspace; composite keys of owned rows follow their owners' IDs.
    if (keys.length !== 1 || keys[0]!.name === "workspace_id") continue;
    const field = camel(keys[0]!.name);
    const ids = (records.get(spec.record) ?? []).map((r) => String(r[field]));
    for (let i = 0; i < ids.length; i += MAX_PARAMS) {
      const chunk = ids.slice(i, i + MAX_PARAMS);
      statements.push({ sql: `SELECT COUNT(*) AS n FROM ${spec.table} WHERE ${keys[0]!.name} IN (${chunk.map(() => "?").join(", ")})`, params: chunk });
    }
  }
  let total = 0;
  for (let i = 0; i < statements.length; i += 50) {
    const results = await db.readBatch(statements.slice(i, i + 50));
    for (const result of results) total += Number((result.rows[0] as { n: number } | undefined)?.n ?? 0);
  }
  return total;
}

async function stagedCounts(db: SqlDatabase, specs: RecordSpec[], stagingId: string): Promise<Map<string, number>> {
  const results = await db.readBatch(specs.map((s) => ({ sql: `SELECT COUNT(*) AS n FROM ${s.table} WHERE ${stagedWhere(s)}`, params: [stagingId] })));
  return new Map(specs.map((s, i) => [s.table, Number((results[i]!.rows[0] as { n: number }).n)]));
}

interface PublishContext {
  tables: Set<string>;
  plan: Plan;
  stagingId: string;
  counts: Map<string, number>;
  manifest: NonNullable<Awaited<ReturnType<typeof validateArchiveFiles>>["manifest"]>;
  result: RestoreResult;
  token: string;
}

const DERIVED_INDEX_TABLES = ["graph_search_terms", "graph_search_index_state", "graph_source_lines"] as const;

async function publish(deps: RestoreDeps, batches: JobBatches, ctx: PublishContext): Promise<void> {
  const { plan, tables, stagingId, counts, manifest, result } = ctx;
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const target = deps.workspaceId;
  // Emptiness of the target, and the staged copy still being exactly what was verified.
  const empty = emptinessCondition(RECORD_SPECS, tables, target);
  const staged = plan.specs.map((s) => `(SELECT COUNT(*) FROM ${s.table} WHERE ${stagedWhere(s)}) = ${Number(counts.get(s.table))}`);
  const guardSql = `(SELECT 1 WHERE ${balancedAnd([`(${empty.sql})`, ...staged])})`;
  const guardParams = [...empty.params, ...plan.specs.map(() => stagingId)];
  if (guardParams.length > MAX_PARAMS - 4) throw new Error("the publication guard needs too many parameters");

  const statements: SqlStatement[] = [
    { sql: `INSERT INTO interchange_publications (job_id, target_workspace_id, guard, published_at) VALUES (?, ?, ${guardSql}, ?)`, params: [batches.jobId, target, ...guardParams, nowIso] },
    // The target's fresh baseline and `last_seen` cursor are the only rows the guard allows; the archive brings its own.
    { sql: `DELETE FROM graph_cursors WHERE workspace_id = ?`, params: [target] },
    { sql: `DELETE FROM graph_revisions WHERE workspace_id = ?`, params: [target] },
    // The derived index (#20) is not restored: the restored workspace starts uninitialized and rebuilds it.
    ...DERIVED_INDEX_TABLES.filter((t) => tables.has(t)).map((t) => ({ sql: `DELETE FROM ${t} WHERE workspace_id = ?`, params: [target] })),
    ...plan.specs.filter(hasWorkspaceColumn).map((s) => ({ sql: `UPDATE ${s.table} SET workspace_id = ? WHERE workspace_id = ?`, params: [target, stagingId] })),
    {
      sql: `INSERT INTO workspaces (workspace_id, namespace, origin, restored_from, created_at) VALUES (?, ?, 'restored', ?, ?)
            ON CONFLICT (workspace_id) DO UPDATE SET namespace = excluded.namespace, origin = 'restored', restored_from = excluded.restored_from`,
      params: [target, manifest.namespace, JSON.stringify({ jobId: batches.jobId, contentDigest: manifest.contentDigest, generator: manifest.generator, archiveHead: manifest.head, features: manifest.features, restoredAt: nowIso }), nowIso],
    },
    {
      sql: `UPDATE interchange_jobs SET status = 'published', lease_token = NULL, lease_until = NULL, finished_at = ?, report = ? WHERE id = ?`,
      params: [nowIso, JSON.stringify({ result }), batches.jobId],
    },
  ];
  try {
    await batches.run("publish", "verified", statements);
  } catch (error) {
    if (PUBLICATION_REFUSED.test(messageOf(error))) throw new PublicationRefusedError(messageOf(error));
    throw error;
  }
}

// ---------------------------------------------------------------- cleanup (§6.3)

const CLEANABLE = ["validating", "staging", "verified", "abandoned"] as const;

export interface CleanupSummary {
  /** Jobs this call cleaned to the end. */
  cleaned: string[];
  /** Jobs whose cleanup could not finish here (another owner was ahead, or a failure; they stay cleanable). */
  skipped: string[];
}

/** Claims and cleans restore jobs whose lease expired, at most `max` per call. */
export async function cleanupExpiredJobs(deps: RestoreDeps, options: { max?: number } = {}): Promise<CleanupSummary> {
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const jobs = await deps.db.all<JobRow>(
    `SELECT * FROM interchange_jobs WHERE kind = 'restore' AND status IN (${CLEANABLE.map(() => "?").join(", ")}) AND lease_until < ? ORDER BY created_at LIMIT ?`,
    [...CLEANABLE, now, options.max ?? 5],
  );
  const summary: CleanupSummary = { cleaned: [], skipped: [] };
  for (const job of jobs) {
    try {
      const outcome = await cleanupJobRow(deps, job);
      (outcome === "cleaned" ? summary.cleaned : summary.skipped).push(job.id);
    } catch (error) {
      if (error instanceof RestoreCrash) throw error;
      summary.skipped.push(job.id);
    }
  }
  return summary;
}

/**
 * Claims one expired job exactly as read (a job that has moved on since fails the claim: `lost`) and cleans it.
 * Exposed for `egf cleanup` and for tests that drive a cleaner from a stale read.
 */
export function cleanupJobRow(deps: RestoreDeps, job: Pick<JobRow, "id" | "status" | "lease_token" | "staging_workspace_id">): Promise<"cleaned" | "lost"> {
  return cleanupJob(
    deps,
    { id: job.id, status: job.status, token: job.lease_token, staging: job.staging_workspace_id ?? `${STAGING_PREFIX}${job.id}` },
    { kind: "expired" },
    { code: "LEASE_EXPIRED", message: "the restore did not finish before its lease expired; its staged rows were removed" },
  );
}

interface CleanupTarget {
  id: string;
  /** The status the cleaner read (and expects to still hold when it claims). */
  status: string;
  /** The token the cleaner read (null when the job has none). */
  token: string | null;
  staging: string;
}

/**
 * Takes ownership of a job (an owner abandons its own; a cleaner takes an expired one), then removes the staged rows in
 * guarded chunks, children first, and finishes with a guard that proves none are left. Returns `lost` when someone else
 * (a publication, another cleaner) got there first.
 */
async function cleanupJob(
  deps: RestoreDeps,
  job: CleanupTarget,
  how: { kind: "owner" | "expired" },
  reason: { code: string; message: string },
): Promise<"cleaned" | "lost"> {
  const db = deps.db;
  const now = () => (deps.now ?? (() => new Date()))();
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const tables = await dbTables(db);
  const all = insertOrder(new Set<ArchiveFeature>(["core", "conversations", "map-placements"])).filter((s) => tables.has(s.table));
  const cleaningOrder = [...all].reverse();

  const last = await db.first<{ m: number | null }>(`SELECT MAX(step) AS m FROM interchange_job_steps WHERE job_id = ?`, [job.id]);
  const mine = newId();
  const batches = new JobBatches(deps, job.id, mine, Number(last?.m ?? 0));

  // Claim: the guard names the state the cleaner saw, so a job that moved on (published, taken over) fails it.
  const claimAt = now();
  const claimLease = new Date(claimAt.getTime() + leaseMs).toISOString();
  const claimGuardSql =
    how.kind === "owner"
      ? `(SELECT 1 FROM interchange_jobs WHERE id = ? AND status = ? AND lease_token IS ? AND lease_until > ?)`
      : `(SELECT 1 FROM interchange_jobs WHERE id = ? AND status = ? AND lease_token IS ? AND lease_until < ?)`;
  batches.step += 1;
  if (deps.hooks?.beforeBatch) await deps.hooks.beforeBatch({ jobId: job.id, phase: "claim", step: batches.step });
  try {
    await db.batch([
      { sql: `INSERT INTO interchange_job_steps (job_id, step, guard, at) VALUES (?, ?, ${claimGuardSql}, ?)`, params: [job.id, batches.step, job.id, job.status, job.token, claimAt.toISOString(), claimAt.toISOString()] },
      { sql: `UPDATE interchange_jobs SET status = 'abandoned', lease_token = ?, lease_until = ? WHERE id = ?`, params: [mine, claimLease, job.id] },
    ]);
  } catch (error) {
    if (GUARD_FAILURE.test(messageOf(error))) return "lost";
    throw error;
  }

  try {
    for (const spec of cleaningOrder) {
      const self = selfReferences(spec, new Set<ArchiveFeature>(["core", "conversations", "map-placements"]));
      const idColumn = spec.key[0] ? spec.key[0].replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`) : "rowid";
      // A self-referencing table loses rows no remaining row points at first, so a chunk never orphans a reference.
      const leaves = self.map((col) => ` AND NOT EXISTS (SELECT 1 FROM ${spec.table} AS child WHERE child.${col} = t.${idColumn})`).join("");
      for (;;) {
        const remaining = await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${spec.table} WHERE ${stagedWhere(spec)}`, [job.staging]);
        if (!remaining || Number(remaining.n) === 0) break;
        await batches.run("clean", "abandoned", [
          {
            sql: `DELETE FROM ${spec.table} WHERE rowid IN (SELECT rowid FROM ${spec.table} AS t WHERE ${stagedWhere(spec)}${leaves} LIMIT ${DELETE_CHUNK})`,
            params: [job.staging],
          },
        ], { table: spec.table });
      }
    }

    // Finish: the guard also proves that no staged row is left; only then is the key released.
    const none = all.map((s) => `NOT EXISTS (SELECT 1 FROM ${s.table} WHERE ${stagedWhere(s)})`).join(" AND ");
    const finishAt = now();
    batches.step += 1;
    if (deps.hooks?.beforeBatch) await deps.hooks.beforeBatch({ jobId: job.id, phase: "finish", step: batches.step });
    await db.batch([
      {
        sql: `INSERT INTO interchange_job_steps (job_id, step, guard, at) VALUES (?, ?, (SELECT 1 FROM interchange_jobs WHERE id = ? AND status = 'abandoned' AND lease_token = ? AND lease_until > ? AND ${none}), ?)`,
        params: [job.id, batches.step, job.id, mine, finishAt.toISOString(), ...all.map(() => job.staging), finishAt.toISOString()],
      },
      {
        sql: `UPDATE interchange_jobs SET status = 'failed', idempotency_key = NULL, lease_token = NULL, lease_until = NULL, finished_at = ?, report = ? WHERE id = ?`,
        params: [finishAt.toISOString(), JSON.stringify({ error: reason }), job.id],
      },
    ]);
    return "cleaned";
  } catch (error) {
    if (error instanceof JobLostError) return "lost";
    throw error;
  }
}

