import { join } from "node:path";
import { buildRunToolBinding } from "../src/agentTools/binding";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/agentTools/canonical";
import { GrantStore, agentaabEndUserId, runtimeUserHash } from "../src/agentTools/grantStore";
import { ValidatePatchInputSchema } from "../src/agentTools/schemas";
import { validatePatchAtRevision } from "../src/agentTools/validatePatchTool";
import { AgentaabPatchProducer } from "../src/conversation/aiPatcher";
import { PatchInputSchema } from "../src/conversation/patchContract";
import { TurnService } from "../src/conversation/turnService";
import { AgentaabRuntimeClient } from "../src/import/agentaabRuntime";
import { DRIVERS, makeRepo } from "./conversationHelpers";

const config = {
  apiUrl: "https://runtime.example/api",
  businessSlug: "patch",
  runtimeToken: "sk_app_test_fake",
  release: "rel-v2",
  requireStructuredResult: true,
};
const endpoint = new URL("/api/app/patch/completion-messages", config.apiUrl);
const origin = "https://explorer.example";

it.each(["propose-graph-patch", "answer-from-graph", "extract-exploration-graph"])(
  "%s declares a v2 policy pinned to its output schema",
  (name) => {
    const def = JSON.parse(readFileSync(join(import.meta.dirname, "..", "capability", `${name}.json`), "utf8"));
    expect(def.version).toBe(2);
    expect(def.context_policy.engine).toBe("v1");
    expect(def.structured_result_policy.schema_digest).toBe("sha256:" + createHash("sha256").update(canonicalJson(def.output_schema)).digest("hex"));
    // agentaab refuses a policy that allows a no-op without `no_op_path`, and one that has the path without allowing it.
    expect(def.structured_result_policy.no_op_path).toBe(def.structured_result_policy.no_op_allowed ? "/patch/operations" : undefined);
  },
);

it("forwards a context packet with its pinned binding and rejects unvalidated results", async () => {
  const revision = { seq: 1, revisionId: "r1" };
  const contextPackets = [{
    schema_version: "agentaab.context-packet.v1" as const,
    packet_id: "context",
    binding_id: "explorer_graph_read",
    revision,
    completeness: "complete" as const,
    omitted: [],
    items: [{ id: "n1", kind: "node", text: "quoted data" }],
  }];
  const binding = { binding_id: "explorer_graph_read", revision } as ReturnType<typeof buildRunToolBinding>;
  const fetchImpl: typeof fetch = async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ context_packets: contextPackets });
    return Response.json({ answer: '{"answer":"fallback"}', structured_result: { state: "invalid", artifact: { unsafe: true } } });
  };
  const client = new AgentaabRuntimeClient(config, fetchImpl);
  await expect(client.complete(endpoint, {}, undefined, { contextPackets })).rejects.toMatchObject({ code: "context_revision_mismatch" });
  await expect(client.complete(endpoint, {}, undefined, { contextPackets, toolBindings: [binding] })).rejects.toMatchObject({ code: "report_contract_mismatch" });
});

describe.each(DRIVERS)("[%s] bound v2 organize", (_driver, factory) => {
  it.each(["success", "failure", "timeout", "cancel"] as const)("revokes the attempt's grant on %s", async (outcome) => {
    const { db, sqlite } = factory();
    try {
      const { repo } = makeRepo(db);
      const store = new GrantStore(db);
      const principalId = "local-reviewer";
      const text = "Onboarding took seven minutes.";
      let markPosted!: (grantId: string) => void;
      const posted = new Promise<string>((resolve) => { markPosted = resolve; });
      let releaseResponse!: () => void;
      const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
      let validatedArtifact = false;
      const fetchImpl: typeof fetch = async (url, init) => {
        if (String(url).endsWith("/runtime-config")) {
          return Response.json({
            capability_release: { id: config.release }, schema_version: 2,
            runtime: { completion_endpoint: endpoint.pathname },
            parameters: { input_schema: { properties: PatchInputSchema.shape } },
          });
        }
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body));
        const [binding] = body.tool_bindings;
        markPosted(binding.grant_id);
        const delegated = await agentaabEndUserId(principalId);
        expect(headers.get("x-promptaas-on-behalf-of")).toBe(delegated);
        expect(headers.get("idempotency-key")).toBe(binding.binding_proof.client_run_id);
        expect(binding.allowed_tool_ids).toEqual(["graph_validate_patch"]);
        const grant = await store.getById(binding.grant_id);
        expect(grant?.agentaabUserHash).toBe(await runtimeUserHash(config.businessSlug, delegated));
        if (outcome === "cancel" || outcome === "timeout") await responseGate;
        if (outcome === "failure") return Response.json({ code: "upstream_error" }, { status: 500 });
        const sourceId = /source_id="([^"]+)"/.exec(body.inputs.documents)![1]!;
        const artifact = {
          domain: "Onboarding", mergeCandidates: [], notes: [],
          patch: { operations: [{ kind: "add_node", node: {
            id: "draft-1", sourceId, type: "evidence", title: text, body: text,
            claimAttribution: { origin: "personal", speaker: null, evidence: null },
            generationType: "ai_extracted", confidence: 1, frontier: null,
            anchor: { lineStart: 1, lineEnd: 1, quote: text },
          } }] },
        };
        if (outcome === "success") {
          const result = await validatePatchAtRevision(db, {
            workspaceId: "default", principalId, revision: binding.revision,
            producingClaimOrigin: "unknown", producingSpeaker: null, taskSourceIds: [sourceId],
          }, ValidatePatchInputSchema.parse(artifact.patch), { toolCallId: null, deadlineMs: Date.now() + 5000, now: () => new Date() });
          expect(result.status).toBe("valid");
          validatedArtifact = true;
        }
        return Response.json({ metadata: { schema_version: 2 },
          structured_result: { state: "validated", artifact } }, { headers: { "x-promptaas-capability-release-id": config.release } });
      };
      const service = new TurnService(repo, {
        ai: new AgentaabPatchProducer(repo, config, fetchImpl),
        timeoutMs: outcome === "timeout" ? 300 : 5000,
        runtime: { workspaceId: "default", principalId, patch: { store, origin, appSlug: config.businessSlug } },
      });
      const pending = service.submit({ clientTurnId: "v2", intent: "organize", mode: "ai", text, textOrigin: "personal" });
      const grantId = await Promise.race([posted, pending.then(() => { throw new Error("Turn finished before posting"); })]);
      if (outcome === "cancel") {
        const turn = await service.findTurnByClientId("v2");
        await service.cancel(turn!.id);
        expect((await store.getById(grantId))?.revokedAt).toBeTruthy();
        releaseResponse();
      }
      const { turn } = await pending;
      releaseResponse();
      expect((await store.getById(grantId))?.revokedAt).toBeTruthy();
      if (outcome === "success") {
        expect(validatedArtifact).toBe(true);
        expect(turn.status).toBe("completed");
        expect(turn.proposal).toBeTruthy();
        expect((await repo.getGraph()).nodes).toEqual([]);
      } else {
        expect(turn.status).toBe(outcome === "cancel" ? "cancelled" : "failed");
        expect(turn.proposal).toBeNull();
        expect(turn.error?.code).toBe(outcome === "failure" ? "upstream_error" : outcome === "timeout" ? "timed_out" : undefined);
      }
    } finally {
      sqlite.close();
    }
  });
});
