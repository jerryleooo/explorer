import type { GraphRepository } from "../../src/domain/repository";
import { mergeConfirmed } from "./confirmMerge";

export interface GraphFSeed {
  ids: Record<string, string>;
  headSeq: number;
  sourceIds: { personal: string; external: string };
  openProposalId: string;
}

/**
 * Fixture Graph F (spec §12.1), built only through real repository calls. It covers what is on `main`:
 * bilingual text with quotes/newlines/emoji, two domains with a cross-domain edge, a cycle, a node with two
 * parents, parallel edges, conflicting claims, anchors from two sources, frontier states, a merge, a deletion,
 * manual edits across several revisions, an open proposal, layout on some nodes and an ended session.
 */
export async function seedGraphF(repo: GraphRepository): Promise<GraphFSeed> {
  const ids: Record<string, string> = {};
  const session = await repo.startSession("探索 session 🚀");

  const make = async (key: string, input: Parameters<GraphRepository["createNode"]>[0]) => {
    const { node } = await repo.createNode(input);
    ids[key] = node.id;
    return node;
  };

  await make("q", {
    type: "question",
    title: "HBM 供应会紧张到 2027 吗? “quoted” & <tags>",
    body: "第一行\n第二行 with \"quotes\" and emoji 🧠\n  indented",
    domain: "chips",
    claimAttribution: { origin: "personal", speaker: null, evidence: null },
    x: 100,
    y: 100,
    pinned: true,
  });
  await make("a", { type: "hypothesis", title: "Packaging limits ramp", domain: "chips", x: 300, y: 100 });
  await make("b", { type: "hypothesis", title: "先进封装是瓶颈", domain: "chips", x: 500, y: 100 });
  await make("c", { type: "evidence", title: "Cycle closer", domain: "chips" });
  await make("p", { type: "finding", title: "Power constrains data centers", domain: "power" });

  // Cycle A -> B -> C -> A, a node with two parents (C from B and from Q), parallel edges, a cross-domain edge.
  await repo.createEdge({ sourceId: ids.a!, targetId: ids.b!, type: "led_to" });
  await repo.createEdge({ sourceId: ids.a!, targetId: ids.b!, type: "supports" });
  await repo.createEdge({ sourceId: ids.b!, targetId: ids.c!, type: "led_to" });
  await repo.createEdge({ sourceId: ids.c!, targetId: ids.a!, type: "requires" });
  await repo.createEdge({ sourceId: ids.q!, targetId: ids.c!, type: "led_to" });
  await repo.createEdge({ sourceId: ids.q!, targetId: ids.p!, type: "similar_to" });

  // External evidence from two different sources, the second contradicting the personal claim.
  const first = await repo.createPatchProposal({
    source: { kind: "markdown", origin: "external", name: "semi-note.md", content: "> Analyst: CoWoS is fully booked\nsecond line" },
    domain: "chips",
    inputKind: "patch",
    operations: [
      {
        opId: "f-e1",
        kind: "add_node",
        node: {
          id: "f-evidence-1",
          type: "evidence",
          title: "CoWoS fully booked",
          body: "Channel check",
          domain: "chips",
          confidence: 0.8,
          generationType: "ai_extracted",
          anchor: { lineStart: 1, lineEnd: 1, quote: "> Analyst: CoWoS is fully booked" },
          claimAttribution: { origin: "external", speaker: "Analyst", evidence: "channel check" },
        },
      },
      { opId: "f-e1-edge", kind: "add_edge", edge: { id: "f-edge-1", sourceId: "f-evidence-1", targetId: ids.a!, type: "supports" }, dependsOn: ["f-e1"] },
    ],
  });
  await repo.decideOperations(first.proposal.id, { accept: "all", idempotencyKey: "f-1" });
  ids.e1 = "f-evidence-1";
  ids.firstSource = first.proposal.sourceId;

  const second = await repo.createPatchProposal({
    source: { kind: "text", origin: "personal", name: "my-notes.txt", content: "I think packaging is NOT the limit\nbecause of 台积电 expansion" },
    domain: "chips",
    inputKind: "patch",
    operations: [
      {
        opId: "s-e2",
        kind: "add_node",
        node: {
          id: "f-claim-2",
          type: "hypothesis",
          title: "Packaging is not the limit",
          domain: "chips",
          generationType: "human",
          anchor: { lineStart: 1, lineEnd: 2, quote: "I think packaging is NOT the limit" },
          claimAttribution: { origin: "personal", speaker: null, evidence: null },
        },
      },
      { opId: "s-e2-edge", kind: "add_edge", edge: { id: "f-edge-2", sourceId: "f-claim-2", targetId: ids.a!, type: "contradicts" }, dependsOn: ["s-e2"] },
      { opId: "s-attach", kind: "attach_source", nodeId: "f-evidence-1", anchor: { lineStart: 2, lineEnd: 2, quote: "because of 台积电 expansion" } },
    ],
  });
  await repo.decideOperations(second.proposal.id, { accept: "all", idempotencyKey: "f-2" });
  ids.claim2 = "f-claim-2";
  ids.secondSource = second.proposal.sourceId;

  // Frontier states: open, parked, reopened.
  await repo.setFrontier(ids.a!, { potential: "high", uncertainty: "medium", nextAction: "Compare yields" });
  await repo.updateNode(ids.b!, { status: "parked", stopNote: "Waiting for Q2" });
  await repo.setFrontier(ids.b!, { potential: "low", uncertainty: "high", reopenCondition: "Q2 published" });
  await repo.updateNode(ids.b!, { status: "open", stopNote: null });
  await repo.setFrontier(ids.b!, { nextAction: "Reopened: review transcript" });

  // Manual edits across revisions, a merge and a deletion.
  await repo.updateNode(ids.a!, { confidence: 0.6, body: "Edited body 𝒳" });
  await repo.updateNode(ids.q!, { title: "HBM 供应会紧张到 2027 吗? (edited)" });
  await make("dup", { type: "hypothesis", title: "Packaging limits ramp (dup)", domain: "chips" });
  await mergeConfirmed(repo, ids.dup!, ids.a!);
  await make("gone", { type: "question", title: "Temporary node", domain: "power" });
  await repo.deleteNode(ids.gone!);

  // An open proposal that only drafts exist for.
  const open = await repo.createPatchProposal({
    source: { kind: "text", origin: "external", name: "open.txt", content: "Pending idea" },
    domain: "chips",
    inputKind: "patch",
    operations: [
      { opId: "o-1", kind: "add_node", node: { id: "f-open-node", type: "question", title: "Pending draft node", domain: "chips", generationType: "ai_extracted" } },
      { opId: "o-2", kind: "update_node", nodeId: ids.q!, set: { confidence: 0.9 } },
    ],
  });
  await repo.endSession(session.id);

  const head = await repo.getHead();
  return { ids, headSeq: head.seq, sourceIds: { personal: ids.secondSource!, external: ids.firstSource! }, openProposalId: open.proposal.id };
}
