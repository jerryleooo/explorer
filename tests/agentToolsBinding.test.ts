import { beforeAll, describe, expect, it } from "vitest";
import { agentaabEndUserId, runtimeUserHash, scopeDigest } from "../src/agentTools/grantStore";
import { APP_SLUG, USER_B, toolsHarness, type Harness } from "./fixtures/toolsHarness";

let h: Harness;
beforeAll(async () => {
  h = await toolsHarness();
}, 120_000);
const json = async (res: Response) => (await res.json()) as any;
const code = async (res: Response) => [res.status, (await json(res)).code] as const;

const bindBody = (g: Awaited<ReturnType<Harness["mintAgentaab"]>>, over: Record<string, unknown> = {}) => ({
  run_id: g.runId,
  client_run_id: g.minted.grant.clientRunId,
  bind_secret: g.minted.bindSecret,
  app_slug: APP_SLUG,
  runtime_user_hash: g.userHash,
  ...over,
});
const bindHeaders = (g: Awaited<ReturnType<Harness["mintAgentaab"]>>, extra: Record<string, string> = {}) => ({ ...g.headers, authorization: `Bearer ${g.minted.token}`, ...extra });
const doBind = (g: Awaited<ReturnType<Harness["mintAgentaab"]>>, over: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  h.request("POST", `/api/v1/grants/${g.minted.grant.id}/bind`, { headers: bindHeaders(g, headers), body: bindBody(g, over) });
const call = (g: Awaited<ReturnType<Harness["mintAgentaab"]>>, headers: Record<string, string> = {}) =>
  h.rest(g.minted.token, "graph_get_nodes", { ids: ["hub"] }, { ...g.headers, "x-agentaab-tool-call-id": "tc_0001", ...headers });

describe("explicit_bind_proof (§4.3)", () => {
  it("is unusable until bound; the token alone cannot bind; a correct bind returns the issuer receipt", async () => {
    const g = await h.mintAgentaab("bind");
    expect(await code(await call(g))).toEqual([403, "GRANT_NOT_BOUND"]);
    expect(await code(await h.request("GET", "/api/v1/tools", { headers: { authorization: `Bearer ${g.minted.token}`, ...g.headers } }))).toEqual([403, "GRANT_NOT_BOUND"]);
    // The bearer without the bind secret does not bind.
    expect(await code(await doBind(g, { bind_secret: "egb_wrong" }))).toEqual([403, "GRANT_BINDING_PROOF_INVALID"]);
    expect(await code(await doBind(g, { client_run_id: "crid_other_run" }))).toEqual([403, "GRANT_BINDING_PROOF_INVALID"]);
    expect(await code(await doBind(g, { app_slug: "other-app" }))).toEqual([403, "GRANT_BINDING_PROOF_INVALID"]);
    const fresh = await h.store.getById(g.minted.grant.id);
    expect(fresh!.runId).toBeNull();
    expect(fresh!.bindProofHash).not.toBeNull();

    const ok = await doBind(g);
    expect(ok.status).toBe(200);
    const receipt = await json(ok);
    expect(receipt).toMatchObject({
      bound: true,
      grant_id: g.minted.grant.id,
      run_id: g.runId,
      app_slug: APP_SLUG,
      runtime_user_hash: g.userHash,
      audience: "explorer-tools/v1",
      resource_scope_digest: await scopeDigest("default", g.minted.grant.principalId),
      revision: g.minted.grant.revision,
      allowed_tool_ids: g.minted.grant.tools,
      expires_at: g.minted.grant.expiresAt,
    });
    const after = await h.store.getById(g.minted.grant.id);
    expect(after).toMatchObject({ runId: g.runId, bindProofHash: null });
    expect((await call(g)).status).toBe(200);
  });

  it("is single-use: concurrent binds yield exactly one 200 and the rest GRANT_ALREADY_BOUND", async () => {
    const g = await h.mintAgentaab("bind");
    const results = await Promise.all([doBind(g), doBind(g), doBind(g)]);
    const codes = await Promise.all(results.map(async (r) => (r.status === 200 ? "ok" : (await json(r)).code)));
    expect(codes.filter((c) => c === "ok")).toHaveLength(1);
    expect(codes.filter((c) => c === "GRANT_ALREADY_BOUND")).toHaveLength(2);
    expect(await code(await doBind(g, { run_id: "run_other" }, { "x-agentaab-run-id": "run_other" }))).toEqual([409, "GRANT_ALREADY_BOUND"]);
  });

  it("refuses after the 60 s deadline", async () => {
    const g = await h.mintAgentaab("bind");
    h.clock.advance(61_000);
    expect(await code(await doBind(g))).toEqual([403, "GRANT_BINDING_EXPIRED"]);
  });

  it("checks header/body consistency, strict body, size and the caller before any mutation", async () => {
    const g = await h.mintAgentaab("bind");
    expect(await code(await doBind(g, {}, { "x-agentaab-run-id": "run_mismatch" }))).toEqual([400, "INVALID_ARGS"]);
    expect(await code(await doBind(g, {}, { "x-agentaab-user-hash": "deadbeef" }))).toEqual([400, "INVALID_ARGS"]);
    expect(await code(await doBind(g, { extra: 1 }))).toEqual([400, "INVALID_ARGS"]);
    const big = await h.request("POST", `/api/v1/grants/${g.minted.grant.id}/bind`, { headers: bindHeaders(g), raw: JSON.stringify({ pad: "x".repeat(3000) }) });
    expect(await code(big)).toEqual([413, "INPUT_TOO_LARGE"]);
    // A user caller (even the owner) is not a dispatcher.
    expect(await code(await doBind(g, {}, { "x-local-caller": "user" }))).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    // Another grant's id with this token.
    const other = await h.mintAgentaab("bind");
    const wrongId = await h.request("POST", `/api/v1/grants/${other.minted.grant.id}/bind`, { headers: bindHeaders(g), body: bindBody(g) });
    expect(await code(wrongId)).toEqual([401, "TOKEN_INVALID"]);
    expect((await h.store.getById(g.minted.grant.id))!.runId).toBeNull();
  });

  it("a different principal's user hash cannot bind, and a revoked/expired grant reports so", async () => {
    const g = await h.mintAgentaab("bind");
    const otherHash = await runtimeUserHash(APP_SLUG, await agentaabEndUserId(USER_B));
    expect(await code(await doBind(g, { runtime_user_hash: otherHash }, { "x-agentaab-user-hash": otherHash }))).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    await h.store.revoke(g.minted.grant.id);
    expect(await code(await doBind(g))).toEqual([401, "GRANT_REVOKED"]);
  });

  it("stops before binding when access was removed or the revision was reset; the proof stays unconsumed", async () => {
    const g = await h.mintAgentaab("bind");
    const key = Object.keys(h.authorizer.members)[0]!;
    const saved = h.authorizer.members[key]!;
    h.authorizer.members[key] = [];
    expect(await code(await doBind(g))).toEqual([403, "WORKSPACE_FORBIDDEN"]);
    h.authorizer.members[key] = saved;
    h.db.db.prepare("UPDATE agent_tool_grants SET revision_id = 'reset' WHERE id = ?").run(g.minted.grant.id);
    expect(await code(await doBind(g))).toEqual([409, "REVISION_MISMATCH"]);
    h.db.db.prepare("UPDATE agent_tool_grants SET revision_seq = 99999 WHERE id = ?").run(g.minted.grant.id);
    expect(await code(await doBind(g))).toEqual([410, "REVISION_UNAVAILABLE"]);
    const row = await h.store.getById(g.minted.grant.id);
    expect(row!.runId).toBeNull();
    expect(row!.bindProofHash).not.toBeNull();
  });

  it("bind on a local grant is GRANT_BINDING_PROOF_INVALID", async () => {
    const l = await h.mintLocal();
    const res = await h.request("POST", `/api/v1/grants/${l.grant.id}/bind`, {
      headers: { "x-local-caller": "service", authorization: `Bearer ${l.token}`, "x-agentaab-run-id": "run_x", "x-agentaab-user-hash": "hash" },
      body: { run_id: "run_x", client_run_id: "crid_xxxxxxxx", bind_secret: "egb_x", app_slug: APP_SLUG, runtime_user_hash: "hash" },
    });
    expect(await code(res)).toEqual([403, "GRANT_BINDING_PROOF_INVALID"]);
  });
});

describe("prebound_run_id, replay and principals", () => {
  it("is usable with its run id and user hash only; bind on a prebound grant is GRANT_ALREADY_BOUND", async () => {
    const g = await h.mintAgentaab("prebound");
    expect((await call(g)).status).toBe(200);
    expect(await code(await call(g, { "x-agentaab-run-id": "run_other" }))).toEqual([403, "GRANT_RUN_MISMATCH"]);
    const noRun = { ...g.headers } as Record<string, string>;
    delete noRun["x-agentaab-run-id"];
    expect(await code(await h.rest(g.minted.token, "graph_get_nodes", { ids: ["hub"] }, { ...noRun, "x-agentaab-tool-call-id": "tc_1" }))).toEqual([403, "GRANT_RUN_MISMATCH"]);
    expect(await code(await call(g, { "x-agentaab-user-hash": "f".repeat(64) }))).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    const noHash = { ...g.headers } as Record<string, string>;
    delete noHash["x-agentaab-user-hash"];
    expect(await code(await h.rest(g.minted.token, "graph_get_nodes", { ids: ["hub"] }, { ...noHash, "x-agentaab-tool-call-id": "tc_1" }))).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    expect(await code(await h.rest(g.minted.token, "graph_get_nodes", { ids: ["hub"] }, g.headers))).toEqual([400, "INVALID_ARGS"]); // tool-call id required
    expect(await code(await doBind(g, { client_run_id: "crid_xxxxxxxx", bind_secret: "egb_x" }))).toEqual([409, "GRANT_ALREADY_BOUND"]);
    // A user caller (even Jerry) is never allowed on an agentaab grant.
    expect(await code(await call(g, { "x-local-caller": "user" }))).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
  });

  it("retries reuse the tool-call id: each is a counted call with its own audit row", async () => {
    const g = await h.mintAgentaab("prebound");
    await call(g, { "x-agentaab-tool-call-id": "tc_retry" });
    await call(g, { "x-agentaab-tool-call-id": "tc_retry" });
    const rows = h.db.db.prepare("SELECT tool_call_id, caller_kind, caller_id, run_id FROM agent_tool_audit WHERE grant_id = ?").all(g.minted.grant.id) as any[];
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.tool_call_id === "tc_retry" && r.caller_kind === "service" && r.caller_id === "local-test-dispatcher" && r.run_id === g.runId)).toBe(true);
    expect((await h.store.getById(g.minted.grant.id))!.usage.calls).toBe(2);
  });

  it("two principals: A presenting B's valid grant is GRANT_PRINCIPAL_MISMATCH on bind, verify and calls, B's grant untouched", async () => {
    const a = await h.mintAgentaab("prebound");
    const b = await h.mintAgentaab("bind", { principalId: USER_B });
    // A's run (A's headers) with B's token.
    const aHeaders = { ...a.headers };
    expect(await code(await h.rest(b.minted.token, "graph_get_nodes", { ids: ["hub"] }, { ...aHeaders, "x-agentaab-tool-call-id": "tc_1" }))).toEqual([403, "GRANT_NOT_BOUND"]);
    const bindWithAHeaders = await h.request("POST", `/api/v1/grants/${b.minted.grant.id}/bind`, {
      headers: { ...aHeaders, authorization: `Bearer ${b.minted.token}` },
      body: { run_id: a.runId, client_run_id: b.minted.grant.clientRunId, bind_secret: b.minted.bindSecret, app_slug: APP_SLUG, runtime_user_hash: a.userHash },
    });
    expect(await code(bindWithAHeaders)).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    expect((await h.store.getById(b.minted.grant.id))!.runId).toBeNull();
    // bound B grant, presented with A's run/user headers.
    expect((await doBindFor(b)).status).toBe(200);
    expect(await code(await h.rest(b.minted.token, "graph_get_nodes", { ids: ["hub"] }, { ...aHeaders, "x-agentaab-tool-call-id": "tc_1" }))).toEqual([403, "GRANT_RUN_MISMATCH"]);
    expect(await code(await h.rest(b.minted.token, "graph_get_nodes", { ids: ["hub"] }, { ...b.headers, "x-agentaab-user-hash": a.userHash, "x-agentaab-tool-call-id": "tc_1" }))).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    const verify = await h.request("POST", `/api/v1/grants/${b.minted.grant.id}/verify`, {
      headers: { ...b.headers, "x-agentaab-user-hash": a.userHash, authorization: `Bearer ${b.minted.token}` },
      body: { run_id: b.runId, app_slug: APP_SLUG, runtime_user_hash: a.userHash },
    });
    expect(await code(verify)).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
  });
});

async function doBindFor(g: Awaited<ReturnType<Harness["mintAgentaab"]>>) {
  return h.request("POST", `/api/v1/grants/${g.minted.grant.id}/bind`, { headers: bindHeaders(g), body: bindBody(g) });
}

describe("verify (§4.3) is read-only and certifies the receipt", () => {
  const verify = (g: Awaited<ReturnType<Harness["mintAgentaab"]>>, over: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    h.request("POST", `/api/v1/grants/${g.minted.grant.id}/verify`, { headers: bindHeaders(g, headers), body: { run_id: g.runId, app_slug: APP_SLUG, runtime_user_hash: g.userHash, ...over } });

  it("returns a receipt equal to the grant row, changes nothing and takes no slot", async () => {
    const g = await h.mintAgentaab("prebound");
    const before = await h.store.getById(g.minted.grant.id);
    const res = await verify(g);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ verified: true, ...(await h.store.receipt(before!)) });
    const after = await h.store.getById(g.minted.grant.id);
    expect(after).toEqual(before);
    const rows = h.db.db.prepare("SELECT tool, status, lease_until FROM agent_tool_audit WHERE grant_id = ?").all(g.minted.grant.id) as any[];
    expect(rows).toEqual([{ tool: "grant.verify", status: "ok", lease_until: null }]);
  });

  it("refuses an unbound grant, a wrong run or app, lost access and a changed revision", async () => {
    const unbound = await h.mintAgentaab("bind");
    expect(await code(await verify(unbound))).toEqual([403, "GRANT_NOT_BOUND"]);
    const g = await h.mintAgentaab("prebound");
    expect(await code(await verify(g, { run_id: "run_zzz" }, { "x-agentaab-run-id": "run_zzz" }))).toEqual([403, "GRANT_RUN_MISMATCH"]);
    expect(await code(await verify(g, { app_slug: "other" }))).toEqual([403, "GRANT_RUN_MISMATCH"]);
    expect(await code(await verify(g, { extra: true }))).toEqual([400, "INVALID_ARGS"]);
    const key = Object.keys(h.authorizer.members)[0]!;
    const saved = h.authorizer.members[key]!;
    h.authorizer.members[key] = [];
    expect(await code(await verify(g))).toEqual([403, "WORKSPACE_FORBIDDEN"]);
    h.authorizer.members[key] = saved;
    h.db.db.prepare("UPDATE agent_tool_grants SET revision_id = 'reset' WHERE id = ?").run(g.minted.grant.id);
    expect(await code(await verify(g))).toEqual([409, "REVISION_MISMATCH"]);
    expect((await h.store.getById(g.minted.grant.id))!.usage.calls).toBe(0);
  });
});

describe("revoke by the holder (§4.3)", () => {
  it("a service caller revokes only the grant it presents, with its run and user hash", async () => {
    const g = await h.mintAgentaab("prebound");
    const other = await h.mintAgentaab("prebound");
    const revoke = (token: string, id: string, headers: Record<string, string>) => h.request("POST", `/api/v1/grants/${id}/revoke`, { headers: { authorization: `Bearer ${token}`, ...headers } });
    expect(await code(await revoke(other.minted.token, g.minted.grant.id, g.headers))).toEqual([401, "TOKEN_INVALID"]);
    expect(await code(await revoke(g.minted.token, g.minted.grant.id, { ...g.headers, "x-agentaab-run-id": "run_other" }))).toEqual([403, "GRANT_RUN_MISMATCH"]);
    expect(await code(await revoke(g.minted.token, g.minted.grant.id, { ...g.headers, "x-agentaab-user-hash": "e".repeat(64) }))).toEqual([403, "GRANT_PRINCIPAL_MISMATCH"]);
    expect((await h.store.getById(g.minted.grant.id))!.revokedAt).toBeNull();
    expect((await revoke(g.minted.token, g.minted.grant.id, g.headers)).status).toBe(200);
    expect((await h.store.getById(g.minted.grant.id))!.revokedAt).not.toBeNull();
    expect((await revoke(g.minted.token, g.minted.grant.id, g.headers)).status).toBe(200); // idempotent
    expect(await code(await call(g))).toEqual([401, "GRANT_REVOKED"]);
  });
});
