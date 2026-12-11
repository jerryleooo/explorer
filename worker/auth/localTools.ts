import type { ToolsRuntime } from "../../src/agentTools/authorize";
import type { VerifiedCaller, WorkspaceAuthorizer } from "../../src/agentTools/types";
import type { ToolsOptions } from "../tools";
import { LOCAL_IDENTITY } from "./localIdentity";
import { userPrincipalId } from "./toolCaller";

/** The fixed dispatcher that stands in for agentaab's Access service token in local tests. Exists only in `worker/dev.ts`. */
export const LOCAL_DISPATCHER: VerifiedCaller = { kind: "service", principalId: "local-test-dispatcher" };
export const LOCAL_USER: VerifiedCaller = { kind: "user", principalId: userPrincipalId(LOCAL_IDENTITY.email) };

/** Test membership: principal → readable workspaces. Unknown principal → nothing (fail closed). */
export function membershipAuthorizer(members: Record<string, readonly string[]>): WorkspaceAuthorizer & { members: Record<string, string[]> } {
  const live = Object.fromEntries(Object.entries(members).map(([k, v]) => [k, [...v]]));
  return { members: live, canRead: async (principal, workspace) => live[principal]?.includes(workspace) ?? false };
}

/**
 * LOCAL DEVELOPMENT AND TESTS ONLY (imported by `worker/dev.ts`, never by `worker/index.ts`). The caller is Jerry's fixed
 * local identity, or the local test dispatcher / another test principal when the request says so with
 * `X-Local-Caller` / `X-Local-Principal`. Grants, binding, budgets and audit run unchanged; only JWT verification differs.
 */
export function localToolsOptions(opts: { authorizer?: WorkspaceAuthorizer; origins?: string[]; overrides?: Partial<ToolsOptions> } = {}): ToolsOptions {
  const authorizer = opts.authorizer ?? membershipAuthorizer({ [LOCAL_USER.principalId]: ["default"] });
  const runtime: ToolsRuntime = { enabled: true, authorizer, dispatcherIds: new Set([LOCAL_DISPATCHER.principalId]), allowedOrigins: new Set(opts.origins ?? []) };
  return {
    runtime: () => runtime,
    resolveCaller: async (c) => {
      if (c.req.header("x-local-caller") === "service") return LOCAL_DISPATCHER;
      const principal = c.req.header("x-local-principal");
      return principal ? { kind: "user", principalId: principal } : LOCAL_USER;
    },
    ...opts.overrides,
  };
}
