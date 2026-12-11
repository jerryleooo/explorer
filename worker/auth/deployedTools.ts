import type { ToolsRuntime } from "../../src/agentTools/authorize";
import type { WorkspaceAuthorizer } from "../../src/agentTools/types";
import type { ToolsOptions } from "../tools";
import type { AccessOptions } from "./access";
import { accessToolCaller, parseClientIds, userPrincipalId } from "./toolCaller";

/** Today: one allowed user, one workspace (§3.1). Unknown principal → none. */
export function singleUserAuthorizer(allowedEmail: string | undefined, workspaceId = "default"): WorkspaceAuthorizer {
  const allowed = allowedEmail?.trim() ? userPrincipalId(allowedEmail) : null;
  return { canRead: async (principal, workspace) => allowed !== null && principal === allowed && workspace === workspaceId };
}

/**
 * Deployed configuration (§3.2, §3.3, §6.2). Tool routes are off unless `AGENT_API_ENABLED` is "1"/"true". The dispatcher
 * set is `ACCESS_SERVICE_CLIENT_IDS`, and only when `ACCESS_TOOLS_AUD` is also set; production leaves both unset.
 */
export function deployedToolsOptions(access: AccessOptions = {}): ToolsOptions {
  return {
    resolveCaller: accessToolCaller(access),
    runtime: (env): ToolsRuntime => {
      const e = env as unknown as Record<string, string | undefined>;
      const machine = !!e.ACCESS_TOOLS_AUD?.trim();
      return {
        enabled: ["1", "true"].includes((e.AGENT_API_ENABLED ?? "").trim().toLowerCase()),
        authorizer: singleUserAuthorizer(e.ACCESS_ALLOWED_EMAIL),
        dispatcherIds: machine ? parseClientIds(e.ACCESS_SERVICE_CLIENT_IDS) : new Set(),
        allowedOrigins: new Set((e.MCP_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
      };
    },
  };
}
