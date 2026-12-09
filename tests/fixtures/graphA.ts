import type { GraphRepository, NewPatchProposal } from "../../src/domain/repository";
import type { ExplorationEdge, ExplorationNode, Source } from "../../src/domain/types";

export interface GraphASeed {
  q: ExplorationNode;
  h: ExplorationNode;
  e1: ExplorationNode;
  r: ExplorationNode;
  edgeQH: ExplorationEdge;
  edgeE1H: ExplorationEdge;
  sourceE1: Source;
  headSeq: number;
}

/**
 * Shared fixture Graph A (§11.1):
 * - Question Q (personal)
 * - Hypothesis H (personal, `led_to` from Q)
 * - Evidence E1 (external, anchored, `supports` H)
 * - Frontier F on node R with status `parked`
 */
export async function seedGraphA(repo: GraphRepository): Promise<GraphASeed> {
  const { node: q } = await repo.createNode({
    type: "question",
    title: "Will HBM supply stay tight through 2027?",
    body: "Core investment question",
    domain: "Semiconductors",
    claimAttribution: { origin: "personal", speaker: null, evidence: null },
    x: 100,
    y: 100,
  });

  const { node: h, edge: edgeQH } = await repo.createNode({
    type: "hypothesis",
    title: "CoWoS capacity limits HBM ramp",
    body: "Initial packaging bottleneck thesis",
    domain: "Semiconductors",
    claimAttribution: { origin: "personal", speaker: null, evidence: null },
    parent: { nodeId: q.id, edgeType: "led_to" },
    x: 320,
    y: 100,
  });

  // Create E1 via a patch proposal so it is external + anchored + supports H
  const e1Patch = await repo.createPatchProposal({
    source: {
      kind: "markdown",
      origin: "external",
      name: "semianalysis-q1.md",
      content: "> SemiAnalysis: Evidence: CoWoS wafer starts are fully allocated through 2026",
    },
    domain: "Semiconductors",
    operations: [
      {
        opId: "seed-add-e1",
        kind: "add_node",
        node: {
          type: "evidence",
          title: "CoWoS wafer starts are fully allocated through 2026",
          body: "Channel check from SemiAnalysis",
          domain: "Semiconductors",
          confidence: 0.9,
          generationType: "ai_extracted",
          anchor: {
            lineStart: 1,
            lineEnd: 1,
            quote: "> SemiAnalysis: Evidence: CoWoS wafer starts are fully allocated through 2026",
          },
          claimAttribution: { origin: "external", speaker: "SemiAnalysis", evidence: "Channel check" },
          x: 540,
          y: 100,
        },
      },
    ],
  });
  await repo.decideOperations(e1Patch.proposal.id, { accept: "all", idempotencyKey: "seed-e1" });
  const graphAfterE1 = await repo.getGraph();
  const e1 = graphAfterE1.nodes.find((n) => n.title === "CoWoS wafer starts are fully allocated through 2026")!;
  const edgeE1H = await repo.createEdge({ sourceId: e1.id, targetId: h.id, type: "supports" });
  const sourceE1 = await repo.getSource(e1Patch.proposal.sourceId);

  const { node: rRaw } = await repo.createNode({
    type: "question",
    title: "Check Micron HBM3e yield trajectory",
    body: "Parked pending Q2 earnings",
    domain: "Semiconductors",
    claimAttribution: { origin: "personal", speaker: null, evidence: null },
    x: 320,
    y: 280,
  });
  await repo.updateNode(rRaw.id, { status: "parked", stopNote: "Waiting for Q2 earnings release" });
  const r = await repo.setFrontier(rRaw.id, {
    potential: "medium",
    uncertainty: "high",
    nextAction: "Review Micron Q2 transcript",
    reopenCondition: "Q2 earnings published",
  });

  const head = await repo.getHead();
  return {
    q: (await repo.getNode(q.id))!,
    h: (await repo.getNode(h.id))!,
    e1: (await repo.getNode(e1.id))!,
    r,
    edgeQH: edgeQH!,
    edgeE1H,
    sourceE1,
    headSeq: head.seq,
  };
}

/**
 * Shared fixture Input B (§11.1):
 * - add_node E2 (evidence, external, anchored)
 * - add_edge E2 supports H (depends on E2)
 * - add_edge Q led_to E1 (link between existing nodes)
 * - update_node H body/confidence
 * - set_status R parked -> open + set_frontier R (reopen)
 * - attach_source on E1 (extra evidence for an existing claim)
 */
export function buildInputBPatch(seed: GraphASeed, e2NodeId = "node-e2-stable", edgeE2HId = "edge-e2-h-stable", edgeQE1Id = "edge-q-e1-stable"): NewPatchProposal {
  return {
    source: {
      kind: "markdown",
      origin: "external",
      name: "q2-channel-update.md",
      content: [
        "> Supply Chain Report: Evidence: TSMC raised 2027 CoWoS capacity target by 20%",
        "> Supply Chain Report: CoWoS wafer starts remain fully booked into early 2027",
      ].join("\n"),
    },
    domain: "Semiconductors",
    inputKind: "patch",
    operations: [
      {
        opId: "op-add-e2",
        kind: "add_node",
        node: {
          id: e2NodeId,
          type: "evidence",
          title: "TSMC raised 2027 CoWoS capacity target by 20%",
          body: "Q2 supply chain confirmation",
          domain: "Semiconductors",
          confidence: 0.85,
          generationType: "ai_extracted",
          anchor: {
            lineStart: 1,
            lineEnd: 1,
            quote: "> Supply Chain Report: Evidence: TSMC raised 2027 CoWoS capacity target by 20%",
          },
          claimAttribution: { origin: "external", speaker: "Supply Chain Report", evidence: "Q2 update" },
        },
      },
      {
        opId: "op-edge-e2-h",
        kind: "add_edge",
        edge: {
          id: edgeE2HId,
          sourceId: e2NodeId,
          targetId: seed.h.id,
          type: "supports",
          generationType: "ai_extracted",
        },
        dependsOn: ["op-add-e2"],
      },
      {
        opId: "op-edge-q-e1",
        kind: "add_edge",
        edge: {
          id: edgeQE1Id,
          sourceId: seed.q.id,
          targetId: seed.e1.id,
          type: "led_to",
          generationType: "ai_extracted",
        },
      },
      {
        opId: "op-update-h",
        kind: "update_node",
        nodeId: seed.h.id,
        set: {
          body: "Updated packaging bottleneck thesis with Q2 capacity figures",
          confidence: 0.82,
        },
      },
      {
        opId: "op-reopen-r-status",
        kind: "set_status",
        nodeId: seed.r.id,
        status: "open",
        stopNote: null,
      },
      {
        opId: "op-reopen-r-frontier",
        kind: "set_frontier",
        nodeId: seed.r.id,
        set: {
          potential: "high",
          uncertainty: "medium",
          nextAction: "Compare Micron HBM3e yield against SK Hynix",
          blockedBy: null,
          reopenCondition: null,
        },
      },
      {
        opId: "op-attach-e1",
        kind: "attach_source",
        nodeId: seed.e1.id,
        anchor: {
          lineStart: 2,
          lineEnd: 2,
          quote: "> Supply Chain Report: CoWoS wafer starts remain fully booked into early 2027",
        },
        claimAttribution: { origin: "external", speaker: "Supply Chain Report", evidence: "Second independent source" },
      },
    ],
  };
}
