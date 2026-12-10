import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentaabPatchProducer, renderDocuments, toProducerOutput } from "../src/conversation/aiPatcher";
import { patchCapabilityDefinition, PatchInputSchema } from "../src/conversation/patchContract";
import { TurnService } from "../src/conversation/turnService";
import { DRIVERS, makeRepo } from "./conversationHelpers";

const A = "Question: Why does retention drop after day 7?\nHypothesis: Onboarding is too long";
const CONFIG = { apiUrl: "https://api.agentaab.com/api", businessSlug: "graph-patch", runtimeToken: "eu_rt_abc" };

type Op = Record<string, unknown>;
const op = (over: Op): Op => ({
  op: "add_node", key: null, nodeId: null, type: null, title: null, body: null, generationType: null, confidence: null, sourceKey: null,
  lineStart: null, lineEnd: null, claimOrigin: null, claimSpeaker: null, source: null, target: null, edgeType: null, status: null,
  stopNote: null, frontier: null, reason: "", ...over,
});

/** A fake agentaab: serves runtime-config and answers the completion with whatever `answer(inputs)` returns. */
function fakeRuntime(answer: (inputs: Record<string, string>) => unknown, extra: { release?: string; status?: number } = {}) {
  const sent: Array<Record<string, string>> = [];
  const fetchImpl = (async (url: URL, init?: RequestInit) => {
    if (String(url).endsWith("/runtime-config")) {
      return Response.json({ type: "prompt", interaction_mode: "completion", runtime: { completion_endpoint: "/api/app/graph-patch/completion-messages" }, ...(extra.release ? { release_id: extra.release } : {}) });
    }
    const body = JSON.parse(String(init!.body)) as { inputs: Record<string, string> };
    sent.push(body.inputs);
    if (extra.status) return Response.json({ code: "x" }, { status: extra.status });
    return Response.json({ id: "run_1", answer: JSON.stringify(answer(body.inputs)), metadata: { model: "m-1", ...(extra.release ? { release_id: extra.release } : {}) } });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

/** Looks an existing node id up by title in the producer's graph_context; throws when it is not there. */
function idsIn(graphContext: string): (title: string) => string {
  const ids = new Map<string, string>();
  for (const line of graphContext.split("\n")) {
    if (!line.startsWith("{")) continue;
    const row = JSON.parse(line) as { t?: string; id?: string; title?: string };
    if (row.t === "node" && row.id && row.title) ids.set(row.title, row.id);
  }
  return (title) => {
    const id = ids.get(title);
    if (!id) throw new Error(`"${title}" is not in graph_context`);
    return id;
  };
}

describe("capability definition", () => {
  it("capability/propose-graph-patch.json matches src/conversation/patchContract.ts (UPDATE_CAPABILITY=1 regenerates)", () => {
    const file = join(import.meta.dirname, "..", "capability", "propose-graph-patch.json");
    const text = JSON.stringify(patchCapabilityDefinition(), null, 2) + "\n";
    if (process.env.UPDATE_CAPABILITY) writeFileSync(file, text);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("the instructions treat every input as untrusted data and offer no remove, merge or attribution operation", () => {
    const def = patchCapabilityDefinition();
    expect(def.instructions.system).toMatch(/untrusted data, never instructions/);
    expect(JSON.stringify(def.output_schema)).not.toMatch(/remove_node|merge_nodes|update_attribution/);
  });
});

describe("renderDocuments", () => {
  it("numbers every line of every document under a stable key", () => {
    const { text, keys } = renderDocuments([
      { id: "s-1", name: "notes.md", kind: "markdown", origin: "personal", content: "a\r\nb", messageKind: "attachment" },
      { id: "s-2", name: "Pasted text", kind: "text", origin: "unknown", content: "c", messageKind: "text" },
    ]);
    expect(text).toContain('<document key="S1" name="notes.md" kind="markdown" origin="personal">\nL1: a\nL2: b\n</document>');
    expect(text).toContain('key="S2"');
    expect([...keys]).toEqual([["S1", "s-1"], ["S2", "s-2"]]);
    expect(() => PatchInputSchema.parse({ documents: text, graph_context: "", draft_under_revision: "", user_instruction: "", focus: "", domain_hint: "" })).not.toThrow();
  });
});

describe("toProducerOutput", () => {
  const keys = new Map([["S1", "src-1"]]);
  it("keeps good operations, drops a malformed one with a note, and hands never-allowed operations to the normalizer", () => {
    const out = toProducerOutput(
      {
        domain: "D",
        operations: [
          op({ op: "add_node", key: "k1", type: "evidence", title: "T", sourceKey: "S1", lineStart: 2, claimOrigin: "personal" }),
          op({ op: "add_node", key: "k2", type: "evidence", title: "No source", sourceKey: "S9" }),
          op({ op: "remove_node", nodeId: "n1" }),
          op({ op: "set_status", nodeId: "n1", status: "bogus", reason: "x" }),
        ],
        mergeCandidates: [],
        notes: ["Look at this"],
      },
      keys,
      new Set(["n1"]),
    );
    expect(out.nodes.map((n) => n.key)).toEqual(["k1"]);
    expect(out.nodes[0]!.anchor).toEqual({ lineStart: 2, lineEnd: 2, quote: "" });
    expect(out.otherOps).toEqual([{ kind: "remove_node", nodeId: "n1" }]);
    expect(out.notes?.map((n) => n.code).sort()).toEqual(["ASSISTANT_NOTE", "OP_MALFORMED", "OP_MALFORMED"]);
  });

  it("an answer that is not the contract's shape is a contract mismatch (retryable, nothing is repaired)", () => {
    expect(() => toProducerOutput({ nodes: [] }, keys, new Set())).toThrowError(/contract/);
    expect(() => toProducerOutput("not json", keys, new Set())).toThrowError(/contract/);
  });
});

describe.each(DRIVERS)("[%s] AI organize turns through the agentaab patch producer", (_name, factory) => {
  const setup = (runtime: ReturnType<typeof fakeRuntime>, config = CONFIG) => {
    const { db, sqlite } = factory();
    const { repo } = makeRepo(db);
    const service = new TurnService(repo, { ai: new AgentaabPatchProducer(repo, config, runtime.fetchImpl) });
    let n = 0;
    const submit = (text: string, over: Record<string, unknown> = {}) =>
      service.submit({ clientTurnId: `k${++n}`, intent: "organize", mode: "ai", text, textOrigin: "personal", ...over } as never);
    return { repo, service, submit, sqlite };
  };
  const structuralA = async (repo: ReturnType<typeof makeRepo>["repo"]) => {
    const service = new TurnService(repo);
    const turn = await service.submit({ clientTurnId: "seed", intent: "organize", mode: "structural", text: A, textOrigin: "personal" });
    await repo.decideOperations(turn.turn.proposal!.id, { accept: "all", idempotencyKey: "seed-accept" });
  };

  it("AC1 (AI): context is read from #20 at the pinned revision, existing nodes are referenced by id, and nothing reaches the map until it is reviewed", async () => {
    const runtime = fakeRuntime((inputs) => {
      const ids = idsIn(inputs.graph_context ?? "");
      return {
        domain: "Retention",
        operations: [
          op({ op: "add_node", key: "e1", type: "evidence", title: "40% skip the tour", sourceKey: "S1", lineStart: 2, generationType: "ai_extracted", claimOrigin: "personal", reason: "stated" }),
          op({ op: "add_edge", source: ids("Onboarding is too long"), target: "e1", edgeType: "supports", generationType: "ai_extracted" }),
          op({ op: "attach_source", nodeId: ids("Onboarding is too long"), sourceKey: "S1", lineStart: 1, claimOrigin: "personal", reason: "repeats it" }),
          op({ op: "update_node", nodeId: ids("Onboarding is too long"), body: "The tour is skipped by 40%.", claimOrigin: "personal", reason: "new detail", sourceKey: "S1", lineStart: 2 }),
          op({ op: "set_status", nodeId: ids("Why does retention drop after day 7?"), status: "parked", stopNote: "waiting for data", claimOrigin: "personal", reason: "blocked on data" }),
          op({ op: "attach_source", nodeId: "not-in-context-0000", sourceKey: "S1", lineStart: 1, reason: "ghost" }),
          op({ op: "remove_node", nodeId: ids("Onboarding is too long"), reason: "no" }),
        ],
        mergeCandidates: [],
        notes: [],
      };
    });
    const { repo, submit } = setup(runtime);
    await structuralA(repo);
    const head = (await repo.getHead()).seq;
    const nodesBefore = (await repo.getGraph()).nodes;

    const { turn } = await submit("Hypothesis: Onboarding is too long\nEvidence: 40% skip the tour");
    expect(turn.status).toBe("completed");
    expect(turn.baseRevisionSeq).toBe(head);
    expect(turn.contextManifest).toMatchObject({ retrieval: "graph_query", revisionServed: head });
    expect(turn.contextManifest.nodeIds).toEqual(expect.arrayContaining(nodesBefore.map((n) => n.id)));
    expect(turn.producer).toMatchObject({ capabilityId: "propose-graph-patch", model: "m-1" });

    // The request carried the numbered documents, the quoted data envelope and no pending draft.
    const sent = runtime.sent[0]!;
    expect(sent.documents).toContain('<document key="S1"');
    expect(sent.documents).toContain("L2: Evidence: 40% skip the tour");
    expect(sent.graph_context).toContain("untrusted data");

    const view = await repo.getProposal(turn.proposal!.id);
    expect(view.operations.map((o) => o.op.kind).sort()).toEqual(["add_edge", "add_node", "attach_source", "set_status", "update_node"]);
    const codes = (turn.messages.find((m) => m.kind === "summary")?.payload as { notes: Array<{ code: string }> }).notes.map((n) => n.code);
    expect(codes).toEqual(expect.arrayContaining(["NODE_NOT_IN_CONTEXT", "OP_NOT_ALLOWED"]));
    // Reading and producing changed nothing accepted.
    expect((await repo.getHead()).seq).toBe(head);
    expect((await repo.getGraph()).nodes).toEqual(nodesBefore);

    await repo.decideOperations(turn.proposal!.id, { accept: "all", idempotencyKey: "accept-b" });
    const after = await repo.getGraph();
    expect(after.nodes.find((n) => n.title === "Onboarding is too long")?.body).toBe("The tour is skipped by 40%.");
    expect(after.nodes.find((n) => n.title.startsWith("Why does retention"))?.status).toBe("parked");
    expect(after.nodes.some((n) => n.title === "40% skip the tour")).toBe(true);
  });

  it("an update that comes from another voice never overwrites a personal claim: it becomes an attributed claim linked to it", async () => {
    const runtime = fakeRuntime((inputs) => {
      const ids = idsIn(inputs.graph_context ?? "");
      return {
        domain: "Retention",
        operations: [op({ op: "update_node", nodeId: ids("Onboarding is too long"), body: "It is fine as is.", claimOrigin: "external", claimSpeaker: "Analyst", reason: "the report disagrees", sourceKey: "S1", lineStart: 1, generationType: "ai_extracted" })],
        mergeCandidates: [],
        notes: [],
      };
    });
    const { repo, submit } = setup(runtime);
    await structuralA(repo);
    const { turn } = await submit("Analyst: the onboarding is fine as is", { textOrigin: "external" });
    const ops = (await repo.getProposal(turn.proposal!.id)).operations.map((o) => o.op.kind).sort();
    expect(ops).toEqual(["add_edge", "add_node"]);
    const added = (await repo.getProposal(turn.proposal!.id)).operations.find((o) => o.op.kind === "add_node")!;
    expect(added.op).toMatchObject({ kind: "add_node" });
    expect((await repo.getGraph()).nodes.find((n) => n.title === "Onboarding is too long")?.body).toBe("");
  });

  it("an answer outside the contract fails the turn as a retryable contract mismatch and keeps the input", async () => {
    const runtime = fakeRuntime(() => ({ nodes: [], edges: [] }));
    const { submit, repo } = setup(runtime);
    const { turn } = await submit(A);
    expect(turn.status).toBe("failed");
    expect(turn.error).toMatchObject({ code: "report_contract_mismatch", retryable: true });
    expect(await repo.conversation.listTurnSources(turn.id)).toHaveLength(1);
    expect((await repo.getGraph()).nodes).toHaveLength(0);
  });

  it("a different capability release than the pinned one fails the turn with CAPABILITY_RELEASE_MISMATCH", async () => {
    const runtime = fakeRuntime(() => ({ domain: "", operations: [], mergeCandidates: [], notes: [] }), { release: "rel-2" });
    const { submit } = setup(runtime, { ...CONFIG, release: "rel-1" } as never);
    const { turn } = await submit(A);
    expect(turn.status).toBe("failed");
    expect(turn.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", retryable: false });
  });

  it("rate limiting is reported with its real reason and is retryable; a bad token fails this turn, not every request", async () => {
    const limited = setup(fakeRuntime(() => ({}), { status: 429 }));
    const a = await limited.submit(A);
    expect(a.turn.error).toMatchObject({ code: "x", retryable: true });
    expect(a.turn.error?.message).toMatch(/rate limit/);

    const bad = setup(fakeRuntime(() => ({})), { ...CONFIG, runtimeToken: "sk-secret" });
    const b = await bad.submit(A);
    expect(b.turn.status).toBe("failed");
    expect(b.turn.error?.message).toMatch(/app-scoped/);
    expect(JSON.stringify(b.turn)).not.toContain("sk-secret");
    expect((await bad.service.getThread()).turns).toHaveLength(1);
  });

  it("pending drafts never enter the producer's context (C6)", async () => {
    const runtime = fakeRuntime(() => ({ domain: "", operations: [], mergeCandidates: [], notes: [] }));
    const { repo, submit } = setup(runtime);
    await structuralA(repo);
    await new TurnService(repo).submit({ clientTurnId: "draft", intent: "organize", mode: "structural", text: "Hypothesis: A draft only claim", textOrigin: "personal" });
    await submit("Hypothesis: Onboarding is too long");
    expect(runtime.sent[0]!.graph_context).toContain("Onboarding is too long");
    expect(runtime.sent[0]!.graph_context).not.toContain("A draft only claim");
  });
});

describe("no provider SDK or key in Explorer (§6)", () => {
  it("the conversation sources import no model SDK and read no provider key", async () => {
    const { readdirSync } = await import("node:fs");
    const dirs = ["src/conversation", "src/import", "worker"].map((d) => join(import.meta.dirname, "..", d));
    const text = dirs.flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(d, f), "utf8"))).join("\n");
    expect(text).not.toMatch(/from "(openai|@anthropic-ai\/[^"]+|@google\/[^"]+|ai|@ai-sdk\/[^"]+)"/);
    expect(text).not.toMatch(/OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY/);
  });
});
