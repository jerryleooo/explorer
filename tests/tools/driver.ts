import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { D1SqlDatabase } from "../../src/storage/d1";
import { GraphQueryService } from "../../src/retrieval/service";
import { RetrievalError } from "../../src/retrieval/errors";
import { SqlGraphRepository } from "../../src/storage/sqlGraphRepository";
import dev from "../../worker/dev";
import deployed from "../../worker/index";
import type { Hono } from "hono";
import { D1Shim } from "../d1Shim";
import { NodeSqliteDatabase } from "../nodeSqlite";
import { openFixtureCopy } from "../fixtures/retrievalDb";
import type { RetrievalFixture } from "../fixtures/retrievalFixture";

/** The deployed entry with no Access configuration: every graph route must be 503 AUTH_NOT_CONFIGURED. */
export async function deployedEntryStatus(path: string): Promise<{ status: number; code: string | null }> {
  const res = await (deployed as unknown as Hono).request(`http://localhost/api/graph/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, {});
  const body = (await res.json().catch(() => null)) as { code?: string } | null;
  return { status: res.status, code: body?.code ?? null };
}

export type DriverName = "node" | "d1shim" | "local-d1";

export interface Reply {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface Driver {
  readonly name: DriverName;
  readonly authMode: "dev-entry";
  readonly fixture: RetrievalFixture;
  /** A graph read, as the web app issues it: `POST /api/graph/<op>`. */
  post(op: "search" | "context" | "nodes" | "neighborhood" | "evidence", body: Record<string, unknown>): Promise<Reply>;
  /** The same read with an unrelated accepted edit committed between rounds 1 and 2 (just before the request where no barrier exists). */
  postWithBarrier(op: "search" | "context" | "nodes" | "neighborhood" | "evidence", body: Record<string, unknown>, edit: () => Promise<unknown>): Promise<{ reply: Reply; barrier: "between-rounds" | "before-request" }>;
  /** `PATCH /api/nodes/:id`. */
  patchNode(id: string, patch: Record<string, unknown>): Promise<Reply>;
  head(): Promise<number>;
  /** SHA-256 over every row of every table, indexes included. */
  tableHash(): Promise<string>;
  /** Statements sent by the read path since the last call (empty where the driver cannot observe them). */
  takeStatementLog(): string[];
  /** Total rows of `graph_search_terms` etc., for the artifacts. */
  close(): Promise<void>;
}

export function hashTables(sqlite: DatabaseSync): string {
  const h = createHash("sha256");
  const tables = (sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name`).all() as Array<{ name: string }>).map((t) => t.name);
  for (const t of tables) {
    h.update(`#${t}\n`);
    for (const row of sqlite.prepare(`SELECT * FROM ${t} ORDER BY rowid`).iterate()) h.update(JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
  }
  return h.digest("hex");
}

const OPS = { search: "search", context: "retrieveContext", nodes: "getNodes", neighborhood: "getNeighborhood", evidence: "getEvidence" } as const;

async function viaService(svc: GraphQueryService, op: keyof typeof OPS, body: Record<string, unknown>): Promise<Reply> {
  const ctx = { workspaceId: "default", principal: { kind: "user" as const, id: "local" } };
  try {
    return { status: 200, body: await (svc[OPS[op]] as (c: unknown, b: unknown) => Promise<unknown>)(ctx, body) };
  } catch (err) {
    if (err instanceof RetrievalError) return { status: err.status, body: { error: { code: err.code, details: err.details } } };
    throw err;
  }
}

/** In-process, `SqlGraphRepository` + `GraphQueryService` over node:sqlite directly. */
export async function nodeDriver(): Promise<Driver> {
  const { db, fixture } = await openFixtureCopy();
  const repo = new SqlGraphRepository(db, { workspaceId: "default" });
  const log: string[] = [];
  const spy = {
    all: (s: string, p?: never) => db.all(s, p),
    first: (s: string, p?: never) => db.first(s, p),
    batch: (s: never) => db.batch(s),
    readBatch: async (s: Array<{ sql: string; params?: unknown[] }>) => {
      for (const x of s) log.push(x.sql.replace(/\s+/g, " ").slice(0, 160));
      return db.readBatch(s as never);
    },
  } as unknown as NodeSqliteDatabase;
  return {
    name: "node",
    authMode: "dev-entry",
    fixture,
    post: (op, body) => viaService(new GraphQueryService(spy), op, body),
    async postWithBarrier(op, body, edit) {
      let done = false;
      const svc = new GraphQueryService(spy, {
        betweenRounds: async ({ round }) => {
          if (round === 2 && !done) {
            done = true;
            await edit();
          }
        },
      });
      const reply = await viaService(svc, op, body);
      if (!done) await edit();
      return { reply, barrier: "between-rounds" };
    },
    async patchNode(id, patch) {
      try {
        return { status: 200, body: await repo.updateNode(id, patch as never) };
      } catch (err) {
        return { status: 500, body: { error: String(err) } };
      }
    },
    head: async () => (await repo.getHead()).seq,
    tableHash: async () => hashTables(db.db),
    takeStatementLog: () => log.splice(0),
    close: async () => undefined,
  };
}

/** The real Hono app over a D1-shaped shim (`D1Shim`), called like a Worker with `app.request`. */
export async function d1ShimDriver(): Promise<Driver> {
  const { db, fixture } = await openFixtureCopy();
  const shim = new D1Shim({ sqlite: db.db, skipMigrations: true });
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const log: string[] = [];
  let hook: ((n: number) => Promise<void>) | null = null;
  let reads = 0;
  shim.beforeBatch = async (statements) => {
    const selects = statements.length > 0 && statements.every((s) => /^\s*(SELECT|WITH)\b/i.test(s.sql));
    if (!selects) return;
    for (const s of statements) log.push(s.sql.replace(/\s+/g, " ").slice(0, 160));
    reads += 1;
    if (hook) await hook(reads);
  };
  const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    const res = await (dev as unknown as Hono).request(`http://localhost/api${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()), { workspaceId: "default" });
  return {
    name: "d1shim",
    authMode: "dev-entry",
    fixture,
    post: (op, body) => call("POST", `/graph/${op}`, body),
    async postWithBarrier(op, body, edit) {
      reads = 0;
      let fired = false;
      hook = async (n) => {
        // The writer's own batches and the first query batch are not "rounds": round 2 is the second SELECT-only batch of this request.
        if (n === 2 && !fired) {
          fired = true;
          hook = null;
          await edit();
        }
      };
      try {
        const reply = await call("POST", `/graph/${op}`, body);
        if (!fired) await edit();
        return { reply, barrier: fired ? "between-rounds" : "before-request" };
      } finally {
        hook = null;
      }
    },
    patchNode: (id, patch) => call("PATCH", `/nodes/${id}`, patch),
    head: async () => (await repo.getHead()).seq,
    tableHash: async () => hashTables(shim.sqlite),
    takeStatementLog: () => log.splice(0),
    close: async () => undefined,
  };
}
