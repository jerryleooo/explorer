import { attributionViolation, withClaimBasis } from "./attribution";
import { frontierKnowledge, nodeKnowledge } from "./diff";
import { UnprocessableError, type NewPatchOpInput } from "./repository";
import { normalizeSpatial } from "./spatial";
import {
  authorshipOf,
  type ExplorationEdge,
  type ExplorationNode,
  type NodeSourceAnchor,
  type PatchOp,
  type PatchOperation,
  type ClaimAttribution,
  type GenerationType,
  type Provenance,
} from "./types";

/**
 * Everything materialization needs from the world: the accepted state it reads (never writes), an ID source and the
 * facts that stamp the draft rows. Admission (`persistProposal`) and the read-only validation tool (#21) build this
 * differently and share every line that turns typed inputs into operations and draft rows (#21 §5.5 step 1).
 */
export interface MaterializeContext {
  /** Accepted nodes by ID. Only the nodes the inputs reference are read, for `expect` defaults and removal rules. */
  acceptedNodes: ReadonlyMap<string, ExplorationNode>;
  acceptedEdges: readonly ExplorationEdge[];
  newId: () => string;
  ts: string;
  proposalId: string;
  sourceId: string;
  domain: string;
  /** `extractorProvenance(extractor)`, precomputed by the caller. */
  extractorProvenance: Partial<Provenance>;
  sessionId: string | null;
  /** `sanitizeClaimAttribution` from the import layer (kept out of this module so the domain stays web-safe). */
  sanitizeClaimAttribution: (raw: Partial<ClaimAttribution> | null | undefined, generationType: GenerationType) => ClaimAttribution;
}

export interface MaterializedPatch {
  /** Operations in order, auto-generated `remove_edge` operations first, `ord` assigned. */
  operations: PatchOperation[];
  draftNodes: Map<string, ExplorationNode>;
  draftEdges: Map<string, ExplorationEdge>;
  draftAnchors: NodeSourceAnchor[];
}

export function pickExpectFromNode(node: ExplorationNode, keys: string[]): Partial<ReturnType<typeof nodeKnowledge>> {
  const k = nodeKnowledge(node);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in k) out[key] = (k as unknown as Record<string, unknown>)[key];
  }
  return out;
}

/** Turns typed patch inputs into operations plus draft rows. Pure: it throws `UnprocessableError` and writes nothing. */
export function materializePatchInputs(inputs: readonly NewPatchOpInput[], ctx: MaterializeContext): MaterializedPatch {
  const { acceptedNodes, acceptedEdges, newId, ts, proposalId, sourceId, domain, extractorProvenance, sessionId, sanitizeClaimAttribution } = ctx;
  const acceptedEdgeMap = new Map(acceptedEdges.map((e) => [e.id, e]));
    const draftNodes = new Map<string, ExplorationNode>();
    const draftEdges = new Map<string, ExplorationEdge>();
    const draftAnchors: NodeSourceAnchor[] = [];
    const builtOps: PatchOperation[] = [];
    const autoRemoveEdgeOps: PatchOperation[] = [];
    const existingRemoveEdgeByEdgeId = new Map<string, string>();
    const newOp = (id: string, op: PatchOp, dependsOn: string[]): PatchOperation => ({
      id,
      proposalId,
      ord: 0,
      op,
      dependsOn,
      status: "pending",
      decision: null,
      committedRevisionId: null,
      committedRevisionSeq: null,
      createdAt: ts,
    });

    // First pass: assign opIds and track explicit remove_edge ops
    const rawWithIds: Array<{ opId: string; item: NewPatchOpInput }> = inputs.map((item) => {
      const opId = item.opId ?? newId();
      if (item.kind === "remove_edge") existingRemoveEdgeByEdgeId.set(item.edgeId, opId);
      return { opId, item };
    });

    for (const { opId, item } of rawWithIds) {
      const dependsOn = [...(item.dependsOn ?? [])];
      let patchOp: PatchOp;

      switch (item.kind) {
        case "add_node": {
          const spec = item.node;
          const nodeId = spec.id ?? newId();
          const nodeSourceId = spec.sourceId ?? sourceId;
          const generationType = spec.generationType ?? "import";
          const authorship = authorshipOf(generationType);
          const violation = attributionViolation(generationType, spec.claimAttribution);
          if (violation) {
            throw new UnprocessableError(`node "${spec.title}": ${violation}`, "ATTRIBUTION_NOT_ALLOWED", { nodeId: spec.id ?? null, opId });
          }
          // Drafts stay unplaced unless the patch gives both coordinates; the map settles them (#8 §4.2).
          const { x, y } = normalizeSpatial({ x: spec.x ?? null, y: spec.y ?? null, pinned: false });
          draftNodes.set(nodeId, {
            id: nodeId,
            proposalId,
            type: spec.type,
            title: spec.title,
            body: spec.body ?? "",
            status: spec.status ?? "open",
            stopNote: spec.stopNote ?? null,
            confidence: spec.confidence ?? null,
            domain: spec.domain ?? domain,
            sourceRefs: [nodeSourceId],
            claimAttribution: withClaimBasis(sanitizeClaimAttribution(spec.claimAttribution, generationType), generationType, spec.claimBasis),
            x,
            y,
            pinned: false,
            createdAt: ts,
            updatedAt: ts,
            frontier: spec.frontier
              ? {
                  potential: spec.frontier.potential ?? null,
                  uncertainty: spec.frontier.uncertainty ?? null,
                  nextAction: spec.frontier.nextAction ?? null,
                  blockedBy: spec.frontier.blockedBy ?? null,
                  reopenCondition: spec.frontier.reopenCondition ?? null,
                  lastExploredAt: ts,
                  authorship,
                  generationType,
                  approvedByHuman: false,
                }
              : null,
            authorship,
            provenance: {
              generationType,
              sourceId: nodeSourceId,
              ...extractorProvenance,
              ...(sessionId ? { sessionId } : {}),
              ...(spec.anchor ? { anchor: spec.anchor } : {}),
              ...(spec.interchange ? { interchange: spec.interchange } : {}),
            },
            approvedByHuman: false,
            approvedAt: null,
          });
          patchOp = {
            kind: "add_node",
            nodeId,
            ...(item.possibleDuplicateOf ? { possibleDuplicateOf: item.possibleDuplicateOf } : {}),
          };
          break;
        }

        case "add_edge": {
          const spec = item.edge;
          const edgeId = spec.id ?? newId();
          const generationType = spec.generationType ?? "import";
          draftEdges.set(edgeId, {
            id: edgeId,
            proposalId,
            sourceId: spec.sourceId,
            targetId: spec.targetId,
            type: spec.type,
            createdAt: ts,
            authorship: authorshipOf(generationType),
            provenance: {
              generationType,
              sourceId,
              ...extractorProvenance,
              ...(sessionId ? { sessionId } : {}),
              ...(spec.interchange ? { interchange: spec.interchange } : {}),
            },
            approvedByHuman: false,
            approvedAt: null,
          });
          patchOp = { kind: "add_edge", edgeId };
          break;
        }

        case "update_node": {
          const target = acceptedNodes.get(item.nodeId);
          const expect = item.expect ?? (target ? pickExpectFromNode(target, Object.keys(item.set)) : {});
          patchOp = { kind: "update_node", nodeId: item.nodeId, set: item.set, expect };
          break;
        }

        case "remove_node": {
          const target = acceptedNodes.get(item.nodeId);
          // Auto-generate remove_edge ops for any incident accepted edge not explicitly covered (§4.2)
          if (target) {
            for (const e of acceptedEdges) {
              if (e.sourceId !== item.nodeId && e.targetId !== item.nodeId) continue;
              let remEdgeOpId = existingRemoveEdgeByEdgeId.get(e.id);
              if (!remEdgeOpId) {
                remEdgeOpId = newId();
                existingRemoveEdgeByEdgeId.set(e.id, remEdgeOpId);
                autoRemoveEdgeOps.push(newOp(remEdgeOpId, { kind: "remove_edge", edgeId: e.id, expect: { type: e.type } }, []));
              }
              if (!dependsOn.includes(remEdgeOpId)) dependsOn.push(remEdgeOpId);
            }
          }
          const expect = item.expect ?? (target ? { title: target.title, type: target.type } : {});
          patchOp = { kind: "remove_node", nodeId: item.nodeId, expect };
          break;
        }

        case "update_edge": {
          const target = acceptedEdgeMap.get(item.edgeId);
          const expect = item.expect ?? { type: target?.type ?? item.set.type };
          patchOp = { kind: "update_edge", edgeId: item.edgeId, set: item.set, expect };
          break;
        }

        case "remove_edge": {
          const target = acceptedEdgeMap.get(item.edgeId);
          const expect = item.expect ?? { type: target?.type ?? "led_to" };
          patchOp = { kind: "remove_edge", edgeId: item.edgeId, expect };
          break;
        }

        case "merge_nodes": {
          patchOp = { kind: "merge_nodes", fromId: item.fromId, intoId: item.intoId };
          break;
        }

        case "attach_source": {
          const anchorRow: NodeSourceAnchor = {
            id: newId(),
            nodeId: item.nodeId,
            sourceId: item.sourceId ?? sourceId,
            anchor: item.anchor ?? null,
            claimAttribution: sanitizeClaimAttribution(item.claimAttribution, "import"),
            revisionId: null,
            createdAt: ts,
          };
          draftAnchors.push(anchorRow);
          patchOp = {
            kind: "attach_source",
            anchorId: anchorRow.id,
            nodeId: anchorRow.nodeId,
            sourceId: anchorRow.sourceId,
            anchor: anchorRow.anchor,
            claimAttribution: anchorRow.claimAttribution,
          };
          break;
        }

        case "set_frontier": {
          const target = acceptedNodes.get(item.nodeId);
          const expect = item.expect !== undefined ? item.expect : target ? frontierKnowledge(target.frontier) : null;
          patchOp = { kind: "set_frontier", nodeId: item.nodeId, set: item.set, expect };
          break;
        }

        case "clear_frontier": {
          const target = acceptedNodes.get(item.nodeId);
          const expect = item.expect ?? frontierKnowledge(target?.frontier) ?? {
            potential: null,
            uncertainty: null,
            nextAction: null,
            blockedBy: null,
            reopenCondition: null,
          };
          patchOp = { kind: "clear_frontier", nodeId: item.nodeId, expect };
          break;
        }

        case "set_status": {
          const target = acceptedNodes.get(item.nodeId);
          const expect = item.expect ?? { status: target?.status ?? "open" };
          patchOp = { kind: "set_status", nodeId: item.nodeId, status: item.status, stopNote: item.stopNote ?? null, expect };
          break;
        }
      }

      builtOps.push(newOp(opId, patchOp, dependsOn));
    }

    let allOps = [...autoRemoveEdgeOps, ...builtOps].map((o, idx) => ({ ...o, ord: idx }));
  return { operations: allOps, draftNodes, draftEdges, draftAnchors };
}
