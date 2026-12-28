import type { ToolName } from "../agentTools/catalog";
import { resolveToolName } from "../agentTools/catalog";
import { ToolError } from "../agentTools/errors";
import { GrantStore } from "../agentTools/grantStore";
import { ToolService } from "../agentTools/service";
import type { ToolGrant } from "../agentTools/types";
import type { GraphAgentEnv } from "./env";
import type { ObservedPack } from "./observedPack";

const principalId = "explorer-local-eval";
const workspaceId = "default";

export class ToolTrial {
  private constructor(private readonly service: ToolService, private readonly grant: ToolGrant) {}

  static async open(env: GraphAgentEnv): Promise<ToolTrial> {
    const store = new GrantStore(env.db.sql);
    const { budget, allowed } = env.loaded.case.tools;
    const tools = allowed.map((name) => {
      const tool = resolveToolName(name);
      if (!tool || tool !== name) throw new Error(`invalid canonical evaluation tool: ${name}`);
      return tool;
    });
    const { grant } = await store.mint({
      workspaceId,
      principalId,
      revision: { seq: env.s0.seq, revisionId: env.s0.revisionId },
      tools,
      runRef: { issuer: "local" },
      turnSourceIds: env.sourceIds.task,
      limits: { maxCalls: budget.maxCalls, maxResponseBytesTotal: budget.maxResponseBytes },
    });
    if (grant.limits.maxCalls > budget.maxCalls || grant.limits.maxResponseBytesTotal > budget.maxResponseBytes) {
      throw new Error("evaluation budget is below the tool grant minimum");
    }
    const service = new ToolService(env.db.sql, store, {
      enabled: true,
      authorizer: { canRead: async (principal, workspace) => principal === principalId && workspace === workspaceId },
      dispatcherIds: new Set(),
      allowedOrigins: new Set(),
    }, {
      duringCall: env.loaded.case.tags.includes("tool-outage") ? async () => { throw new ToolError("SEARCH_INDEX_UNAVAILABLE"); } : undefined,
    });
    return new ToolTrial(service, grant);
  }

  get tools(): ToolName[] {
    return this.grant.tools.filter((tool): tool is ToolName => tool !== "capture_upload");
  }

  async call(name: string, args: unknown): Promise<unknown> {
    const { body } = await this.service.call({
      grant: this.grant,
      caller: { kind: "user", principalId },
      transport: "rest",
      rawName: name,
      args,
      toolCallId: null,
      render: JSON.stringify,
    });
    return JSON.parse(body);
  }

  async finish(): Promise<{ observation: ObservedPack; calls: number; failures: number }> {
    await this.service.store.revoke(this.grant.id);
    const audit = (await this.service.store.listAudit(this.grant.id)).filter((row) => row.revisionSeq === this.grant.revision.seq);
    const delivered = audit.filter((row) => row.status === "ok");
    const nodeIds = delivered.flatMap(({ refs }) => refs.nodes ?? []);
    const edgeIds = delivered.flatMap(({ refs }) => refs.edges ?? []);
    const excerpts = delivered.flatMap(({ refs }) => refs.evidence ?? []);
    return {
      observation: {
        nodeIds: [...new Set(nodeIds)],
        edgeIds: [...new Set(edgeIds)],
        excerpts,
        sourceIds: [...new Set(delivered.flatMap(({ refs }) => refs.sources ?? []))],
        anchorIds: [...new Set(delivered.flatMap(({ refs }) => refs.anchors ?? []))],
        chars: 0,
        bytes: delivered.reduce((sum, row) => sum + row.responseBytes, 0),
        estimatedTokens: 0,
      },
      calls: audit.length,
      failures: audit.length - delivered.length,
    };
  }
}
