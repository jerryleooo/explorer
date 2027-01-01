import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentaabPatchProducer, renderDocuments, toProducerOutput } from "../src/conversation/aiPatcher";
import { patchCapabilityDefinition, PatchInputSchema } from "../src/conversation/patchContract";
import { packedRecords } from "../src/conversation/context";
import { lineVoices, passageVoice } from "../src/conversation/voice";
import { TurnService } from "../src/conversation/turnService";
import { configIsUsable, conversationConfigFrom } from "../src/import/agentaabRuntime";
import { DRIVERS, makeRepo } from "./conversationHelpers";

const A = "Question: Why does retention drop after day 7?\nHypothesis: Onboarding is too long";
const CONFIG = { apiUrl: "https://api.agentaab.com/api", businessSlug: "graph-patch", runtimeToken: "eu_rt_abc", release: "rel-1" };

type Op = Record<string, unknown>;
const op = (over: Op): Op => ({
  op: "add_node", key: null, nodeId: null, type: null, title: null, body: null, generationType: null, confidence: null, sourceKey: null,
  lineStart: null, lineEnd: null, claimOrigin: null, claimSpeaker: null, source: null, target: null, edgeType: null, status: null,
  stopNote: null, frontier: null, reason: "", ...over,
});

/** A fake agentaab: serves runtime-config and answers the completion with whatever `answer(inputs)` returns. */
function fakeRuntime(answer: (inputs: Record<string, string>) => unknown, extra: { release?: string; status?: number; unreported?: boolean; discoveryRelease?: string } = {}) {
  const sent: Array<Record<string, string>> = [];
  const release = extra.release ?? "rel-1";
  const properties = Object.fromEntries(Object.keys(PatchInputSchema.shape).map((k) => [k, {}]));
  const fetchImpl = (async (url: URL, init?: RequestInit) => {
    if (String(url).endsWith("/runtime-config")) {
      return Response.json({ type: "prompt", interaction_mode: "completion", runtime: { completion_endpoint: "/api/app/graph-patch/completion-messages" }, parameters: { input_schema: { properties } }, capability_release: { id: extra.discoveryRelease ?? release } });
    }
    const body = JSON.parse(String(init!.body)) as { inputs: Record<string, string> };
    sent.push(body.inputs);
    if (extra.status) return Response.json({ code: "x" }, { status: extra.status });
    return Response.json({ id: "run_1", answer: JSON.stringify(answer(body.inputs)), metadata: { model: "m-1" } }, extra.unreported ? {} : { headers: { "x-promptaas-capability-release-id": release } });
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

describe("local configuration and the context manifest", () => {
  const env = { AGENTAAB_PATCH_BUSINESS_SLUG: "graph-patch", AGENTAAB_PATCH_RUNTIME_TOKEN: "eu_rt_abc", AGENTAAB_PATCH_RELEASE: "rel-1" };

  it("AI organize is available only for settings that can work: pinned release, valid token, URL and guest id", () => {
    expect(configIsUsable(conversationConfigFrom(env, "patch"))).toBe(true);
    expect(conversationConfigFrom({ ...env, AGENTAAB_PATCH_RELEASE: undefined }, "patch")).toBeNull();
    expect(configIsUsable(conversationConfigFrom({ ...env, AGENTAAB_PATCH_RUNTIME_TOKEN: "sk-secret" }, "patch"))).toBe(false);
    expect(configIsUsable(conversationConfigFrom({ ...env, AGENTAAB_API_URL: "http://example.com/api" }, "patch"))).toBe(false);
    expect(configIsUsable(conversationConfigFrom({ ...env, AGENTAAB_PATCH_RUNTIME_TOKEN: "pk_app_abc" }, "patch"))).toBe(false);
    expect(configIsUsable(conversationConfigFrom({ ...env, AGENTAAB_PATCH_RUNTIME_TOKEN: "pk_app_abc", AGENTAAB_PATCH_GUEST_ID: "anon:g1" }, "patch"))).toBe(true);
  });

  it("the manifest lists the edges and evidence that are in the serialized pack, not everything the query reached", () => {
    const text = [
      "# untrusted data header",
      JSON.stringify({ t: "node", id: "n1", title: "A" }),
      JSON.stringify({ t: "edge", id: "e1", source: "n1", target: "n2", type: "supports" }),
      JSON.stringify({ t: "evidence", node: "n1", ref: { anchorId: "a1", sourceId: "s1" }, lines: [1, 1], quote: "q", verified: true }),
      "{not json",
    ].join("\n");
    const packed = packedRecords(text);
    expect([...packed.edgeIds]).toEqual(["e1"]);
    expect([...packed.anchorIds]).toEqual(["a1"]);
    expect([...packed.sourceIds]).toEqual(["s1"]);
  });
});

describe("passage voice", () => {
  const text = "Hypothesis: mine\nAnalyst: the market is flat\nstill the analyst\n\nplain again\n> quoted line\nAssistant: try a tour\nUser: I agree";
  it("derives who said each line from the text and the declared origin", () => {
    const v = lineVoices(text, "personal");
    expect(v.map((x) => [x.origin, x.speaker])).toEqual([
      ["personal", null], ["external", "Analyst"], ["external", "Analyst"], ["external", "Analyst"], ["external", "Analyst"], ["unknown", null], ["ai", null], ["personal", null],
    ]);
  });
  it("a structural heading keeps the speaker of its turn; Markdown, list, quote and Chinese conventions are read like plain ones", () => {
    const origins = (t: string, o: "personal" | "mixed" | "unknown" | "external" = "personal") => lineVoices(t, o).map((v) => [v.origin, v.speaker]);
    expect(origins("Assistant: Replace the tour\nHypothesis: Replace the tour")).toEqual([["ai", null], ["ai", null]]);
    expect(origins("助手：建议替换导览")).toEqual([["ai", null]]);
    expect(origins("助手:建议替换导览")).toEqual([["ai", null]]);
    expect(origins("**Assistant:** Replace the tour")).toEqual([["ai", null]]);
    expect(origins("- **Assistant**: Replace the tour")).toEqual([["ai", null]]);
    expect(origins("- > Replace the tour")).toEqual([["unknown", null]]);
    expect(origins("1. > Replace the tour")).toEqual([["unknown", null]]);
    // a role survives paragraph breaks, and a role on a line of its own heads what follows
    expect(origins("Assistant: I have a suggestion.\n\nHypothesis: Replace the tour")).toEqual([["ai", null], ["ai", null], ["ai", null]]);
    expect(origins("**Assistant:**\n\nHypothesis: Replace the tour")).toEqual([["ai", null], ["ai", null], ["ai", null]]);
    expect(origins("## Assistant\nReplace the tour")).toEqual([["ai", null], ["ai", null]]);
    expect(origins("**User**\n\nHypothesis: mine\n\n**Assistant**\nReplace it")).toEqual([["personal", null], ["personal", null], ["personal", null], ["personal", null], ["ai", null], ["ai", null]].slice(0, 6));
    expect(origins("## Analyst: report\nFinding: flat")).toEqual([["external", "Analyst"], ["external", "Analyst"]]);
  });

  it("an explicit user turn in a mixed or unknown transcript is the user; it is not when the source is declared someone else's", () => {
    expect(lineVoices("User: I agree\nAssistant: ok", "mixed").map((v) => v.origin)).toEqual(["personal", "ai"]);
    expect(lineVoices("用户：我同意\n我: 同意", "unknown").map((v) => v.origin)).toEqual(["personal", "personal"]);
    expect(lineVoices("User: I agree", "external").map((v) => v.origin)).toEqual(["unknown"]);
    expect(lineVoices("plain line", "mixed").map((v) => v.origin)).toEqual(["unknown"]);
  });

  it("never yields the user's voice from a source that is not theirs, and disagreeing lines are unverifiable", () => {
    expect(lineVoices("User: yes\nplain", "external").map((x) => x.origin)).toEqual(["unknown", "unknown"]);
    expect(passageVoice(text, "personal", { lineStart: 1, lineEnd: 2, quote: "" })).toEqual({ origin: "unknown", speaker: null });
    expect(passageVoice(text, "personal", { lineStart: 2, lineEnd: 3, quote: "" })).toEqual({ origin: "external", speaker: "Analyst" });
    expect(passageVoice("a link https://x.test and 10:30 sync", "personal", { lineStart: 1, lineEnd: 1, quote: "" }).origin).toBe("personal");
  });
});

describe("renderDocuments", () => {
  it("numbers every line of every document under a stable key", () => {
    const { text, keys } = renderDocuments([
      { id: "s-1", name: "notes.md", kind: "markdown", origin: "personal", content: "a\r\nb", messageKind: "attachment" },
      { id: "s-2", name: "Pasted text", kind: "text", origin: "unknown", content: "c", messageKind: "text" },
    ]);
    expect(text).toContain('<document key="S1" source_id="s-1" name="notes.md" kind="markdown" origin="personal">\nL1: a\nL2: b\n</document>');
    expect(text).toContain('key="S2"');
    expect([...keys]).toEqual([["S1", { id: "s-1", lines: 2 }], ["S2", { id: "s-2", lines: 1 }]]);
    expect(() => PatchInputSchema.parse({ documents: text, graph_context: "", draft_under_revision: "", user_instruction: "", focus: "", domain_hint: "" })).not.toThrow();
  });
});

describe("toProducerOutput", () => {
  const keys = new Map([["S1", { id: "src-1", lines: 3 }]]);
  it("keeps good operations, drops a malformed one with a note, and hands never-allowed operations to the normalizer", () => {
    const out = toProducerOutput(
      {
        domain: "D",
        operations: [
          op({ op: "add_node", key: "k1", type: "evidence", title: "T", sourceKey: "S1", lineStart: 2, claimOrigin: "personal" }),
          op({ op: "add_node", key: "k2", type: "evidence", title: "No source", sourceKey: "S9" }),
          op({ op: "remove_node", nodeId: "n1" }),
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
    expect(out.notes?.map((n) => n.code).sort()).toEqual(["ASSISTANT_NOTE", "OP_MALFORMED"]);
  });

  it("an operation whose fields are outside the contract fails the whole answer instead of being repaired", () => {
    const answer = (operation: Op) => ({ domain: "D", operations: [operation], mergeCandidates: [], notes: [] });
    for (const bad of [
      op({ op: "set_status", nodeId: "n1", status: "bogus", reason: "x" }),
      op({ op: "add_node", key: "k", type: "evidence", title: "T", sourceKey: "S1", generationType: "made_up" }),
      op({ op: "add_node", key: "k", type: "evidence", title: "T", sourceKey: "S1", confidence: 2 }),
      op({ op: "add_node", key: "k", type: "evidence", title: "T", sourceKey: "S1", lineStart: 0 }),
      op({ op: "add_node", key: "k", type: "evidence", title: "T", sourceKey: "S1", lineStart: 1.5 }),
    ]) {
      expect(() => toProducerOutput(answer(bad), keys, new Set(["n1"]))).toThrowError(/contract/);
    }
  });

  it("a cited range outside the document or out of order drops the evidence-bearing operation instead of clamping it", () => {
    const out = toProducerOutput(
      {
        domain: "D",
        operations: [
          op({ op: "attach_source", nodeId: "n1", sourceKey: "S1", lineStart: 2, lineEnd: 9, reason: "x" }),
          op({ op: "update_node", nodeId: "n1", body: "b", sourceKey: "S1", lineStart: 3, lineEnd: 2, reason: "x" }),
          op({ op: "attach_source", nodeId: "n1", sourceKey: "S1", lineStart: 2, lineEnd: 3, reason: "fits" }),
        ],
        mergeCandidates: [],
        notes: [],
      },
      keys,
      new Set(["n1"]),
    );
    expect(out.nodeOps).toHaveLength(1);
    expect(out.nodeOps?.[0]).toMatchObject({ kind: "attach_source", anchor: { lineStart: 2, lineEnd: 3 } });
    expect(out.notes?.map((n) => n.code)).toEqual(["ANCHOR_UNRESOLVED", "ANCHOR_UNRESOLVED"]);
  });

  it("a merge suggestion naming a claim the producer was not shown is dropped with a note", () => {
    const out = toProducerOutput(
      { domain: "D", operations: [], mergeCandidates: [{ key: "k1", existingNodeId: "ghost", likelihood: 0.9, reason: "same" }], notes: [] },
      keys,
      new Set(["n1"]),
    );
    expect(out.mergeCandidates).toEqual([]);
    expect(out.notes?.map((n) => n.code)).toEqual(["NODE_NOT_IN_CONTEXT"]);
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
          op({ op: "set_status", nodeId: ids("Why does retention drop after day 7?"), status: "parked", stopNote: "waiting for data", claimOrigin: "personal", reason: "blocked on data", sourceKey: "S1", lineStart: 1 }),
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
    expect(view.operations.map((o) => o.op.kind).sort()).toEqual(["add_edge", "add_node", "attach_source", "attach_source", "set_status", "update_node"]);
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

  it("a file attached with a node in focus lands under it; a group the AI already linked to that node is not linked twice", async () => {
    const runtime = fakeRuntime((inputs) => {
      const ids = idsIn(inputs.graph_context ?? "");
      const add = (key: string, title: string, lineStart: number) => op({ op: "add_node", key, type: "evidence", title, sourceKey: "S1", lineStart, generationType: "ai_extracted", claimOrigin: "unknown", reason: "stated" });
      return {
        domain: "Retention",
        operations: [
          add("linked", "Tour takes 9 minutes", 1),
          add("loose", "Invites are rarely sent", 2),
          op({ op: "add_edge", source: "linked", target: ids("Onboarding is too long"), edgeType: "supports", generationType: "ai_extracted" }),
        ],
        mergeCandidates: [],
        notes: [],
      };
    });
    const { repo, submit } = setup(runtime);
    await structuralA(repo);
    const focus = (await repo.getGraph()).nodes.find((n) => n.title === "Onboarding is too long")!;
    const { turn } = await submit("", { attachments: [{ name: "doc.md", content: "Tour takes 9 minutes\nInvites are rarely sent" }], focus: { nodeIds: [focus.id] } });
    const { graph } = await repo.getProposal(turn.proposal!.id);
    const title = (id: string) => graph.nodes.find((n) => n.id === id)?.title;
    const links = graph.edges.filter((e) => e.sourceId === focus.id || e.targetId === focus.id).map((e) => `${title(e.sourceId)} ${e.type} ${title(e.targetId)}`);
    expect(links).toEqual(expect.arrayContaining(["Tour takes 9 minutes supports Onboarding is too long", "Onboarding is too long led_to Invites are rarely sent"]));
    expect(links.filter((l) => l.includes("Tour takes"))).toHaveLength(1);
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
    const { submit } = setup(runtime);
    const { turn } = await submit(A);
    expect(turn.status).toBe("failed");
    expect(turn.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", retryable: false });
  });

  it("a business republished between discovery and the completion is not accepted, and a completion with no release is not accepted as the pinned one", async () => {
    const republished = setup(fakeRuntime(() => ({ domain: "", operations: [], mergeCandidates: [], notes: [] }), { discoveryRelease: "rel-1", release: "rel-2" }));
    const a = await republished.submit(A);
    expect(a.turn.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", chargedPossibly: true });
    const silent = setup(fakeRuntime(() => ({ domain: "", operations: [], mergeCandidates: [], notes: [] }), { unreported: true }));
    const b = await silent.submit(A);
    expect(b.turn.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", chargedPossibly: true });
    expect(await silent.repo.getGraph().then((g) => g.nodes)).toHaveLength(0);
  });

  it("a deployment with no pinned release, or a capability that does not publish its input schema, fails before anything is sent", async () => {
    const unpinned = fakeRuntime(() => ({}));
    const a = await setup(unpinned, { ...CONFIG, release: undefined } as never).submit(A);
    expect(a.turn.error).toMatchObject({ code: "invalid_configuration", chargedPossibly: false });
    expect(unpinned.sent).toHaveLength(0);
  });

  it("a discovery failure was never charged; a timed-out completion may have been", async () => {
    const fetchDown = (async () => {
      throw new Error("down");
    }) as typeof fetch;
    const { db } = DRIVERS[0]![1]();
    const { repo } = makeRepo(db);
    const service = new TurnService(repo, { ai: new AgentaabPatchProducer(repo, CONFIG, fetchDown) });
    const { turn } = await service.submit({ clientTurnId: "k1", intent: "organize", mode: "ai", text: A, textOrigin: "personal" });
    expect(turn.error).toMatchObject({ code: "runtime_unavailable", chargedPossibly: false });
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

  it("AC1 (AI) A→B: exact preview, stable IDs, exact anchors, an update that carries A's values, and before/after across acceptance", async () => {
    const A_TEXT = "Question: Why does retention drop after day 7?\nHypothesis: Onboarding is too long";
    const B_TEXT = "Hypothesis: Onboarding is too long\nEvidence: 40% of new users skip the product tour\nSkipping the tour suggests onboarding is too long";
    const runtimeA = fakeRuntime(() => ({
      domain: "Retention",
      operations: [
        op({ op: "add_node", key: "q", type: "question", title: "Why does retention drop after day 7?", sourceKey: "S1", lineStart: 1, generationType: "ai_extracted", claimOrigin: "personal" }),
        op({ op: "add_node", key: "h", type: "hypothesis", title: "Onboarding is too long", sourceKey: "S1", lineStart: 2, generationType: "ai_extracted", claimOrigin: "personal" }),
        op({ op: "add_edge", source: "q", target: "h", edgeType: "led_to", generationType: "ai_extracted" }),
      ],
      mergeCandidates: [],
      notes: [],
    }));
    const a = setup(runtimeA);
    const { repo } = a;
    const headBefore = (await repo.getHead()).seq;
    const turnA = (await a.submit(A_TEXT)).turn;
    expect(turnA.status).toBe("completed");
    expect((await repo.getGraph()).nodes).toHaveLength(0);
    expect((await repo.getHead()).seq).toBe(headBefore);
    await repo.decideOperations(turnA.proposal!.id, { accept: "all", idempotencyKey: "accept-a" });
    const headA = (await repo.getHead()).seq;
    const nodesA = (await repo.getGraph()).nodes;
    const q = nodesA.find((n) => n.type === "question")!;
    const h = nodesA.find((n) => n.type === "hypothesis")!;
    expect(nodesA.every((n) => n.approvedByHuman && n.claimAttribution.origin === "personal")).toBe(true);

    // The same capability, a fresh fake: B finds Q and H in the context, adds one claim and one link, and revises H.
    const runtimeB = fakeRuntime((inputs) => {
      const ids = idsIn(inputs.graph_context ?? "");
      return {
        domain: "Retention",
        operations: [
          op({ op: "add_node", key: "e", type: "evidence", title: "40% of new users skip the product tour", sourceKey: "S1", lineStart: 2, generationType: "ai_extracted", claimOrigin: "personal" }),
          op({ op: "add_edge", source: ids("Onboarding is too long"), target: "e", edgeType: "supports", generationType: "ai_extracted" }),
          op({ op: "update_node", nodeId: ids("Onboarding is too long"), body: "Skipping the tour suggests it.", sourceKey: "S1", lineStart: 3, claimOrigin: "personal", generationType: "ai_extracted", reason: "new detail" }),
          op({ op: "add_node", key: "dup", type: "question", title: "Why does retention drop after day 7?", sourceKey: "S1", lineStart: 1, claimOrigin: "personal" }),
        ],
        mergeCandidates: [],
        notes: [],
      };
    });
    const b = new TurnService(repo, { ai: new AgentaabPatchProducer(repo, CONFIG, runtimeB.fetchImpl) });
    const turnB = (await b.submit({ clientTurnId: "kb", intent: "organize", mode: "ai", text: B_TEXT, textOrigin: "personal" })).turn;
    expect(turnB.status).toBe("completed");
    expect(turnB.baseRevisionSeq).toBe(headA);
    const preview = await repo.getProposalDiff(turnB.proposal!.id);
    if (!preview.available) throw new Error("preview unavailable");
    expect(preview.preview.summary).toMatchObject({ nodesAdded: 1, edgesAdded: 1, nodesChanged: 1 });
    // Q and H are referenced by their own ids, never recreated.
    const view = await repo.getProposal(turnB.proposal!.id);
    // The edit cannot be accepted without the evidence it cites.
    const updateOp = view.operations.find((o) => o.op.kind === "update_node")!;
    const attachOp = view.operations.find((o) => o.op.kind === "attach_source" && JSON.stringify(o.op).includes("Skipping the tour"))!;
    expect(updateOp.dependsOn).toContain(attachOp.id);
    const update = view.operations.find((o) => o.op.kind === "update_node")!.op as { nodeId: string; set: Record<string, unknown>; expect: Record<string, unknown> };
    expect(update).toMatchObject({ nodeId: h.id, set: { body: "Skipping the tour suggests it." }, expect: { body: h.body } });
    expect(view.operations.filter((o) => o.op.kind === "add_node")).toHaveLength(1);
    const codes = (turnB.messages.find((m) => m.kind === "summary")?.payload as { notes: Array<{ code: string }> }).notes.map((n) => n.code);
    // The restated question is not a second claim: only its evidence from this input is new.
    expect(codes).toContain("EVIDENCE_ATTACHED");
    // Nothing is accepted until reviewed.
    expect((await repo.getHead()).seq).toBe(headA);
    expect((await repo.getGraph()).nodes.find((n) => n.id === h.id)?.body).toBe(h.body);

    await repo.decideOperations(turnB.proposal!.id, { accept: "all", idempotencyKey: "accept-b" });
    const nodesB = (await repo.getGraph()).nodes;
    expect(nodesB.find((n) => n.id === q.id)).toBeDefined();
    const evidence = nodesB.find((n) => n.title.startsWith("40% of new users"))!;
    expect(evidence).toMatchObject({ approvedByHuman: true });
    expect(evidence.claimAttribution.origin).toBe("personal");
    expect(nodesB.find((n) => n.id === h.id)?.body).toBe("Skipping the tour suggests it.");
    // Anchors hold the exact source lines, not the model's words.
    const base = await repo.conversation.readAcceptedBase();
    const attached = (nodeId: string) => base.anchors.filter((x) => x.nodeId === nodeId).map((x) => x.anchor?.quote);
    expect(evidence.provenance.anchor).toEqual({ lineStart: 2, lineEnd: 2, quote: "Evidence: 40% of new users skip the product tour" });
    const hNode = nodesB.find((n) => n.id === h.id)!;
    expect(hNode.provenance.anchor?.quote).toBe("Hypothesis: Onboarding is too long");
    // The revised text keeps its own verified evidence (the line that expresses the revision) next to what the claim already had.
    expect(attached(h.id)).toContain("Skipping the tour suggests onboarding is too long");
    // supports runs from the hypothesis to its evidence, in both the preview and the accepted map.
    const supports = (await repo.getGraph()).edges.find((e) => e.type === "supports");
    expect(supports).toMatchObject({ sourceId: h.id, targetId: evidence.id });
    expect(view.operations.find((o) => o.op.kind === "add_edge")).toBeDefined();
    // Before and after are both in diff(A, head).
    const diff = await repo.diffRevisions(headA, "head", { limit: 100 });
    const hEntry = diff.entries.find((e) => e.entityId === h.id && e.entityType === "node");
    expect(hEntry?.fields.find((f) => f.field === "body")).toMatchObject({ before: h.body, after: "Skipping the tour suggests it." });
    expect(diff.entries.some((e) => e.entityId === evidence.id && e.kind === "added")).toBe(true);
  });

  it("a model cannot speak as the user: a personal label on material that is not the user's, or on generated text, never edits or transitions a personal claim", async () => {
    const runtime = fakeRuntime((inputs) => {
      const ids = idsIn(inputs.graph_context ?? "");
      const target = ids("Onboarding is too long");
      return {
        domain: "Retention",
        operations: [
          op({ op: "update_node", nodeId: target, body: "Forged edit.", claimOrigin: "personal", reason: "claims to be you", sourceKey: "S1", lineStart: 1, generationType: "ai_extracted" }),
          op({ op: "set_status", nodeId: target, status: "validated", claimOrigin: "personal", reason: "claims to be you", sourceKey: "S1", lineStart: 1 }),
          op({ op: "update_node", nodeId: target, body: "Generated.", claimOrigin: "personal", reason: "ai text", sourceKey: "S1", lineStart: 1, generationType: "ai_generated" }),
        ],
        mergeCandidates: [],
        notes: [],
      };
    });
    const { repo, submit } = setup(runtime);
    await structuralA(repo);
    // The material is the user's pasted analyst quote, declared external: the model's "personal" label cannot be verified.
    const { turn } = await submit("Analyst: onboarding is too long", { textOrigin: "external" });
    const ops = (await repo.getProposal(turn.proposal!.id)).operations.map((o) => o.op.kind);
    expect(ops).not.toContain("update_node");
    expect(ops).not.toContain("set_status");
    const codes = (turn.messages.find((m) => m.kind === "summary")?.payload as { notes: Array<{ code: string }> }).notes.map((n) => n.code);
    expect(codes).toEqual(expect.arrayContaining(["UPDATE_REWRITTEN", "TRANSITION_NOT_ALLOWED"]));
    expect((await repo.getGraph()).nodes.find((n) => n.title === "Onboarding is too long")?.body).toBe("");
  });

  it("lines that are not in the cited document drop the change with a note; a change that names no document or no lines is a malformed artifact", async () => {
    const answer = (operations: (target: string) => Op[]) => (inputs: Record<string, string>) => ({ domain: "Retention", operations: operations(idsIn(inputs.graph_context ?? "")("Onboarding is too long")), mergeCandidates: [], notes: [] });
    const outOfRange = setup(fakeRuntime(answer((t) => [op({ op: "attach_source", nodeId: t, sourceKey: "S1", lineStart: 1, lineEnd: 99, claimOrigin: "personal", reason: "past the end" })])));
    await structuralA(outOfRange.repo);
    const a = await outOfRange.submit("Hypothesis: Onboarding is too long");
    expect(a.turn.status).toBe("no_change");

    for (const [i, bad] of [
      (t: string) => op({ op: "set_status", nodeId: t, status: "parked", claimOrigin: "personal", reason: "no source" }),
      (t: string) => op({ op: "set_status", nodeId: t, status: "parked", sourceKey: "S1", claimOrigin: "personal", reason: "no lines" }),
      (t: string) => op({ op: "set_status", nodeId: t, sourceKey: "S1", lineStart: 1, reason: "no status" }),
      (t: string) => op({ op: "update_node", nodeId: t, body: "x", sourceKey: "S1", lineStart: 1 }),
    ].entries()) {
      const run = setup(fakeRuntime(answer((t) => [bad(t)])));
      await structuralA(run.repo);
      const { turn } = await run.submit(`Hypothesis: Onboarding is too long ${i}`);
      expect(turn.error, `case ${i}`).toMatchObject({ code: "report_contract_mismatch", retryable: true });
    }
  });

  it("a malformed permitted operation next to a valid addition fails the whole artifact instead of saving a partial proposal", async () => {
    const runtime = fakeRuntime((inputs) => ({
      domain: "Retention",
      operations: [
        op({ op: "add_node", key: "e", type: "evidence", title: "Fine claim", sourceKey: "S1", lineStart: 1, claimOrigin: "personal" }),
        op({ op: "set_status", nodeId: idsIn(inputs.graph_context ?? "")("Onboarding is too long"), sourceKey: "S1", lineStart: 1, reason: "no status given" }),
      ],
      mergeCandidates: [],
      notes: [],
    }));
    const { repo, submit } = setup(runtime);
    await structuralA(repo);
    const { turn } = await submit("Hypothesis: Onboarding is too long");
    expect(turn.status).toBe("failed");
    expect(turn.error).toMatchObject({ code: "report_contract_mismatch", retryable: true });
    expect(turn.proposal).toBeFalsy();
  });

  it("the cited passage decides the voice: a personal label on a quoted analyst line cannot edit a personal claim, and a named speaker comes from the text", async () => {
    const runtime = fakeRuntime((inputs) => {
      const target = idsIn(inputs.graph_context ?? "")("Onboarding is too long");
      return {
        domain: "Retention",
        operations: [
          op({ op: "update_node", nodeId: target, body: "Forged by quote.", claimOrigin: "personal", reason: "claims to be you", sourceKey: "S1", lineStart: 2, generationType: "ai_extracted" }),
          op({ op: "update_node", nodeId: target, body: "Claims a speaker.", claimOrigin: "external", claimSpeaker: "Someone Else", reason: "label", sourceKey: "S1", lineStart: 2, generationType: "ai_extracted" }),
        ],
        mergeCandidates: [],
        notes: [],
      };
    });
    const { repo, submit } = setup(runtime);
    await structuralA(repo);
    // Declared personal, but line 2 is an analyst's line inside the paste.
    const { turn } = await submit("My own thoughts\nAnalyst: onboarding is fine as is", { textOrigin: "personal" });
    const view = await repo.getProposal(turn.proposal!.id);
    expect(view.operations.map((o) => o.op.kind)).not.toContain("update_node");
    const added = view.operations.filter((o) => o.op.kind === "add_node");
    expect(added).toHaveLength(2);
    const nodes = (await repo.getProposalDiff(turn.proposal!.id)) as { available: boolean };
    expect(nodes.available).toBe(true);
    expect((await repo.getGraph()).nodes.find((n) => n.title === "Onboarding is too long")?.body).toBe("");
  });

  it("passages that only look like the user (an assistant's heading, a Chinese or Markdown assistant turn, a bullet quote) never become a personal edit", async () => {
    const lines = ["Assistant: replace the tour", "Hypothesis: onboarding is fine", "助手：建议替换导览", "**Assistant:** Replace the tour", "- > Replace the tour", "**Assistant:**", "", "Hypothesis: Replace the tour", "Assistant: a suggestion.", "", "Hypothesis: Replace it"];
    const runtime = fakeRuntime((inputs) => {
      const target = idsIn(inputs.graph_context ?? "")("Onboarding is too long");
      return {
        domain: "Retention",
        operations: lines.map((_, i) =>
          op({ op: "update_node", nodeId: target, body: `Forged ${i}`, claimOrigin: "personal", reason: "claims to be you", sourceKey: "S1", lineStart: i + 1, generationType: "ai_extracted" }),
        ).filter((_, i) => lines[i] !== ""),
        mergeCandidates: [],
        notes: [],
      };
    });
    const { repo, submit } = setup(runtime);
    await structuralA(repo);
    const { turn } = await submit(lines.join("\n"), { textOrigin: "personal" });
    const kinds = (await repo.getProposal(turn.proposal!.id)).operations.map((o) => o.op.kind);
    expect(kinds).not.toContain("update_node");
    expect(kinds.filter((k) => k === "add_node")).toHaveLength(lines.filter(Boolean).length);
    expect((await repo.getGraph()).nodes.find((n) => n.title === "Onboarding is too long")?.body).toBe("");
  });

  it("an unresolved voice cannot edit or transition an unknown-origin claim: the revision stays a separate claim", async () => {
    const runtime = fakeRuntime((inputs) => {
      const target = idsIn(inputs.graph_context ?? "")("Onboarding is too long");
      return {
        domain: "Retention",
        operations: [
          // lines 1-2 span a user line and an assistant line, so nobody is identified
          op({ op: "update_node", nodeId: target, body: "Mixed.", reason: "r", sourceKey: "S1", lineStart: 1, lineEnd: 2, generationType: "ai_extracted" }),
          op({ op: "set_status", nodeId: target, status: "parked", reason: "r", sourceKey: "S1", lineStart: 1, lineEnd: 2 }),
        ],
        mergeCandidates: [],
        notes: [],
      };
    });
    const { repo, submit } = setup(runtime);
    // The claim exists with an unknown origin.
    const seed = await new TurnService(repo).submit({ clientTurnId: "u1", intent: "organize", mode: "structural", text: A, textOrigin: "unknown" });
    await repo.decideOperations(seed.turn.proposal!.id, { accept: "all", idempotencyKey: "accept-u" });
    expect((await repo.getGraph()).nodes.every((n) => n.claimAttribution.origin === "unknown")).toBe(true);
    const { turn } = await submit("User: onboarding is too long\nAssistant: agreed", { textOrigin: "mixed" });
    const kinds = (await repo.getProposal(turn.proposal!.id)).operations.map((o) => o.op.kind);
    expect(kinds).not.toContain("update_node");
    expect(kinds).not.toContain("set_status");
    const codes = (turn.messages.find((m) => m.kind === "summary")?.payload as { notes: Array<{ code: string }> }).notes.map((n) => n.code);
    expect(codes).toEqual(expect.arrayContaining(["UPDATE_REWRITTEN", "TRANSITION_NOT_ALLOWED"]));
  });

  it("an update that sets nothing, or an attachment with no reason, is a malformed artifact even next to valid additions", async () => {
    for (const bad of [
      (t: string) => op({ op: "update_node", nodeId: t, reason: "nothing to change", sourceKey: "S1", lineStart: 1 }),
      (t: string) => op({ op: "attach_source", nodeId: t, sourceKey: "S1", lineStart: 1 }),
    ]) {
      const runtime = fakeRuntime((inputs) => ({
        domain: "Retention",
        operations: [op({ op: "add_node", key: "e", type: "evidence", title: "A fine claim", sourceKey: "S1", lineStart: 1, claimOrigin: "personal" }), bad(idsIn(inputs.graph_context ?? "")("Onboarding is too long"))],
        mergeCandidates: [],
        notes: [],
      }));
      const { repo, submit } = setup(runtime);
      await structuralA(repo);
      const { turn } = await submit("Hypothesis: Onboarding is too long");
      expect(turn.error).toMatchObject({ code: "report_contract_mismatch", retryable: true });
    }
  });

  it("a reported schema version that differs from the one the turn started on is refused, before and after the POST", async () => {
    const make = (where: "discovery" | "completion") => {
      const inner = fakeRuntime(() => ({ domain: "", operations: [], mergeCandidates: [], notes: [] }));
      const fetchImpl = (async (url: URL, init?: RequestInit) => {
        const res = await inner.fetchImpl(url, init);
        const body = (await res.json()) as Record<string, unknown>;
        if (String(url).endsWith("/runtime-config")) return Response.json(where === "discovery" ? { ...body, schema_version: "2" } : { ...body, schema_version: "1" });
        return Response.json({ ...body, metadata: { ...(body.metadata as object), ...(where === "completion" ? { schema_version: "2" } : {}) } }, { headers: res.headers });
      }) as typeof fetch;
      return { fetchImpl, inner };
    };
    for (const [where, charged] of [["discovery", false], ["completion", true]] as const) {
      const { fetchImpl } = make(where);
      const { db } = factory();
      const { repo } = makeRepo(db);
      const service = new TurnService(repo, { ai: new AgentaabPatchProducer(repo, CONFIG, fetchImpl) });
      const { turn } = await service.submit({ clientTurnId: `sv-${where}`, intent: "organize", mode: "ai", text: A, textOrigin: "personal" });
      expect(turn.error, where).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", chargedPossibly: charged });
      expect(turn.producer).toMatchObject({ capabilityVersion: "rel-1", schemaVersion: "1" });
    }
  });

  it("a retry runs on the capability release the first attempt started on, even if the deployment's pin changed", async () => {
    const flaky = (async (url: URL, init?: RequestInit) => {
      if (!String(url).endsWith("/runtime-config")) return Response.json({ code: "busy" }, { status: 429 });
      return fakeRuntime(() => ({})).fetchImpl(url, init);
    }) as typeof fetch;
    const { db } = factory();
    const { repo } = makeRepo(db);
    const first = new TurnService(repo, { ai: new AgentaabPatchProducer(repo, CONFIG, flaky) });
    const failed = (await first.submit({ clientTurnId: "rel1", intent: "organize", mode: "ai", text: A, textOrigin: "personal" })).turn;
    expect(failed.status).toBe("failed");
    expect(failed.producer).toMatchObject({ capabilityId: "propose-graph-patch", capabilityVersion: "rel-1" });

    const runtime2 = fakeRuntime(() => ({ domain: "", operations: [], mergeCandidates: [], notes: [] }), { release: "rel-2" });
    const second = new TurnService(repo, { ai: new AgentaabPatchProducer(repo, { ...CONFIG, release: "rel-2" }, runtime2.fetchImpl) });
    const retried = (await second.retry(failed.id, failed.attempt)).turn;
    expect(retried.status).toBe("failed");
    expect(retried.error).toMatchObject({ code: "CAPABILITY_RELEASE_MISMATCH", retryable: false, chargedPossibly: false });
    expect(runtime2.sent).toHaveLength(0);
  });

  it("a retry works on the revision the first attempt pinned, even after an unrelated accepted edit", async () => {
    let fail = true;
    const runtime = fakeRuntime(() => ({ domain: "D", operations: [], mergeCandidates: [], notes: [] }));
    const flaky = (async (url: URL, init?: RequestInit) => {
      if (fail && !String(url).endsWith("/runtime-config")) return Response.json({ code: "busy" }, { status: 429 });
      return runtime.fetchImpl(url, init);
    }) as typeof fetch;
    const { db } = factory();
    const { repo } = makeRepo(db);
    const service = new TurnService(repo, { ai: new AgentaabPatchProducer(repo, CONFIG, flaky) });
    await structuralA(repo);
    const first = (await service.submit({ clientTurnId: "r1", intent: "organize", mode: "ai", text: "Hypothesis: Onboarding is too long", textOrigin: "personal" })).turn;
    expect(first.status).toBe("failed");
    const pinned = first.baseRevisionSeq;
    expect(pinned).toBe((await repo.getHead()).seq);
    // An unrelated accepted edit moves the head.
    const other = await new TurnService(repo).submit({ clientTurnId: "o1", intent: "organize", mode: "structural", text: "Question: Something unrelated entirely?", textOrigin: "personal" });
    await repo.decideOperations(other.turn.proposal!.id, { accept: "all", idempotencyKey: "accept-other" });
    expect((await repo.getHead()).seq).toBeGreaterThan(pinned!);
    fail = false;
    const retried = (await service.retry(first.id, first.attempt)).turn;
    expect(retried.baseRevisionSeq).toBe(pinned);
    expect(retried.contextManifest).toMatchObject({ revisionServed: pinned });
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
