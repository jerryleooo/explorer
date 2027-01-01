import { describe, expect, it } from "vitest";
import { TurnService, type SubmitTurnBody } from "../src/conversation/turnService";
import { DRIVERS, makeRepo } from "./conversationHelpers";

describe.each(DRIVERS)("[%s] AC4(a)/AC2 repeated content and no-op determination (§4.5)", (_name, factory) => {
  const setup = () => {
    const { db, sqlite } = factory();
    const { repo } = makeRepo(db);
    const service = new TurnService(repo);
    let n = 0;
    const submit = (over: Partial<SubmitTurnBody> = {}) => service.submit({ clientTurnId: `rp-${++n}-turn-id`, intent: "organize", mode: "structural", ...over });
    const accept = (id: string) => repo.decideOperations(id, { accept: "all", idempotencyKey: `acc-${id}` });
    return { repo, submit, accept, sqlite, service };
  };
  const addNodes = async (repo: ReturnType<typeof setup>["repo"], proposalId: string) =>
    (await repo.getProposal(proposalId)).operations.filter((o) => o.op.kind === "add_node");

  it("AC2: the same paragraph as personal and as external keeps each origin; the external one is not a no-op and not an inherited personal claim", async () => {
    const { repo, submit, accept } = setup();
    const personal = await submit({ text: "Hypothesis: Retention is driven by onboarding", textOrigin: "personal" });
    await accept(personal.turn.proposal!.id);
    const external = await submit({ text: "Hypothesis: Retention is driven by onboarding", textOrigin: "external" });
    expect(external.turn.status).toBe("completed");
    const proposal = await repo.getProposal(external.turn.proposal!.id);
    const op = proposal.operations.find((o) => o.op.kind === "add_node")!;
    const diff = await repo.getProposalDiff(external.turn.proposal!.id);
    expect(diff.available).toBe(true);
    expect(op).toBeDefined();
    await accept(external.turn.proposal!.id);
    const nodes = (await repo.getGraph()).nodes;
    expect(nodes.map((n) => n.claimAttribution.origin).sort()).toEqual(["external", "personal"]);
  });

  it("normalized-equivalent title and body repeats are dropped; a changed confidence or body stays reviewable", async () => {
    const { repo, submit, accept } = setup();
    const first = await submit({ text: "Hypothesis: Onboarding is too long", textOrigin: "personal" });
    await accept(first.turn.proposal!.id);
    // Normalized-equivalent text is the same claim; its different source occurrence is only new evidence.
    const same = await submit({ text: "hypothesis:   ONBOARDING is too long.", textOrigin: "personal" });
    expect((await repo.getProposal(same.turn.proposal!.id)).operations.map((o) => o.op.kind)).toEqual(["attach_source"]);
    await accept(same.turn.proposal!.id);
    expect((await repo.getGraph()).nodes).toHaveLength(1);
    const exact = await submit({ text: "Hypothesis: Onboarding is too long", textOrigin: "personal" });
    expect(exact.turn.status).toBe("no_change");
    const paraphrase = await submit({ text: "Hypothesis: The onboarding flow takes too long", textOrigin: "personal" });
    expect(paraphrase.turn.status).toBe("completed");
    const nodes = await addNodes(repo, paraphrase.turn.proposal!.id);
    expect(nodes).toHaveLength(1);
    const proposal = await repo.getProposal(paraphrase.turn.proposal!.id);
    expect(proposal.proposal.mergeCandidates.length).toBeGreaterThan(0); // advisory duplicate, never a silent drop
  });

  it("AC4(a) same source, new request: focus or a changed head still runs the producer; the repeat of an accepted claim with new evidence attaches the new occurrence", async () => {
    const { repo, submit, accept } = setup();
    const first = await submit({ text: "Hypothesis: Onboarding is too long", textOrigin: "personal" });
    await accept(first.turn.proposal!.id);
    const evidence = await submit({ text: "Hypothesis: Onboarding is too long\nEvidence: users abandon at step 4", textOrigin: "personal" });
    expect(evidence.turn.status).toBe("completed");
    const kinds = (await repo.getProposal(evidence.turn.proposal!.id)).operations.map((o) => o.op.kind).sort();
    expect(kinds).toContain("add_node"); // only the evidence is new
    expect(kinds.filter((k) => k === "add_node")).toHaveLength(1);
    const existingId = (await repo.getGraph()).nodes[0]!.id;
    const withFocus = await submit({ text: "Hypothesis: Onboarding is too long", textOrigin: "personal", focus: { nodeIds: [existingId] } });
    expect(withFocus.turn.status).toBe("no_change");
    expect(withFocus.turn.contextManifest.retrieval).toBe("not_used");
  });

  it("files attached with a node in focus expand under it; typed text does not; refining keeps their place", async () => {
    const { repo, submit, accept } = setup();
    const { node: root } = await repo.createNode({ type: "question", title: "Why do people leave?" });
    const { node: other } = await repo.createNode({ type: "question", title: "Something else" });
    const under = async (proposalId: string, parentId: string) => {
      const { graph } = await repo.getProposal(proposalId);
      return graph.edges.filter((e) => e.sourceId === parentId).map((e) => graph.nodes.find((n) => n.id === e.targetId)?.title).sort();
    };
    const file = { name: "doc.md", content: "Question: Is it price?\n- Hypothesis: too expensive\n" };
    const first = await submit({ text: "Question: Typed aside?", attachments: [file], focus: { nodeIds: [root.id] } });
    const p1 = first.turn.proposal!.id;
    expect(await under(p1, root.id)).toEqual(["Is it price?"]);

    // Another node is selected while refining: the earlier file stays, the new one goes under the new selection.
    const refined = await submit({ refinesProposalId: p1, attachments: [{ name: "more.md", content: "Question: Is it speed?" }], focus: { nodeIds: [other.id] } });
    const p2 = refined.turn.proposal!.id;
    expect(await under(p2, root.id)).toEqual(["Is it price?"]);
    expect(await under(p2, other.id)).toEqual(["Is it speed?"]);

    await accept(p2);
    const again = await submit({ attachments: [file], focus: { nodeIds: [root.id] } });
    expect(again.turn.status).toBe("no_change");
  });

  it("a link into the map that was rejected does not come back when the draft is refined", async () => {
    const { repo, submit } = setup();
    const { node: root } = await repo.createNode({ type: "question", title: "Why do people leave?" });
    const first = await submit({ attachments: [{ name: "doc.md", content: "Question: Is it price?" }], focus: { nodeIds: [root.id] } });
    const p1 = first.turn.proposal!.id;
    const link = (await repo.getProposal(p1)).operations.find((o) => o.op.kind === "add_edge")!;
    await repo.decideOperations(p1, { reject: [link.id], idempotencyKey: "reject-link" });
    const refined = await submit({ refinesProposalId: p1, text: "Question: More?" });
    const { graph } = await repo.getProposal(refined.turn.proposal!.id);
    expect(graph.edges.filter((e) => e.sourceId === root.id)).toEqual([]);
  });

  it("files are kept, with a note, when the focused node is gone", async () => {
    const { repo, submit } = setup();
    const { node } = await repo.createNode({ type: "question", title: "Soon gone" });
    await repo.deleteNode(node.id);
    const sent = await submit({ attachments: [{ name: "doc.md", content: "Question: Still here?" }], focus: { nodeIds: [node.id] } });
    expect(sent.turn.status).toBe("completed");
    expect(JSON.stringify(sent.turn.messages)).toContain("ATTACH_TARGET_UNAVAILABLE");
  });

  it("an identical claim from a new occurrence of different content attaches that occurrence as evidence", async () => {
    const { repo, submit, accept } = setup();
    const first = await submit({ text: "Hypothesis: Price drives churn", textOrigin: "personal" });
    await accept(first.turn.proposal!.id);
    const second = await submit({
      text: "intro line\nHypothesis: Price drives churn",
      textOrigin: "personal",
    });
    expect(second.turn.status).toBe("completed");
    const ops = (await repo.getProposal(second.turn.proposal!.id)).operations;
    expect(ops.map((o) => o.op.kind)).toEqual(["attach_source"]);
    await accept(second.turn.proposal!.id);
    const again = await submit({ text: "intro line\nHypothesis: Price drives churn", textOrigin: "personal" });
    expect(again.turn.status).toBe("no_change");
    expect((await repo.getGraph()).nodes).toHaveLength(1);
  });

  it("two distinct claims on one source: after accepting the first, the missed second is still proposable with its own quote", async () => {
    const { repo, submit, accept } = setup();
    const one = await submit({ text: "Hypothesis: Price drives churn", textOrigin: "personal" });
    await accept(one.turn.proposal!.id);
    const both = await submit({ text: "Hypothesis: Price drives churn\nHypothesis: Support quality drives churn", textOrigin: "personal" });
    const adds = await addNodes(repo, both.turn.proposal!.id);
    expect(adds).toHaveLength(1);
    await accept(both.turn.proposal!.id);
    const nodes = (await repo.getGraph()).nodes;
    expect(nodes).toHaveLength(2);
    const second = nodes.find((n) => n.title.includes("Support"))!;
    expect(second.provenance.anchor?.quote).toContain("Support quality");
  });

  it("with an identical pending draft D1, D2 is independently reviewable and linked advisorily; accepting D1 first makes D2 a duplicate conflict", async () => {
    const { repo, submit, accept, service } = setup();
    const d1 = await submit({ text: "Hypothesis: Price drives churn", textOrigin: "personal" });
    const d2 = await submit({ text: "Hypothesis: Price drives churn", textOrigin: "personal" });
    expect(d2.turn.status).toBe("completed");
    const view = await service.getThread();
    const ref = view.turns.find((t) => t.id === d2.turn.id)!.proposal!;
    expect(ref.alsoPendingIn.map((x) => x.proposalId)).toContain(d1.turn.proposal!.id);
    await accept(d1.turn.proposal!.id);
    await expect(accept(d2.turn.proposal!.id)).rejects.toMatchObject({ code: "STALE_CONFLICT" });
    expect((await repo.getGraph()).nodes).toHaveLength(1);
  });
});
