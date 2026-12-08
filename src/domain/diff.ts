import type {
  ClaimAttribution,
  DiffEntry,
  DiffEntryAttribution,
  DiffSummary,
  DraftRef,
  ExplorationEdge,
  ExplorationNode,
  FieldDiff,
  FrontierKnowledge,
  FrontierState,
  FrontierTransitionKind,
  Graph,
  GraphDiff,
  GraphRevisionChange,
  NodeKnowledge,
  NodeSourceAnchor,
  NodeStatus,
  RevisionRef,
} from "./types";

export interface EdgeKnowledge {
  sourceId: string;
  targetId: string;
  type: ExplorationEdge["type"];
}

export function emptyDiffSummary(): DiffSummary {
  return {
    nodesAdded: 0,
    nodesChanged: 0,
    nodesRemoved: 0,
    nodesMerged: 0,
    edgesAdded: 0,
    linksBetweenExisting: 0,
    edgesChanged: 0,
    edgesRemoved: 0,
    frontierOpened: 0,
    frontierReopened: 0,
    frontierResolved: 0,
    frontierChanged: 0,
    sourcesAttached: 0,
  };
}

export function normalizeSourceRefs(refs: readonly string[]): string[] {
  return [...new Set(refs)].sort();
}

export function normalizeClaimAttr(attr: ClaimAttribution): ClaimAttribution {
  return {
    origin: attr.origin,
    speaker: attr.speaker ?? null,
    evidence: attr.evidence ?? null,
  };
}

/** Projects a node onto its knowledge fields (excluding layout x/y/pinned and approval/timestamps). */
export function nodeKnowledge(node: ExplorationNode): NodeKnowledge {
  return {
    type: node.type,
    title: node.title,
    body: node.body,
    status: node.status,
    stopNote: node.stopNote ?? null,
    confidence: node.confidence ?? null,
    domain: node.domain,
    claimAttribution: normalizeClaimAttr(node.claimAttribution),
    sourceRefs: normalizeSourceRefs(node.sourceRefs),
  };
}

/** Projects an edge onto its knowledge fields. */
export function edgeKnowledge(edge: ExplorationEdge): EdgeKnowledge {
  return {
    sourceId: edge.sourceId,
    targetId: edge.targetId,
    type: edge.type,
  };
}

/** Projects a frontier onto its knowledge fields (excluding lastExploredAt and approval). */
export function frontierKnowledge(frontier: FrontierState | null | undefined): FrontierKnowledge | null {
  if (!frontier) return null;
  return {
    potential: frontier.potential ?? null,
    uncertainty: frontier.uncertainty ?? null,
    nextAction: frontier.nextAction ?? null,
    blockedBy: frontier.blockedBy ?? null,
    reopenCondition: frontier.reopenCondition ?? null,
  };
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
    const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]));
  }
  return false;
}

export function nodeKnowledgeEqual(a: ExplorationNode, b: ExplorationNode): boolean {
  return deepEqual(nodeKnowledge(a), nodeKnowledge(b));
}

export function edgeKnowledgeEqual(a: ExplorationEdge, b: ExplorationEdge): boolean {
  return deepEqual(edgeKnowledge(a), edgeKnowledge(b));
}

export function frontierKnowledgeEqual(a: FrontierState | null | undefined, b: FrontierState | null | undefined): boolean {
  return deepEqual(frontierKnowledge(a), frontierKnowledge(b));
}

const NODE_KNOWLEDGE_FIELDS: ReadonlyArray<keyof NodeKnowledge> = [
  "type",
  "title",
  "body",
  "status",
  "stopNote",
  "confidence",
  "domain",
  "claimAttribution",
  "sourceRefs",
];

export function diffNodeKnowledge(before: ExplorationNode, after: ExplorationNode): FieldDiff[] {
  const bk = nodeKnowledge(before);
  const ak = nodeKnowledge(after);
  const diffs: FieldDiff[] = [];
  for (const field of NODE_KNOWLEDGE_FIELDS) {
    if (!deepEqual(bk[field], ak[field])) {
      diffs.push({ field, before: bk[field], after: ak[field] });
    }
  }
  return diffs;
}

export function diffEdgeKnowledge(before: ExplorationEdge, after: ExplorationEdge): FieldDiff[] {
  const bk = edgeKnowledge(before);
  const ak = edgeKnowledge(after);
  const diffs: FieldDiff[] = [];
  for (const field of ["sourceId", "targetId", "type"] as const) {
    if (bk[field] !== ak[field]) {
      diffs.push({ field, before: bk[field], after: ak[field] });
    }
  }
  return diffs;
}

export function nodeAttributionMeta(node: ExplorationNode): DiffEntryAttribution {
  return {
    authorship: node.authorship,
    generationType: node.provenance.generationType,
    provenance: node.provenance,
    claimAttribution: node.claimAttribution,
  };
}

export function edgeAttributionMeta(edge: ExplorationEdge): DiffEntryAttribution {
  return {
    authorship: edge.authorship,
    generationType: edge.provenance.generationType,
    provenance: edge.provenance,
  };
}

export function summarizeEntries(entries: readonly DiffEntry[]): DiffSummary {
  const s = emptyDiffSummary();
  for (const e of entries) {
    switch (e.kind) {
      case "node_added":
        s.nodesAdded++;
        break;
      case "node_changed":
        s.nodesChanged++;
        break;
      case "node_removed":
        s.nodesRemoved++;
        break;
      case "node_merged":
        s.nodesMerged++;
        break;
      case "edge_added":
        s.edgesAdded++;
        if (e.betweenExisting) s.linksBetweenExisting++;
        break;
      case "edge_changed":
        s.edgesChanged++;
        break;
      case "edge_removed":
        s.edgesRemoved++;
        break;
      case "frontier_transition":
        if (e.transition === "opened") s.frontierOpened++;
        else if (e.transition === "reopened") s.frontierReopened++;
        else if (e.transition === "resolved") s.frontierResolved++;
        else if (e.transition === "changed") s.frontierChanged++;
        break;
      case "source_attached":
        s.sourcesAttached++;
        break;
    }
  }
  return s;
}

/** Rebuilds the accepted graph state at the end of the given ordered change stream (starting from baseline). */
export function reconstructGraphFromChanges(changes: readonly GraphRevisionChange[]): Graph {
  const nodes = new Map<string, ExplorationNode>();
  const edges = new Map<string, ExplorationEdge>();
  const frontiers = new Map<string, FrontierState>();

  for (const c of changes) {
    if (c.entityType === "node") {
      if (c.changeKind === "deleted" || c.changeKind === "merged" || c.after == null) {
        nodes.delete(c.entityId);
        frontiers.delete(c.entityId);
      } else {
        const snap = c.after as ExplorationNode;
        nodes.set(c.entityId, snap);
        if (snap.frontier) frontiers.set(c.entityId, snap.frontier);
        else if (c.changeKind === "baseline" || c.changeKind === "created") frontiers.delete(c.entityId);
      }
    } else if (c.entityType === "edge") {
      if (c.changeKind === "deleted" || c.after == null) {
        edges.delete(c.entityId);
      } else {
        edges.set(c.entityId, c.after as ExplorationEdge);
      }
    } else if (c.entityType === "frontier") {
      if (c.changeKind === "deleted" || c.after == null) {
        frontiers.delete(c.entityId);
      } else {
        frontiers.set(c.entityId, c.after as FrontierState);
      }
    }
  }

  const nodeList = [...nodes.values()]
    .map((n) => ({ ...n, frontier: frontiers.get(n.id) ?? null }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const edgeList = [...edges.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return { nodes: nodeList, edges: edgeList };
}

export interface ComputeDiffOptions {
  from: RevisionRef;
  to: RevisionRef | DraftRef;
  label: string;
  /** Accepted graph at `from` (used for endpoint existence, domains, and frontier-only transitions). */
  stateAtFrom: Graph;
  /** Ordered change records in `(from, to]` (or generated by `applyPatch` for a draft preview). */
  changes: readonly GraphRevisionChange[];
}

function classifyFrontierTransition(
  statusBefore: NodeStatus,
  statusAfter: NodeStatus,
  frontierBefore: FrontierState | null,
  frontierAfter: FrontierState | null,
  hadClearedThenRestored: boolean,
): FrontierTransitionKind | null {
  if (statusBefore !== "open" && statusAfter === "open") return "reopened";
  if (statusBefore === "open" && statusAfter !== "open") return "resolved";
  if (frontierBefore && !frontierAfter) return "resolved";
  if (!frontierBefore && frontierAfter) return hadClearedThenRestored ? "reopened" : "opened";
  if (frontierBefore && frontierAfter) {
    if (!frontierKnowledgeEqual(frontierBefore, frontierAfter)) return "changed";
    if (hadClearedThenRestored) return "reopened";
  }
  return null;
}

/**
 * Pure semantic diff over a sequence of recorded change snapshots.
 * Coalesces multi-revision transitions (add-then-remove, edit-then-revert),
 * ignores layout-only changes, and derives all summary counts from the resulting entries.
 */
export function computeGraphDiff(opts: ComputeDiffOptions): GraphDiff {
  const { from, to, label, stateAtFrom, changes } = opts;

  const fromNodes = new Map(stateAtFrom.nodes.map((n) => [n.id, n]));
  const nodeGroups = new Map<string, GraphRevisionChange[]>();
  const edgeGroups = new Map<string, GraphRevisionChange[]>();
  const frontierGroups = new Map<string, GraphRevisionChange[]>();
  const anchorGroups = new Map<string, GraphRevisionChange[]>();

  for (const c of changes) {
    const bucket =
      c.entityType === "node"
        ? nodeGroups
        : c.entityType === "edge"
          ? edgeGroups
          : c.entityType === "frontier"
            ? frontierGroups
            : anchorGroups;
    const list = bucket.get(c.entityId);
    if (list) list.push(c);
    else bucket.set(c.entityId, [c]);
  }

  const uniqueSeqs = (list: readonly GraphRevisionChange[]): number[] => {
    const set = new Set<number>();
    for (const c of list) if (c.revisionSeq != null) set.add(c.revisionSeq);
    return [...set].sort((a, b) => a - b);
  };
  const lastOpId = (list: readonly GraphRevisionChange[]): string | null => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]!.opId) return list[i]!.opId;
    }
    return null;
  };

  // Track final node state for domain lookups on edges/anchors.
  const finalNodes = new Map<string, ExplorationNode>(fromNodes);
  for (const [nodeId, list] of nodeGroups) {
    const last = list[list.length - 1]!;
    if (last.changeKind === "deleted" || last.changeKind === "merged" || last.after == null) {
      finalNodes.delete(nodeId);
    } else {
      finalNodes.set(nodeId, last.after as ExplorationNode);
    }
  }

  // First pass: collect source_attached entries from anchor changes so we don't double-count sourceRefs-only node changes.
  const attachedSourcesByNode = new Map<string, Set<string>>();
  const anchorEntries: DiffEntry[] = [];
  for (const [anchorId, list] of anchorGroups) {
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const before = first.before as NodeSourceAnchor | null;
    const after = last.changeKind === "deleted" ? null : (last.after as NodeSourceAnchor | null);
    if (!before && after) {
      const targetNode = finalNodes.get(after.nodeId) ?? fromNodes.get(after.nodeId) ?? null;
      let set = attachedSourcesByNode.get(after.nodeId);
      if (!set) {
        set = new Set();
        attachedSourcesByNode.set(after.nodeId, set);
      }
      set.add(after.sourceId);
      anchorEntries.push({
        id: `source_attached:${after.nodeId}:${anchorId}`,
        kind: "source_attached",
        entityType: "anchor",
        entityId: anchorId,
        anchorId,
        nodeId: after.nodeId,
        sourceId: after.sourceId,
        anchor: after.anchor,
        claimAttribution: after.claimAttribution,
        domain: targetNode?.domain ?? null,
        revisionSeqs: uniqueSeqs(list),
        opId: lastOpId(list),
        attribution: targetNode ? nodeAttributionMeta(targetNode) : null,
      });
    }
  }

  // Track merged nodes and edge side effects caused by merges.
  const mergedNodeIds = new Map<string, { intoId: string; list: GraphRevisionChange[] }>();
  const mergeTargetNodeIds = new Set<string>();
  for (const [nodeId, list] of nodeGroups) {
    const first = list[0]!;
    const last = list[list.length - 1]!;
    if (first.before != null && last.changeKind === "merged") {
      const mergedAfter = last.after as { mergedInto?: string } | null;
      const intoId = mergedAfter?.mergedInto ?? "";
      if (intoId) {
        mergedNodeIds.set(nodeId, { intoId, list });
        mergeTargetNodeIds.add(intoId);
      }
    }
  }

  // Classify edge changes first so merge entries can attach repointed/dropped edge details.
  const edgeEntries: DiffEntry[] = [];
  const repointedByMergeFrom = new Map<string, Array<{ edgeId: string; before: ExplorationEdge; after: ExplorationEdge }>>();
  const droppedByMergeFrom = new Map<string, ExplorationEdge[]>();

  for (const [edgeId, list] of edgeGroups) {
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const before = first.before as ExplorationEdge | null;
    const after = last.changeKind === "deleted" ? null : (last.after as ExplorationEdge | null);

    if (!before && !after) continue; // add-then-remove net no-op

    if (!before && after) {
      const betweenExisting = fromNodes.has(after.sourceId) && fromNodes.has(after.targetId);
      edgeEntries.push({
        id: `edge_added:${edgeId}`,
        kind: "edge_added",
        entityType: "edge",
        entityId: edgeId,
        after,
        betweenExisting,
        sourceId: after.sourceId,
        targetId: after.targetId,
        sourceDomain: finalNodes.get(after.sourceId)?.domain ?? fromNodes.get(after.sourceId)?.domain ?? null,
        targetDomain: finalNodes.get(after.targetId)?.domain ?? fromNodes.get(after.targetId)?.domain ?? null,
        revisionSeqs: uniqueSeqs(list),
        opId: lastOpId(list),
        attribution: edgeAttributionMeta(after),
      });
      continue;
    }

    if (before && !after) {
      if (mergedNodeIds.has(before.sourceId)) {
        const arr = droppedByMergeFrom.get(before.sourceId) ?? [];
        arr.push(before);
        droppedByMergeFrom.set(before.sourceId, arr);
      } else if (mergedNodeIds.has(before.targetId)) {
        const arr = droppedByMergeFrom.get(before.targetId) ?? [];
        arr.push(before);
        droppedByMergeFrom.set(before.targetId, arr);
      }
      edgeEntries.push({
        id: `edge_removed:${edgeId}`,
        kind: "edge_removed",
        entityType: "edge",
        entityId: edgeId,
        before,
        sourceId: before.sourceId,
        targetId: before.targetId,
        sourceDomain: fromNodes.get(before.sourceId)?.domain ?? null,
        targetDomain: fromNodes.get(before.targetId)?.domain ?? null,
        revisionSeqs: uniqueSeqs(list),
        opId: lastOpId(list),
        attribution: edgeAttributionMeta(before),
      });
      continue;
    }

    if (before && after) {
      const diffs = diffEdgeKnowledge(before, after);
      if (diffs.length === 0) continue; // net no-op
      if (mergedNodeIds.has(before.sourceId) && after.sourceId === mergedNodeIds.get(before.sourceId)!.intoId) {
        const arr = repointedByMergeFrom.get(before.sourceId) ?? [];
        arr.push({ edgeId, before, after });
        repointedByMergeFrom.set(before.sourceId, arr);
      } else if (mergedNodeIds.has(before.targetId) && after.targetId === mergedNodeIds.get(before.targetId)!.intoId) {
        const arr = repointedByMergeFrom.get(before.targetId) ?? [];
        arr.push({ edgeId, before, after });
        repointedByMergeFrom.set(before.targetId, arr);
      }
      edgeEntries.push({
        id: `edge_changed:${edgeId}`,
        kind: "edge_changed",
        entityType: "edge",
        entityId: edgeId,
        before,
        after,
        changes: diffs,
        sourceId: after.sourceId,
        targetId: after.targetId,
        revisionSeqs: uniqueSeqs(list),
        opId: lastOpId(list),
        attribution: edgeAttributionMeta(after),
      });
    }
  }

  // Classify nodes & frontier/status transitions.
  const nodeEntries: DiffEntry[] = [];
  const frontierEntries: DiffEntry[] = [];
  const allTouchedNodeIds = new Set<string>([...nodeGroups.keys(), ...frontierGroups.keys()]);

  for (const nodeId of allTouchedNodeIds) {
    const nList = nodeGroups.get(nodeId) ?? [];
    const fList = frontierGroups.get(nodeId) ?? [];
    const combinedList = [...nList, ...fList];

    const existedBefore = fromNodes.has(nodeId) || (nList.length > 0 && nList[0]!.before != null);
    const nodeBefore = (nList[0]?.before as ExplorationNode | null) ?? fromNodes.get(nodeId) ?? null;
    const lastNodeChange = nList.length > 0 ? nList[nList.length - 1]! : null;
    const isMerged = lastNodeChange?.changeKind === "merged";
    const isDeleted = lastNodeChange?.changeKind === "deleted" || (lastNodeChange != null && lastNodeChange.after == null);
    const nodeAfter = isMerged || isDeleted ? null : ((lastNodeChange?.after as ExplorationNode | null) ?? fromNodes.get(nodeId) ?? null);

    // Absent -> absent (e.g. added then deleted/merged within the window)
    if (!existedBefore && !nodeAfter) continue;

    // Absent -> present
    if (!existedBefore && nodeAfter) {
      const finalFrontier = fList.length > 0 ? (fList[fList.length - 1]!.after as FrontierState | null) : nodeAfter.frontier;
      const hydratedAfter: ExplorationNode = { ...nodeAfter, frontier: finalFrontier };
      nodeEntries.push({
        id: `node_added:${nodeId}`,
        kind: "node_added",
        entityType: "node",
        entityId: nodeId,
        after: hydratedAfter,
        domain: hydratedAfter.domain,
        revisionSeqs: uniqueSeqs(combinedList),
        opId: lastOpId(combinedList),
        attribution: nodeAttributionMeta(hydratedAfter),
      });
      continue;
    }

    // Present -> merged
    if (nodeBefore && isMerged) {
      const mergeInfo = mergedNodeIds.get(nodeId);
      const intoId = mergeInfo?.intoId ?? ((lastNodeChange?.after as { mergedInto?: string } | null)?.mergedInto ?? "");
      const intoGroup = nodeGroups.get(intoId);
      const intoBefore = (intoGroup?.[0]?.before as ExplorationNode | null) ?? fromNodes.get(intoId) ?? null;
      const intoAfter = finalNodes.get(intoId) ?? null;
      nodeEntries.push({
        id: `node_merged:${nodeId}`,
        kind: "node_merged",
        entityType: "node",
        entityId: nodeId,
        before: nodeBefore,
        mergedIntoId: intoId,
        intoBefore,
        intoAfter,
        repointedEdges: repointedByMergeFrom.get(nodeId) ?? [],
        droppedEdges: droppedByMergeFrom.get(nodeId) ?? [],
        domain: nodeBefore.domain,
        revisionSeqs: uniqueSeqs(combinedList),
        opId: lastOpId(combinedList),
        attribution: nodeAttributionMeta(nodeBefore),
      });
      continue;
    }

    // Present -> removed
    if (nodeBefore && !nodeAfter) {
      nodeEntries.push({
        id: `node_removed:${nodeId}`,
        kind: "node_removed",
        entityType: "node",
        entityId: nodeId,
        before: nodeBefore,
        domain: nodeBefore.domain,
        revisionSeqs: uniqueSeqs(combinedList),
        opId: lastOpId(combinedList),
        attribution: nodeAttributionMeta(nodeBefore),
      });
      continue;
    }

    // Present -> present
    if (nodeBefore && nodeAfter) {
      const frontierBefore =
        fList.length > 0 ? (fList[0]!.before as FrontierState | null) : (fromNodes.get(nodeId)?.frontier ?? nodeBefore.frontier ?? null);
      const frontierAfter =
        fList.length > 0
          ? fList[fList.length - 1]!.changeKind === "deleted"
            ? null
            : (fList[fList.length - 1]!.after as FrontierState | null)
          : (nodeAfter.frontier ?? fromNodes.get(nodeId)?.frontier ?? null);

      // Detect whether a frontier was explicitly cleared and then re-created within the window.
      let sawDeleted = false;
      let hadClearedThenRestored = false;
      for (const fc of fList) {
        if (fc.changeKind === "deleted" || fc.after == null) sawDeleted = true;
        else if (sawDeleted && fc.after != null) hadClearedThenRestored = true;
      }

      const transition = classifyFrontierTransition(
        nodeBefore.status,
        nodeAfter.status,
        frontierBefore,
        frontierAfter,
        hadClearedThenRestored,
      );

      if (transition) {
        frontierEntries.push({
          id: `frontier_transition:${nodeId}`,
          kind: "frontier_transition",
          entityType: "frontier",
          entityId: nodeId,
          nodeId,
          transition,
          statusBefore: nodeBefore.status,
          statusAfter: nodeAfter.status,
          frontierBefore,
          frontierAfter,
          domain: nodeAfter.domain,
          revisionSeqs: uniqueSeqs(combinedList),
          opId: lastOpId(combinedList),
          attribution: nodeAttributionMeta(nodeAfter),
        });
      }

      if (nList.length > 0) {
        const rawDiffs = diffNodeKnowledge(nodeBefore, nodeAfter);
        // Filter out fields already accounted for by source_attached or frontier_transition to avoid double counting.
        const attachedForNode = attachedSourcesByNode.get(nodeId);
        const filteredDiffs = rawDiffs.filter((d) => {
          if (d.field === "sourceRefs" && attachedForNode && attachedForNode.size > 0) {
            const beforeSet = new Set(d.before as string[]);
            const afterSet = new Set(d.after as string[]);
            const added = [...afterSet].filter((s) => !beforeSet.has(s));
            const removed = [...beforeSet].filter((s) => !afterSet.has(s));
            if (removed.length === 0 && added.every((s) => attachedForNode.has(s))) {
              return false;
            }
          }
          if ((d.field === "status" || d.field === "stopNote") && (transition === "reopened" || transition === "resolved")) {
            return false;
          }
          return true;
        });

        if (filteredDiffs.length > 0) {
          nodeEntries.push({
            id: `node_changed:${nodeId}`,
            kind: "node_changed",
            entityType: "node",
            entityId: nodeId,
            before: nodeBefore,
            after: { ...nodeAfter, frontier: frontierAfter },
            changes: filteredDiffs,
            domainBefore: nodeBefore.domain,
            domainAfter: nodeAfter.domain,
            revisionSeqs: uniqueSeqs(nList),
            opId: lastOpId(nList),
            attribution: nodeAttributionMeta(nodeAfter),
          });
        }
      }
    }
  }

  const entries: DiffEntry[] = [...nodeEntries, ...edgeEntries, ...frontierEntries, ...anchorEntries];
  return {
    from,
    to,
    historyComplete: from.historyComplete,
    label,
    summary: summarizeEntries(entries),
    entries,
  };
}
