import { GrantStore, agentaabEndUserId, runtimeUserHash, type MintInput } from "../../src/agentTools/grantStore";
import { createApp } from "../../worker/app";
import { localIdentity } from "../../worker/auth/localIdentity";
import { LOCAL_USER, localToolsOptions, membershipAuthorizer } from "../../worker/auth/localTools";
import { D1Shim } from "../d1Shim";
import { SqlGraphRepository } from "../../src/storage/sqlGraphRepository";
import type { ToolName } from "../../src/agentTools/catalog";
import { openFixtureCopy } from "./retrievalDb";
import type { ToolsOptions } from "../../worker/tools";

export const USER_B = "user-b@explorer.invalid";
export const APP_SLUG = "explorer-organize";

export interface Harness {
  app: ReturnType<typeof createApp>;
  env: Env;
  db: Awaited<ReturnType<typeof openFixtureCopy>>["db"];
  fixture: Awaited<ReturnType<typeof openFixtureCopy>>["fixture"];
  shim: D1Shim;
  store: GrantStore;
  repo: SqlGraphRepository;
  authorizer: ReturnType<typeof membershipAuthorizer>;
  clock: { now: () => Date; advance(ms: number): void };
  request(method: string, path: string, init?: { headers?: Record<string, string>; body?: unknown; raw?: string }): Promise<Response>;
  rest(token: string | null, name: string, args: unknown, headers?: Record<string, string>): Promise<Response>;
  /** Mints through Explorer's internal function, as #9 does for its own runs. */
  mintLocal(tools?: ToolName[], extra?: Partial<MintInput>): ReturnType<GrantStore["mint"]>;
  mintAgentaab(mode: "prebound" | "bind", opts?: { tools?: ToolName[]; principalId?: string; runId?: string; clientRunId?: string; limits?: MintInput["limits"] }): Promise<{ minted: Awaited<ReturnType<GrantStore["mint"]>>; runId: string; headers: Record<string, string>; userHash: string }>;
  tableHashes(): Record<string, string>;
}

const READ_TOOLS: ToolName[] = ["graph_search", "graph_get_nodes", "graph_get_neighborhood", "graph_get_evidence"];

export async function toolsHarness(options: { tools?: Partial<ToolsOptions>; service?: ToolsOptions["service"] } = {}): Promise<Harness> {
  const { db, fixture } = await openFixtureCopy();
  const shim = new D1Shim({ sqlite: db.db, skipMigrations: true });
  const env = { DB: shim.asD1Database() } as unknown as Env;
  let t = Date.parse("2026-12-10T00:00:00.000Z");
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const authorizer = membershipAuthorizer({ [LOCAL_USER.principalId]: ["default"], [USER_B]: ["ws-b"] });
  const app = createApp(localIdentity(), { tools: localToolsOptions({ authorizer, overrides: { now: clock.now, service: options.service, ...options.tools } }) });
  const store = new GrantStore(db, { now: clock.now });
  const repo = new SqlGraphRepository(db, { workspaceId: "default", maintainSearchIndex: false });
  const request: Harness["request"] = async (method, path, init = {}) =>
    app.request(`http://localhost${path}`, { method, headers: { ...(init.body !== undefined || init.raw !== undefined ? { "content-type": "application/json" } : {}), ...init.headers }, body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)) }, env);
  const rest: Harness["rest"] = (token, name, args, headers = {}) =>
    request("POST", `/api/v1/tools/${name}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: args });
  const mintLocal: Harness["mintLocal"] = (tools = READ_TOOLS, extra = {}) => store.mint({ workspaceId: "default", principalId: LOCAL_USER.principalId, tools, runRef: { issuer: "local" }, ...extra });
  const mintAgentaab: Harness["mintAgentaab"] = async (mode, opts = {}) => {
    const principalId = opts.principalId ?? LOCAL_USER.principalId;
    const userHash = await runtimeUserHash(APP_SLUG, await agentaabEndUserId(principalId));
    const runId = opts.runId ?? `run_${Math.random().toString(36).slice(2, 12)}`;
    const minted = await store.mint({
      workspaceId: principalId === USER_B ? "ws-b" : "default",
      principalId,
      tools: opts.tools ?? READ_TOOLS,
      limits: opts.limits,
      runRef: { issuer: "agentaab", appSlug: APP_SLUG, agentaabUserHash: userHash, ...(mode === "prebound" ? { runId } : {}) },
      ...(mode === "bind" ? { clientRunId: opts.clientRunId ?? `crid_${runId}` } : {}),
    });
    return { minted, runId, userHash, headers: { "x-local-caller": "service", "x-agentaab-run-id": runId, "x-agentaab-user-hash": userHash } };
  };
  const tableHashes = () => {
    const names = (db.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name).filter((n) => n !== "agent_tool_grants" && n !== "agent_tool_audit");
    const out: Record<string, string> = {};
    for (const n of names) out[n] = JSON.stringify(db.db.prepare(`SELECT * FROM "${n}" ORDER BY rowid`).all());
    return out;
  };
  return { app, env, db, fixture, shim, store, repo, authorizer, clock, request, rest, mintLocal, mintAgentaab, tableHashes };
}
