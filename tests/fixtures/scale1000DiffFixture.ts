import type {
  DiffEntry,
  DiffSummary,
  EdgeType,
  ExplorationEdge,
  ExplorationNode,
  Graph,
  GraphDiff,
  NodeType,
} from "../../src/domain/types";

export interface Scale1000DiffFixture {
  graph: Graph;
  diff: GraphDiff;
  /** IDs of key targets in Distant Branch Region 1 & Region 2 for deterministic E2E & unit assertions */
  targets: {
    region1DeepAddedId: string;
    region1UpdatedId: string;
    region1RemovedGhostId: string;
    region1RemovedParentId: string;
    region2DeepAddedId: string;
    region2SharedMultiParentId: string;
    region2ParentAId: string;
    region2ParentBId: string;
    region2ReopenedFrontierId: string;
    edgeOnlyId: string;
    crossDomainEdgeId: string;
    disconnectedChangedId: string;
    unassignedChangedId: string;
  };
}

/**
 * Shared #7 / #8 Scale Fixture (Spec §11.1 AC7, AC8, AC9):
 * - 1,056 persisted nodes across 6 named domains + "" ("Unassigned")
 * - >= 12 exploration levels, directed cycles, multi-parent hubs, cross-domain links, disconnected islands
 * - Authoritative #6 GraphDiff touching two distant initially offscreen/collapsed deep branches:
 *   - node additions, node content update, edge-only link between existing nodes,
 *   - historical node & edge removals, shared multi-parent changed node,
 *   - cross-domain edge change, frontier reopen, disconnected & unassigned domain changes.
 */
export function buildScale1000DiffFixture(): Scale1000DiffFixture {
  const domains = [
    "Semiconductors",
    "Distributed Systems",
    "Climate & Grid",
    "Biotech Discovery",
    "Robotics Control",
    "Market Economics",
    "", // Unassigned
  ];
  const nodeTypes: NodeType[] = ["question", "hypothesis", "evidence", "experiment", "finding", "opportunity"];
  const edgeTypes: EdgeType[] = ["led_to", "supports", "derived_from", "requires"];

  const nodes: ExplorationNode[] = [];
  const edges: ExplorationEdge[] = [];
  const baseTs = Date.UTC(2026, 11, 1, 0, 0, 0);

  const mkNode = (
    id: string,
    seq: number,
    domain: string,
    type: NodeType,
    title: string,
    x: number,
    y: number,
    frontier = false,
  ): ExplorationNode => {
    const ts = new Date(baseTs + seq * 1000).toISOString();
    return {
      id,
      proposalId: null,
      type,
      title,
      body: `Details for ${id}`,
      status: "open",
      stopNote: null,
      confidence: 0.75,
      domain,
      sourceRefs: [],
      claimAttribution: { origin: seq % 3 === 0 ? "external" : "personal", speaker: null, evidence: null },
      x,
      y,
      pinned: false,
      createdAt: ts,
      updatedAt: ts,
      authorship: "human",
      provenance: { generationType: "human" },
      approvedByHuman: true,
      approvedAt: ts,
      frontier: frontier
        ? {
            potential: "high",
            uncertainty: "medium",
            nextAction: `Investigate ${id}`,
            blockedBy: null,
            reopenCondition: null,
            lastExploredAt: ts,
            authorship: "human",
            generationType: "human",
            approvedByHuman: true,
          }
        : null,
    };
  };

  const mkEdge = (id: string, seq: number, sourceId: string, targetId: string, type: EdgeType): ExplorationEdge => {
    const ts = new Date(baseTs + 500_000 + seq * 1000).toISOString();
    return {
      id,
      proposalId: null,
      sourceId,
      targetId,
      type,
      createdAt: ts,
      authorship: "human",
      provenance: { generationType: "human" },
      approvedByHuman: true,
      approvedAt: ts,
    };
  };

  let seq = 1;
  let edgeSeq = 1;

  // Build 6 named domains × 165 nodes = 990 nodes + 66 Unassigned nodes = 1,056 nodes total.
  // Each named domain has a 14-level deep spine + branching subtrees + cycles + multi-parent hubs + disconnected islands.
  for (let dIdx = 0; dIdx < domains.length; dIdx++) {
    const dom = domains[dIdx]!;
    const count = dom === "" ? 66 : 165;
    const domPrefix = dom === "" ? "un" : `d${dIdx}`;
    const baseX = (dIdx % 3) * 4200;
    const baseY = Math.floor(dIdx / 3) * 2800;

    // 14-level deep spine
    const spineDepth = dom === "" ? 10 : 14;
    for (let lvl = 0; lvl < spineDepth; lvl++) {
      const id = `${domPrefix}-s${lvl}`;
      nodes.push(
        mkNode(
          id,
          seq++,
          dom,
          nodeTypes[lvl % nodeTypes.length]!,
          `${dom || "Unassigned"} L${lvl + 1} 核心主干节点 ${id}`,
          baseX + lvl * 280,
          baseY,
          lvl === spineDepth - 1,
        ),
      );
      if (lvl > 0) {
        edges.push(mkEdge(`e-${edgeSeq++}`, edgeSeq, `${domPrefix}-s${lvl - 1}`, id, edgeTypes[lvl % edgeTypes.length]!));
      }
    }

    // Add a cycle back-edge in each domain
    edges.push(mkEdge(`e-cyc-${edgeSeq++}`, edgeSeq, `${domPrefix}-s5`, `${domPrefix}-s2`, "requires"));

    // Remaining nodes in this domain: fan out off spine levels, plus 4 disconnected nodes at the end
    const remaining = count - spineDepth;
    for (let k = 0; k < remaining; k++) {
      const id = `${domPrefix}-n${k}`;
      const isDisconnected = k >= remaining - 4;
      const parentLvl = k % spineDepth;
      const branchRow = Math.floor(k / spineDepth) + 1;
      nodes.push(
        mkNode(
          id,
          seq++,
          dom,
          nodeTypes[(k + 1) % nodeTypes.length]!,
          `${dom || "Unassigned"} branch ${k + 1} (${id})`,
          baseX + parentLvl * 280 + (branchRow % 2) * 32,
          baseY + branchRow * 124,
          k % 27 === 0,
        ),
      );
      if (!isDisconnected) {
        const parentId = branchRow === 1 ? `${domPrefix}-s${parentLvl}` : `${domPrefix}-n${k - spineDepth}`;
        edges.push(mkEdge(`e-${edgeSeq++}`, edgeSeq, parentId, id, edgeTypes[k % edgeTypes.length]!));
        // Multi-parent synthesis every 15th node
        if (k > 2 && k % 15 === 0) {
          edges.push(mkEdge(`e-mp-${edgeSeq++}`, edgeSeq, `${domPrefix}-s${(parentLvl + 1) % spineDepth}`, id, "supports"));
        }
      }
    }
  }

  // Add cross-domain links between all adjacent named domains
  for (let dIdx = 0; dIdx < 5; dIdx++) {
    edges.push(mkEdge(`e-xd-${edgeSeq++}`, edgeSeq, `d${dIdx}-s4`, `d${dIdx + 1}-s3`, "similar_to"));
    edges.push(mkEdge(`e-xd-${edgeSeq++}`, edgeSeq, `d${dIdx}-s9`, `d${dIdx + 1}-s8`, "requires"));
  }

  // Define authoritative #6 GraphDiff touching TWO distant deep branches (d0 level 13-14 & d4 level 12-14)
  // plus edge-only, historical removal, multi-parent shared node, cross-domain edge, disconnected & unassigned.
  const region1DeepAddedId = "d0-s13"; // Level 14 of Semiconductors
  const region1UpdatedId = "d0-s12"; // Level 13 of Semiconductors
  const region1RemovedParentId = "d0-s11"; // Level 12 parent of removed node
  const region1RemovedGhostId = "d0-removed-ghost-1";
  const removedGhostNode = mkNode(
    region1RemovedGhostId,
    9999,
    "Semiconductors",
    "hypothesis",
    "Deprecated wafer-scale packaging thesis (removed)",
    12 * 280,
    180,
  );
  const removedGhostEdge = mkEdge("e-removed-ghost-1", 9999, region1RemovedParentId, region1RemovedGhostId, "led_to");

  const region2DeepAddedId = "d4-s13"; // Level 14 of Robotics Control
  const region2ParentAId = "d4-s10";
  const region2ParentBId = "d4-s11";
  const region2SharedMultiParentId = "d4-shared-mp";
  const sharedMpNode = mkNode(
    region2SharedMultiParentId,
    seq++,
    "Robotics Control",
    "finding",
    "Shared multi-parent tactile control finding (深度双父节点变更)",
    4200 + 12 * 280,
    2800 + 140,
  );
  nodes.push(sharedMpNode);
  edges.push(mkEdge(`e-mp-a`, edgeSeq++, region2ParentAId, region2SharedMultiParentId, "supports"));
  edges.push(mkEdge(`e-mp-b`, edgeSeq++, region2ParentBId, region2SharedMultiParentId, "derived_from"));

  const region2ReopenedFrontierId = "d4-s12";

  // Edge-only link between existing nodes in d1 (Distributed Systems)
  const edgeOnlyId = "e-between-existing-1";
  const edgeOnly = mkEdge(edgeOnlyId, edgeSeq++, "d1-s6", "d1-s9", "supports");
  edges.push(edgeOnly);

  // Cross-domain edge change between d2 (Climate & Grid) and d5 (Market Economics)
  const crossDomainEdgeId = "e-xd-changed-1";
  const crossDomainEdge = mkEdge(crossDomainEdgeId, edgeSeq++, "d2-s7", "d5-s6", "contradicts");
  edges.push(crossDomainEdge);

  // Disconnected node changed in d3 (Biotech Discovery)
  const disconnectedChangedId = "d3-n150"; // one of the last 4 disconnected nodes in d3
  // Unassigned domain node changed
  const unassignedChangedId = "un-s8";

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const attr = { authorship: "human" as const, generationType: "human" as const, provenance: { generationType: "human" as const } };

  const entries: DiffEntry[] = [
    {
      id: "chg-r1-add",
      kind: "node_added",
      entityType: "node",
      entityId: region1DeepAddedId,
      after: byId.get(region1DeepAddedId)!,
      domain: "Semiconductors",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-r1-upd",
      kind: "node_changed",
      entityType: "node",
      entityId: region1UpdatedId,
      before: { ...byId.get(region1UpdatedId)!, body: "Old body" },
      after: byId.get(region1UpdatedId)!,
      changes: [{ field: "body", before: "Old body", after: byId.get(region1UpdatedId)!.body }],
      domainBefore: "Semiconductors",
      domainAfter: "Semiconductors",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-r1-rem-node",
      kind: "node_removed",
      entityType: "node",
      entityId: region1RemovedGhostId,
      before: removedGhostNode,
      domain: "Semiconductors",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-r1-rem-edge",
      kind: "edge_removed",
      entityType: "edge",
      entityId: removedGhostEdge.id,
      before: removedGhostEdge,
      sourceId: removedGhostEdge.sourceId,
      targetId: removedGhostEdge.targetId,
      sourceDomain: "Semiconductors",
      targetDomain: "Semiconductors",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-r2-add",
      kind: "node_added",
      entityType: "node",
      entityId: region2DeepAddedId,
      after: byId.get(region2DeepAddedId)!,
      domain: "Robotics Control",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-r2-mp",
      kind: "node_changed",
      entityType: "node",
      entityId: region2SharedMultiParentId,
      before: { ...sharedMpNode, body: "Before tactile calibration" },
      after: sharedMpNode,
      changes: [{ field: "body", before: "Before tactile calibration", after: sharedMpNode.body }],
      domainBefore: "Robotics Control",
      domainAfter: "Robotics Control",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-r2-frontier",
      kind: "frontier_transition",
      entityType: "frontier",
      entityId: region2ReopenedFrontierId,
      nodeId: region2ReopenedFrontierId,
      transition: "reopened",
      statusBefore: "parked",
      statusAfter: "open",
      frontierBefore: null,
      frontierAfter: byId.get(region2ReopenedFrontierId)!.frontier,
      domain: "Robotics Control",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-edge-only",
      kind: "edge_added",
      entityType: "edge",
      entityId: edgeOnlyId,
      after: edgeOnly,
      betweenExisting: true,
      sourceId: edgeOnly.sourceId,
      targetId: edgeOnly.targetId,
      sourceDomain: "Distributed Systems",
      targetDomain: "Distributed Systems",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-xd-edge",
      kind: "edge_added",
      entityType: "edge",
      entityId: crossDomainEdgeId,
      after: crossDomainEdge,
      betweenExisting: true,
      sourceId: crossDomainEdge.sourceId,
      targetId: crossDomainEdge.targetId,
      sourceDomain: "Climate & Grid",
      targetDomain: "Market Economics",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-disconnected",
      kind: "node_changed",
      entityType: "node",
      entityId: disconnectedChangedId,
      before: { ...byId.get(disconnectedChangedId)!, body: "Prev" },
      after: byId.get(disconnectedChangedId)!,
      changes: [{ field: "body", before: "Prev", after: byId.get(disconnectedChangedId)!.body }],
      domainBefore: "Biotech Discovery",
      domainAfter: "Biotech Discovery",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
    {
      id: "chg-unassigned",
      kind: "node_changed",
      entityType: "node",
      entityId: unassignedChangedId,
      before: { ...byId.get(unassignedChangedId)!, body: "Prev unassigned" },
      after: byId.get(unassignedChangedId)!,
      changes: [{ field: "body", before: "Prev unassigned", after: byId.get(unassignedChangedId)!.body }],
      domainBefore: "",
      domainAfter: "",
      revisionSeqs: [2],
      opId: null,
      attribution: attr,
    },
  ];

  const summary: DiffSummary = {
    nodesAdded: 2,
    nodesChanged: 4,
    nodesRemoved: 1,
    nodesMerged: 0,
    edgesAdded: 2,
    linksBetweenExisting: 2,
    edgesChanged: 0,
    edgesRemoved: 1,
    frontierOpened: 0,
    frontierReopened: 1,
    frontierResolved: 0,
    frontierChanged: 0,
    sourcesAttached: 0,
  };

  const diff: GraphDiff = {
    from: { kind: "revision", seq: 1, revisionId: "rev-1", createdAt: new Date(baseTs).toISOString(), historyComplete: true },
    to: { kind: "revision", seq: 2, revisionId: "rev-2", createdAt: new Date(baseTs + 900_000).toISOString(), historyComplete: true },
    historyComplete: true,
    label: "Rev 1 → Rev 2",
    summary,
    entries,
  };

  return {
    graph: { nodes, edges },
    diff,
    targets: {
      region1DeepAddedId,
      region1UpdatedId,
      region1RemovedGhostId,
      region1RemovedParentId,
      region2DeepAddedId,
      region2SharedMultiParentId,
      region2ParentAId,
      region2ParentBId,
      region2ReopenedFrontierId,
      edgeOnlyId,
      crossDomainEdgeId,
      disconnectedChangedId,
      unassignedChangedId,
    },
  };
}
