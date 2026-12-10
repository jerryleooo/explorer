import { attributionConflict, attributionViolation, confirmationMatches, perspectiveOf } from "./attribution";
import { coalesceChanges, contributingOpIds, deepEqual, edgeKnowledgeEqual, nodeKnowledgeEqual, frontierKnowledge, nodeKnowledge } from "./diff";
import {
  CLAIM_ORIGINS,
  EDGE_TYPES,
  LEVELS,
  NODE_STATUSES,
  NODE_TYPES,
  type ActorType,
  type AttributionConflictPair,
  type MergeConflictConfirmation,
  type ClaimAttribution,
  type ClaimOrigin,
  type ConflictInfo,
  type EntityType,
  type EventType,
  type ExplorationEdge,
  type ExplorationNode,
  type FrontierState,
  type Graph,
  type GraphRevisionChange,
  type NodeSourceAnchor,
  type PatchOp,
  type PatchOperation,
  type Provenance,
} from "./types";

export interface PatchValidationError {
  opId: string;
  code: string;
  message: string;
  field?: string;
}

export interface ValidatePatchOptions {
  /** Known accepted source IDs (if provided, attach_source validates sourceId membership). */
  validSourceIds?: ReadonlySet<string>;
  /** Claim origin of the producing input (AI/external); prevents silent overwrite of conflicting claims (§4.3). */
  producingClaimOrigin?: ClaimOrigin;
  producingSpeaker?: string | null;
  /** True when a human explicitly edits/approves an op. */
  isHumanEdit?: boolean;
  /** Skip expect precondition checks (e.g., during refresh before re-capturing). */
  skipExpect?: boolean;
}

export interface ValidatePatchResult {
  valid: boolean;
  errors: PatchValidationError[];
}

export function edgeKey(e: { sourceId: string; targetId: string; type: string }): string {
  return `${e.sourceId}|${e.targetId}|${e.type}`;
}

function hasAnchorOrSource(node: ExplorationNode): boolean {
  return Boolean(node.provenance.sourceId || node.provenance.anchor);
}

function hasDistinctSourceOrAnchor(a: ExplorationNode, b: ExplorationNode): boolean {
  if (a.provenance.sourceId !== b.provenance.sourceId) return true;
  const aa = a.provenance.anchor;
  const bb = b.provenance.anchor;
  if (!aa && !bb) return false;
  if (!aa || !bb) return true;
  return aa.lineStart !== bb.lineStart || aa.lineEnd !== bb.lineEnd || aa.quote !== bb.quote;
}

function combineSpeakers(a: string | null, b: string | null): string | null {
  const parts = [a, b]
    .flatMap((s) => (s ? s.split(";").map((p) => p.trim()) : []))
    .filter(Boolean);
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique.join("; ") : null;
}

/** A merged node's perspective is derived from its parts, so it is never re-derived from a source later. */
/**
 * An attribution set through a reviewed patch. A basis inside the patch is never trusted, and a changed perspective
 * is no longer something an importer derived, so it becomes `legacy` and a source reclassification leaves it alone.
 */
function patchedAttribution(before: ClaimAttribution, set: ClaimAttribution): ClaimAttribution {
  const { basis: _ignored, ...rest } = set;
  const same = rest.origin === before.origin && (rest.speaker ?? null) === before.speaker;
  return same && before.basis ? { ...rest, basis: before.basis } : rest;
}

export function mergeClaimAttribution(into: ExplorationNode, from: ExplorationNode): ClaimAttribution {
  const { basis: _basis, ...merged } = mergeAttributionValue(into, from);
  return { ...merged, basis: "merge" };
}

function mergeAttributionValue(into: ExplorationNode, from: ExplorationNode): ClaimAttribution {
  const intoAttr = into.claimAttribution;
  const fromAttr = from.claimAttribution;

  if (intoAttr.origin === "unknown" && fromAttr.origin === "unknown") return intoAttr;

  if (intoAttr.origin === "unknown" && fromAttr.origin !== "unknown") {
    if (!hasAnchorOrSource(into)) {
      return { origin: fromAttr.origin, speaker: fromAttr.speaker, evidence: fromAttr.evidence };
    }
    return {
      origin: "mixed",
      speaker: fromAttr.speaker,
      evidence: "Merged attributed claim into unattributed anchor; original anchors preserved in event history",
    };
  }

  if (fromAttr.origin === "unknown") {
    if (intoAttr.origin === "personal" && hasAnchorOrSource(from) && hasDistinctSourceOrAnchor(into, from)) {
      return {
        origin: "mixed",
        speaker: intoAttr.speaker,
        evidence: "Merged with unattributed anchor; original anchors preserved in event history",
      };
    }
    return intoAttr;
  }

  if (intoAttr.origin !== fromAttr.origin) {
    return {
      origin: "mixed",
      speaker: combineSpeakers(intoAttr.speaker, fromAttr.speaker),
      evidence: "Merged distinct attributions; original anchors preserved in event history",
    };
  }

  const mergedSpeaker = combineSpeakers(intoAttr.speaker, fromAttr.speaker);
  if (intoAttr.speaker !== fromAttr.speaker && fromAttr.speaker) {
    if (!intoAttr.speaker && hasAnchorOrSource(into) && hasDistinctSourceOrAnchor(into, from)) {
      return {
        origin: "mixed",
        speaker: mergedSpeaker,
        evidence: "Merged attributed speaker into unattributed anchor; original anchors preserved in event history",
      };
    }
    return {
      origin: intoAttr.origin,
      speaker: mergedSpeaker,
      evidence: "Merged multiple speakers; original anchors preserved in event history",
    };
  }

  return intoAttr;
}

function matchesPartialExpect(actual: Record<string, unknown>, expect: Record<string, unknown>): string | null {
  for (const [k, v] of Object.entries(expect)) {
    if (v === undefined) continue;
    if (!deepEqual(actual[k], v)) return k;
  }
  return null;
}

function invalidNodeFields(set: Record<string, unknown>): Array<[string, string]> {
  const isText = (v: unknown) => typeof v === "string";
  const isNullableText = (v: unknown) => v === null || typeof v === "string";
  const rules: Record<string, [(v: unknown) => boolean, string]> = {
    type: [(v) => NODE_TYPES.includes(v as never), "invalid node type"],
    title: [(v) => typeof v === "string" && v.trim() !== "", "title cannot be empty"],
    body: [isText, "body must be a string"],
    domain: [isText, "domain must be a string"],
    status: [(v) => NODE_STATUSES.includes(v as never), "invalid status"],
    stopNote: [isNullableText, "stopNote must be a string or null"],
    confidence: [(v) => v === null || (typeof v === "number" && v >= 0 && v <= 1), "confidence must be between 0 and 1"],
    claimAttribution: [
      (v) => {
        const a = v as ClaimAttribution | null;
        return !!a && CLAIM_ORIGINS.includes(a.origin) && isNullableText(a.speaker) && isNullableText(a.evidence);
      },
      "invalid claim attribution",
    ],
    sourceRefs: [(v) => Array.isArray(v) && v.every(isText), "sourceRefs must be an array of strings"],
  };
  return Object.entries(set).flatMap(([field, value]): Array<[string, string]> => {
    const rule = rules[field];
    if (!rule) return [[field, `unknown node field ${field}`]];
    return value === undefined || rule[0](value) ? [] : [[field, rule[1]]];
  });
}

/**
 * Pure validation of a list of patch operations against the accepted graph and draft rows.
 * Collects all per-op errors without throwing on the first problem.
 */
export function validatePatch(
  ops: readonly PatchOperation[],
  acceptedGraph: Graph,
  draftNodes: ReadonlyMap<string, ExplorationNode>,
  draftEdges: ReadonlyMap<string, ExplorationEdge>,
  options: ValidatePatchOptions = {},
): ValidatePatchResult {
  const errors: PatchValidationError[] = [];
  const acceptedNodes = new Map(acceptedGraph.nodes.map((n) => [n.id, n]));
  const acceptedEdges = new Map(acceptedGraph.edges.map((e) => [e.id, e]));
  const opsById = new Map(ops.map((o) => [o.id, o]));
  const acceptedEdgesByKey = new Map(acceptedGraph.edges.map((e) => [edgeKey(e), e]));
  // §4.3: an input may not rewrite a claim that someone else holds.
  const overwritesOtherClaim = (target: ExplorationNode) =>
    !options.isHumanEdit &&
    options.producingClaimOrigin !== undefined &&
    (options.producingClaimOrigin !== target.claimAttribution.origin ||
      (options.producingSpeaker ?? null) !== (target.claimAttribution.speaker ?? null));

  // Map draft nodeId -> add_node opId
  const addNodeOpByNodeId = new Map<string, string>();
  const removeEdgeOpByEdgeId = new Map<string, PatchOperation>();
  for (const o of ops) {
    if (o.op.kind === "add_node") addNodeOpByNodeId.set(o.op.nodeId, o.id);
    if (o.op.kind === "remove_edge") removeEdgeOpByEdgeId.set(o.op.edgeId, o);
  }

  // Detect dependency cycles and invalid dep references
  const visitState = new Map<string, 0 | 1 | 2>();
  const hasCycle = (id: string): boolean => {
    const st = visitState.get(id) ?? 0;
    if (st === 1) return true;
    if (st === 2) return false;
    visitState.set(id, 1);
    const op = opsById.get(id);
    if (op) {
      for (const dep of op.dependsOn) {
        if (opsById.has(dep) && hasCycle(dep)) return true;
      }
    }
    visitState.set(id, 2);
    return false;
  };

  for (const item of ops) {
    // Only validate active ops (pending/conflict); already accepted/rejected ops are historical.
    if (item.status === "accepted" || item.status === "rejected") continue;

    for (const dep of item.dependsOn) {
      if (dep === item.id) {
        errors.push({ opId: item.id, code: "INVALID_DEPENDENCY", message: `operation ${item.id} cannot depend on itself` });
      } else if (!opsById.has(dep)) {
        errors.push({ opId: item.id, code: "DANGLING_DEPENDENCY", message: `dependency ${dep} does not exist in proposal` });
      }
    }
    if (hasCycle(item.id)) {
      errors.push({ opId: item.id, code: "DEPENDENCY_CYCLE", message: `operation ${item.id} participates in a dependency cycle` });
    }

    const op = item.op;
    switch (op.kind) {
      case "add_node": {
        const draft = draftNodes.get(op.nodeId);
        if (!draft) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `draft node ${op.nodeId} not found` });
          break;
        }
        if (!NODE_TYPES.includes(draft.type)) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "type", message: `invalid node type ${draft.type}` });
        }
        if (!draft.title.trim()) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "title", message: "title is required" });
        }
        if (!NODE_STATUSES.includes(draft.status)) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "status", message: `invalid status ${draft.status}` });
        }
        if (draft.confidence != null && (draft.confidence < 0 || draft.confidence > 1 || !Number.isFinite(draft.confidence))) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "confidence", message: "confidence must be between 0 and 1" });
        }
        const draftViolation = attributionViolation(draft.provenance.generationType, draft.claimAttribution);
        if (draftViolation) errors.push({ opId: item.id, code: "ATTRIBUTION_NOT_ALLOWED", field: "claimAttribution", message: draftViolation });
        break;
      }

      case "add_edge": {
        const draft = draftEdges.get(op.edgeId);
        if (!draft) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `draft edge ${op.edgeId} not found` });
          break;
        }
        if (!EDGE_TYPES.includes(draft.type)) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "type", message: `invalid edge type ${draft.type}` });
        }
        if (draft.sourceId === draft.targetId) {
          errors.push({ opId: item.id, code: "INVALID_EDGE", message: "an edge cannot connect a node to itself" });
        }
        const twin = acceptedEdgesByKey.get(edgeKey(draft));
        if (twin && twin.id !== draft.id && !removeEdgeOpByEdgeId.has(twin.id)) {
          errors.push({ opId: item.id, code: "PRECONDITION_FAILED", message: `an identical edge ${twin.id} already exists` });
        }
        for (const endpointId of [draft.sourceId, draft.targetId]) {
          if (acceptedNodes.has(endpointId)) continue;
          const creatorOpId = addNodeOpByNodeId.get(endpointId);
          if (!creatorOpId || !draftNodes.has(endpointId)) {
            errors.push({
              opId: item.id,
              code: "DANGLING_REFERENCE",
              message: `edge endpoint ${endpointId} is neither an accepted node nor a draft node in this proposal`,
            });
          } else if (!item.dependsOn.includes(creatorOpId)) {
            errors.push({
              opId: item.id,
              code: "MISSING_DEPENDENCY",
              message: `add_edge ${item.id} references draft node ${endpointId} and must depend on ${creatorOpId}`,
            });
          }
        }
        break;
      }

      case "update_node": {
        const target = acceptedNodes.get(op.nodeId);
        if (!target) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `accepted node ${op.nodeId} not found` });
          break;
        }
        const invalid = invalidNodeFields(op.set as Record<string, unknown>);
        for (const [field, message] of invalid) errors.push({ opId: item.id, code: "INVALID_FIELD", field, message });
        const setViolation = attributionViolation(target.provenance.generationType, op.set.claimAttribution);
        if (setViolation) errors.push({ opId: item.id, code: "ATTRIBUTION_NOT_ALLOWED", field: "claimAttribution", message: setViolation });
        // §4.3 Conflicting claims guard
        if (overwritesOtherClaim(target)) {
          const mutatesProtected =
            op.set.title !== undefined ||
            op.set.body !== undefined ||
            op.set.claimAttribution !== undefined ||
            op.set.status !== undefined;
          if (mutatesProtected) {
            errors.push({
              opId: item.id,
              code: "CONFLICTING_CLAIM_ORIGIN",
              message: `cannot overwrite ${target.claimAttribution.origin} node ${op.nodeId} from ${options.producingClaimOrigin} input; add a separate attributed claim instead`,
            });
          }
        }
        if (!options.skipExpect) {
          const mismatch = matchesPartialExpect(nodeKnowledge(target) as unknown as Record<string, unknown>, op.expect as Record<string, unknown>);
          if (mismatch) {
            errors.push({
              opId: item.id,
              code: "PRECONDITION_FAILED",
              field: mismatch,
              message: `precondition failed on node ${op.nodeId}.${mismatch}`,
            });
          }
        }
        break;
      }

      case "remove_node": {
        const target = acceptedNodes.get(op.nodeId);
        if (!target) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `accepted node ${op.nodeId} not found` });
          break;
        }
        // Check no orphans: every incident accepted edge must have a remove_edge op
        const incident = acceptedGraph.edges.filter((e) => e.sourceId === op.nodeId || e.targetId === op.nodeId);
        for (const edge of incident) {
          const remOp = removeEdgeOpByEdgeId.get(edge.id);
          if (!remOp || (remOp.status !== "accepted" && !item.dependsOn.includes(remOp.id))) {
            errors.push({
              opId: item.id,
              code: "ORPHAN_EDGE",
              message: `remove_node ${op.nodeId} requires remove_edge for incident edge ${edge.id}`,
            });
          }
        }
        if (!options.skipExpect) {
          const mismatch = matchesPartialExpect(nodeKnowledge(target) as unknown as Record<string, unknown>, op.expect as Record<string, unknown>);
          if (mismatch) {
            errors.push({
              opId: item.id,
              code: "PRECONDITION_FAILED",
              field: mismatch,
              message: `precondition failed on node ${op.nodeId}.${mismatch}`,
            });
          }
        }
        break;
      }

      case "update_edge": {
        const target = acceptedEdges.get(op.edgeId);
        if (!target) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `accepted edge ${op.edgeId} not found` });
          break;
        }
        if (!EDGE_TYPES.includes(op.set.type)) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "type", message: `invalid edge type ${op.set.type}` });
        }
        if (!options.skipExpect && op.expect.type !== target.type) {
          errors.push({
            opId: item.id,
            code: "PRECONDITION_FAILED",
            field: "type",
            message: `precondition failed on edge ${op.edgeId}.type (expected ${op.expect.type}, got ${target.type})`,
          });
        }
        break;
      }

      case "remove_edge": {
        const target = acceptedEdges.get(op.edgeId);
        if (!target) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `accepted edge ${op.edgeId} not found` });
          break;
        }
        if (!options.skipExpect && op.expect.type !== target.type) {
          errors.push({
            opId: item.id,
            code: "PRECONDITION_FAILED",
            field: "type",
            message: `precondition failed on edge ${op.edgeId}.type (expected ${op.expect.type}, got ${target.type})`,
          });
        }
        break;
      }

      case "merge_nodes": {
        if (op.fromId === op.intoId) {
          errors.push({ opId: item.id, code: "INVALID_MERGE", message: "cannot merge a node into itself" });
        }
        if (!acceptedNodes.has(op.intoId)) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `merge target node ${op.intoId} not found` });
        }
        if (!acceptedNodes.has(op.fromId) && !draftNodes.has(op.fromId)) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `merge source node ${op.fromId} not found` });
        }
        // The attribution invariant is not checked here: it depends on the state earlier ops leave, so applyPatch judges it.
        break;
      }

      case "attach_source": {
        if (!acceptedNodes.has(op.nodeId)) {
          const creatorOpId = addNodeOpByNodeId.get(op.nodeId);
          if (!creatorOpId || !draftNodes.has(op.nodeId)) {
            errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `target node ${op.nodeId} not found` });
          } else if (!item.dependsOn.includes(creatorOpId)) {
            errors.push({
              opId: item.id,
              code: "MISSING_DEPENDENCY",
              message: `attach_source ${item.id} must depend on ${creatorOpId}`,
            });
          }
        }
        const attachTarget = acceptedNodes.get(op.nodeId) ?? draftNodes.get(op.nodeId);
        const attachViolation = attributionViolation(attachTarget?.provenance.generationType, op.claimAttribution);
        if (attachViolation) errors.push({ opId: item.id, code: "ATTRIBUTION_NOT_ALLOWED", field: "claimAttribution", message: attachViolation });
        if (!op.sourceId || (options.validSourceIds && !options.validSourceIds.has(op.sourceId))) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `source ${op.sourceId} not found` });
        }
        break;
      }

      case "set_frontier": {
        const target = acceptedNodes.get(op.nodeId);
        if (!target) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `accepted node ${op.nodeId} not found` });
          break;
        }
        if (op.set.potential != null && !LEVELS.includes(op.set.potential)) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "potential", message: `invalid potential ${op.set.potential}` });
        }
        if (op.set.uncertainty != null && !LEVELS.includes(op.set.uncertainty)) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "uncertainty", message: `invalid uncertainty ${op.set.uncertainty}` });
        }
        if (!options.skipExpect) {
          const actualFrontier = frontierKnowledge(target.frontier);
          if (!deepEqual(actualFrontier, op.expect)) {
            errors.push({
              opId: item.id,
              code: "PRECONDITION_FAILED",
              field: "frontier",
              message: `frontier precondition failed on node ${op.nodeId}`,
            });
          }
        }
        break;
      }

      case "clear_frontier": {
        const target = acceptedNodes.get(op.nodeId);
        if (!target) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `accepted node ${op.nodeId} not found` });
          break;
        }
        if (!target.frontier) {
          errors.push({ opId: item.id, code: "PRECONDITION_FAILED", field: "frontier", message: `node ${op.nodeId} has no frontier to clear` });
          break;
        }
        if (!options.skipExpect && !deepEqual(frontierKnowledge(target.frontier), op.expect)) {
          errors.push({
            opId: item.id,
            code: "PRECONDITION_FAILED",
            field: "frontier",
            message: `frontier precondition failed on node ${op.nodeId}`,
          });
        }
        break;
      }

      case "set_status": {
        const target = acceptedNodes.get(op.nodeId);
        if (!target) {
          errors.push({ opId: item.id, code: "DANGLING_REFERENCE", message: `accepted node ${op.nodeId} not found` });
          break;
        }
        if (!NODE_STATUSES.includes(op.status)) {
          errors.push({ opId: item.id, code: "INVALID_FIELD", field: "status", message: `invalid status ${op.status}` });
        }
        if (overwritesOtherClaim(target)) {
          errors.push({
            opId: item.id,
            code: "CONFLICTING_CLAIM_ORIGIN",
            message: `cannot change status of ${target.claimAttribution.origin} node ${op.nodeId} from ${options.producingClaimOrigin} input`,
          });
        }
        if (!options.skipExpect && op.expect.status !== target.status) {
          errors.push({
            opId: item.id,
            code: "PRECONDITION_FAILED",
            field: "status",
            message: `precondition failed on node ${op.nodeId}.status (expected ${op.expect.status}, got ${target.status})`,
          });
        }
        break;
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export interface DependencyCheckResult {
  ok: boolean;
  missing: Array<{ opId: string; requiredBy: string }>;
  resolvedIds: string[];
  includedDependencies: string[];
}

export function checkSelectionDependencies(
  allOps: readonly PatchOperation[],
  selectedIds: readonly string[],
  includeDependencies: boolean,
): DependencyCheckResult {
  const byId = new Map(allOps.map((o) => [o.id, o]));
  const selected = new Set(selectedIds);
  const missing: Array<{ opId: string; requiredBy: string }> = [];
  const included: string[] = [];

  if (!includeDependencies) {
    for (const id of selected) {
      const op = byId.get(id);
      if (!op) continue;
      for (const dep of op.dependsOn) {
        const depOp = byId.get(dep);
        if (depOp && depOp.status !== "accepted" && !selected.has(dep)) {
          missing.push({ opId: dep, requiredBy: id });
        }
      }
    }
    return { ok: missing.length === 0, missing, resolvedIds: [...selected], includedDependencies: [] };
  }

  // Transitive closure when includeDependencies is true
  const queue = [...selected];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const op = byId.get(id);
    if (!op) continue;
    for (const dep of op.dependsOn) {
      const depOp = byId.get(dep);
      if (!depOp) continue;
      if (depOp.status === "rejected") {
        missing.push({ opId: dep, requiredBy: id });
        continue;
      }
      if (depOp.status !== "accepted" && !selected.has(dep)) {
        selected.add(dep);
        included.push(dep);
        queue.push(dep);
      }
    }
  }

  return { ok: missing.length === 0, missing, resolvedIds: [...selected], includedDependencies: included };
}

/** Finds all pending/conflict ops that transitively depend on any op in `rejectedIds`. */
export function findDependentOps(allOps: readonly PatchOperation[], rejectedIds: ReadonlySet<string>): string[] {
  const dependents = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const op of allOps) {
      if (op.status !== "pending" && op.status !== "conflict") continue;
      if (rejectedIds.has(op.id) || dependents.has(op.id)) continue;
      if (op.dependsOn.some((d) => rejectedIds.has(d) || dependents.has(d))) {
        dependents.add(op.id);
        changed = true;
      }
    }
  }
  return [...dependents];
}

/** Whether a committed change touches something `op` reads or writes (§4.4 step 4). */
export function changeAffectsOp(op: PatchOp, change: GraphRevisionChange, draftEdges: ReadonlyMap<string, ExplorationEdge>): boolean {
  const { entityType: type, entityId: id } = change;
  const snapshots = [change.before, change.after].filter(Boolean) as Array<Partial<ExplorationEdge & NodeSourceAnchor>>;
  const node = (nodeId: string) => type === "node" && id === nodeId;
  const nodeOrFrontier = (nodeId: string) => (type === "node" || type === "frontier") && id === nodeId;
  const hangsOff = (nodeId: string) =>
    (type === "edge" && snapshots.some((s) => s.sourceId === nodeId || s.targetId === nodeId)) ||
    (type === "anchor" && snapshots.some((s) => s.nodeId === nodeId));
  switch (op.kind) {
    case "add_node":
      return nodeOrFrontier(op.nodeId);
    case "add_edge": {
      const draft = draftEdges.get(op.edgeId);
      return (type === "edge" && id === op.edgeId) || (!!draft && (node(draft.sourceId) || node(draft.targetId)));
    }
    case "update_node":
    case "set_status":
      return node(op.nodeId);
    case "attach_source":
      return node(op.nodeId) || (type === "anchor" && id === op.anchorId);
    case "set_frontier":
    case "clear_frontier":
      return nodeOrFrontier(op.nodeId);
    case "update_edge":
    case "remove_edge":
      return type === "edge" && id === op.edgeId;
    case "remove_node":
      return nodeOrFrontier(op.nodeId) || hangsOff(op.nodeId);
    case "merge_nodes":
      return nodeOrFrontier(op.fromId) || nodeOrFrontier(op.intoId) || hangsOff(op.fromId);
  }
}

function primaryTarget(op: PatchOp): { entityType: GraphRevisionChange["entityType"]; entityId: string } {
  switch (op.kind) {
    case "add_edge":
    case "update_edge":
    case "remove_edge":
      return { entityType: "edge", entityId: op.edgeId };
    case "set_frontier":
    case "clear_frontier":
      return { entityType: "frontier", entityId: op.nodeId };
    case "merge_nodes":
      return { entityType: "node", entityId: op.fromId };
    default:
      return { entityType: "node", entityId: op.nodeId };
  }
}

export interface DetectConflictsInput {
  selected: readonly PatchOperation[];
  allOps: readonly PatchOperation[];
  graph: Graph;
  draftNodes: ReadonlyMap<string, ExplorationNode>;
  draftEdges: ReadonlyMap<string, ExplorationEdge>;
  /** Changes committed after the review base, in (seq, ord) order. */
  changes: readonly GraphRevisionChange[];
  reviewBaseSeq: number;
  headSeq: number;
  validSourceIds?: ReadonlySet<string>;
}

/** The one conflict rule shared by decide, refresh and the pending preview. */
export function detectConflicts(input: DetectConflictsInput): { conflicts: ConflictInfo[]; invalid: PatchValidationError[] } {
  const byId = new Map(input.allOps.map((o) => [o.id, o]));
  const conflicts: ConflictInfo[] = [];
  const invalid: PatchValidationError[] = [];
  const { errors } = validatePatch(input.allOps, input.graph, input.draftNodes, input.draftEdges, {
    validSourceIds: input.validSourceIds,
    isHumanEdit: true,
  });

  for (const item of input.selected) {
    // Rows written by an op this one builds on are not foreign changes.
    const dependencies = new Set<string>();
    const queue = [...item.dependsOn];
    for (let dep = queue.pop(); dep !== undefined; dep = queue.pop()) {
      if (dependencies.has(dep)) continue;
      dependencies.add(dep);
      queue.push(...(byId.get(dep)?.dependsOn ?? []));
    }
    const since = Math.max(input.reviewBaseSeq, item.decision?.reviewedSeq ?? 0);
    const hits = new Map<string, ConflictInfo>();
    for (const change of input.changes) {
      const seq = change.revisionSeq ?? input.headSeq;
      const writers = contributingOpIds(change);
      if (seq <= since || (writers.length > 0 && writers.every((id) => dependencies.has(id)))) continue;
      if (!changeAffectsOp(item.op, change, input.draftEdges)) continue;
      const key = `${change.entityType}:${change.entityId}`;
      const earlier = hits.get(key);
      if (earlier) {
        earlier.after = change.after;
        continue;
      }
      hits.set(key, {
        opId: item.id,
        entityType: change.entityType,
        entityId: change.entityId,
        changedInSeq: seq,
        reason: `${change.entityType} ${change.entityId} changed in revision ${seq}`,
        before: change.before,
        after: change.after,
      });
    }
    for (const error of errors.filter((e) => e.opId === item.id)) {
      if (!["PRECONDITION_FAILED", "DANGLING_REFERENCE", "ORPHAN_EDGE"].includes(error.code)) {
        invalid.push(error);
      } else if (hits.size === 0) {
        hits.set(error.code, {
          opId: item.id,
          ...primaryTarget(item.op),
          changedInSeq: input.headSeq,
          reason: error.message,
          before: null,
          after: null,
        });
      }
    }
    conflicts.push(...hits.values());
  }
  return { conflicts, invalid };
}

export interface ApplyPatchContext {
  ts: string;
  revisionId: string;
  revisionSeq: number;
  newId: () => string;
  anchors?: readonly NodeSourceAnchor[];
  /** The user's confirmations for this request, by the op they authorize. A stored `decision.attributionConfirmation` also counts. */
  confirmations?: ReadonlyMap<string, MergeConflictConfirmation>;
  /**
   * Projections (preview, comparison, creation) show what an op would do once the user confirms it. Only the committing
   * decision leaves this off, so it alone refuses an unconfirmed cross-perspective merge.
   */
  assumeConfirmed?: boolean;
}

export interface PatchMutationRecord {
  /**
   * Cross-perspective merges and attaches without a matching confirmation, judged on the state the earlier ops left.
   * They are skipped; a committing caller must refuse the whole decision with 409 ATTRIBUTION_CONFLICT.
   */
  attributionConflicts: AttributionConflictPair[];
  /**
   * Operations that cannot apply on the state the earlier operations of this same patch produced. They are skipped
   * (nothing of theirs is in the result); a committing caller must refuse the whole decision.
   */
  violations: PatchValidationError[];
  nextGraph: Graph;
  changes: GraphRevisionChange[];
  anchorsAdded: NodeSourceAnchor[];
  anchorsUpdated: NodeSourceAnchor[];
  anchorsDeleted: NodeSourceAnchor[];
  promotedNodeIds: string[];
  promotedEdgeIds: string[];
  updatedNodes: Map<string, ExplorationNode>;
  deletedNodeIds: Set<string>;
  updatedEdges: Map<string, ExplorationEdge>;
  deletedEdgeIds: Set<string>;
  upsertedFrontiers: Map<string, FrontierState>;
  deletedFrontierNodeIds: Set<string>;
  nodeRevisions: Array<{ node: ExplorationNode; actorType: ActorType }>;
  events: Array<{
    actorType: ActorType;
    eventType: EventType;
    entityType: EntityType;
    entityId: string;
    before: unknown;
    after: unknown;
  }>;
}

/** Anchor row that preserves a merged node's primary evidence. A node is merged away at most once. */
export function mergedAnchorId(fromId: string): string {
  return `merged-${fromId}`;
}

/** Topologically sorts selected ops respecting dependsOn and falling back to ord. */
export function orderSelectedOps(selectedOps: readonly PatchOperation[]): PatchOperation[] {
  const byId = new Map(selectedOps.map((o) => [o.id, o]));
  const result: PatchOperation[] = [];
  const visited = new Set<string>();

  const visit = (op: PatchOperation) => {
    if (visited.has(op.id)) return;
    visited.add(op.id);
    for (const depId of op.dependsOn) {
      const dep = byId.get(depId);
      if (dep) visit(dep);
    }
    result.push(op);
  };

  for (const op of [...selectedOps].sort((a, b) => a.ord - b.ord)) {
    visit(op);
  }
  return result;
}

function isIdle({ changeKind, entityType, before, after }: GraphRevisionChange): boolean {
  if (changeKind !== "updated" || !before || !after) return false;
  if (entityType === "node") {
    const [a, b] = [before as ExplorationNode, after as ExplorationNode];
    return nodeKnowledgeEqual(a, b) && deepEqual(a.provenance, b.provenance);
  }
  if (entityType === "edge") return edgeKnowledgeEqual(before as ExplorationEdge, after as ExplorationEdge);
  if (entityType === "frontier") return deepEqual(frontierKnowledge(before as FrontierState), frontierKnowledge(after as FrontierState));
  return false;
}

/**
 * Pure in-memory patch application. Used identically for draft preview AND atomic commit
 * so preview diff === committed diff when head == base.
 */
export function applyPatch(
  acceptedGraph: Graph,
  selectedOps: readonly PatchOperation[],
  draftNodes: ReadonlyMap<string, ExplorationNode>,
  draftEdges: ReadonlyMap<string, ExplorationEdge>,
  ctx: ApplyPatchContext,
): PatchMutationRecord {
  const nodes = new Map<string, ExplorationNode>(acceptedGraph.nodes.map((n) => [n.id, structuredClone(n)]));
  const edges = new Map<string, ExplorationEdge>(acceptedGraph.edges.map((e) => [e.id, structuredClone(e)]));

  const changes: GraphRevisionChange[] = [];
  const anchorsAdded: NodeSourceAnchor[] = [];
  const anchorsUpdated: NodeSourceAnchor[] = [];
  const anchorsDeleted: NodeSourceAnchor[] = [];
  const liveAnchors = [...(ctx.anchors ?? [])];
  const promotedNodeIds: string[] = [];
  const promotedEdgeIds: string[] = [];
  const updatedNodes = new Map<string, ExplorationNode>();
  const deletedNodeIds = new Set<string>();
  const updatedEdges = new Map<string, ExplorationEdge>();
  const deletedEdgeIds = new Set<string>();
  const upsertedFrontiers = new Map<string, FrontierState>();
  const deletedFrontierNodeIds = new Set<string>();
  const nodeRevisions: Array<{ node: ExplorationNode; actorType: ActorType }> = [];
  const events: PatchMutationRecord["events"] = [];
  const violations: PatchValidationError[] = [];
  const attributionConflicts: AttributionConflictPair[] = [];
  // Nodes whose perspective an earlier op of this request changed: a confirmation shown before that cannot be trusted.
  const attributionTouched = new Set<string>();
  /** True when the op may proceed: the perspectives agree, or a confirmation matches the state it would apply on. */
  const perspectivesAllow = (item: PatchOperation, fromId: string, intoId: string, from: ClaimAttribution, into: ClaimAttribution): boolean => {
    const pair = { fromId, intoId, opId: item.id, from: perspectiveOf(from), into: perspectiveOf(into) };
    if (ctx.assumeConfirmed || !attributionConflict(pair.from, pair.into)) return true;
    const confirmation = ctx.confirmations?.get(item.id) ?? item.decision?.attributionConfirmation;
    if (confirmationMatches(confirmation, pair)) return true;
    const touched = attributionTouched.has(fromId) || attributionTouched.has(intoId);
    attributionConflicts.push({ ...pair, reason: touched ? "chained" : confirmation ? "stale" : "unconfirmed" });
    return false;
  };

  let ord = 0;
  const pushChange = (
    opId: string,
    entityType: GraphRevisionChange["entityType"],
    entityId: string,
    changeKind: GraphRevisionChange["changeKind"],
    before: unknown,
    after: unknown,
    cause?: unknown,
  ) => {
    changes.push({
      id: ctx.newId(),
      revisionId: ctx.revisionId,
      revisionSeq: ctx.revisionSeq,
      ord: ord++,
      opId,
      entityType,
      entityId,
      changeKind,
      ...(cause === undefined ? {} : { cause }),
      before: before == null ? null : structuredClone(before),
      after: after == null ? null : structuredClone(after),
    });
  };

  const ordered = orderSelectedOps(selectedOps);

  for (const item of ordered) {
    const op = item.op;
    switch (op.kind) {
      case "add_node": {
        const draft = draftNodes.get(op.nodeId);
        if (!draft) break;
        // I1: Approval never changes authorship, generationType, claimAttribution, or provenance.anchor
        const promoted: ExplorationNode = {
          ...structuredClone(draft),
          proposalId: null,
          approvedByHuman: true,
          approvedAt: ctx.ts,
          frontier: draft.frontier ? { ...draft.frontier, approvedByHuman: true } : null,
        };
        nodes.set(promoted.id, promoted);
        promotedNodeIds.push(promoted.id);
        pushChange(item.id, "node", promoted.id, "created", null, promoted);
        if (promoted.frontier) {
          pushChange(item.id, "frontier", promoted.id, "created", null, promoted.frontier);
        }
        break;
      }

      case "add_edge": {
        const draft = draftEdges.get(op.edgeId);
        if (!draft) break;
        if (!nodes.has(draft.sourceId) || !nodes.has(draft.targetId)) break;
        const promoted: ExplorationEdge = {
          ...structuredClone(draft),
          proposalId: null,
          approvedByHuman: true,
          approvedAt: ctx.ts,
        };
        edges.set(promoted.id, promoted);
        promotedEdgeIds.push(promoted.id);
        pushChange(item.id, "edge", promoted.id, "created", null, promoted);
        break;
      }

      case "update_node": {
        const before = nodes.get(op.nodeId);
        if (!before) break;
        const after: ExplorationNode = {
          ...structuredClone(before),
          ...(op.set.type !== undefined ? { type: op.set.type } : {}),
          ...(op.set.title !== undefined ? { title: op.set.title.trim() } : {}),
          ...(op.set.body !== undefined ? { body: op.set.body } : {}),
          ...(op.set.status !== undefined ? { status: op.set.status } : {}),
          ...(op.set.stopNote !== undefined ? { stopNote: op.set.stopNote } : {}),
          ...(op.set.confidence !== undefined ? { confidence: op.set.confidence } : {}),
          ...(op.set.domain !== undefined ? { domain: op.set.domain.trim() } : {}),
          ...(op.set.claimAttribution !== undefined ? { claimAttribution: patchedAttribution(before.claimAttribution, op.set.claimAttribution) } : {}),
          ...(op.set.sourceRefs !== undefined ? { sourceRefs: [...new Set(op.set.sourceRefs)] } : {}),
          updatedAt: ctx.ts,
        };
        const textChanged = after.title !== before.title || after.body !== before.body;
        if (textChanged && before.authorship === "ai") after.authorship = "mixed";
        nodes.set(op.nodeId, after);
        updatedNodes.set(op.nodeId, after);
        if (op.set.claimAttribution !== undefined) attributionTouched.add(op.nodeId);
        nodeRevisions.push({ node: after, actorType: "human" });
        pushChange(item.id, "node", op.nodeId, "updated", before, after);
        events.push({ actorType: "human", eventType: "updated", entityType: "node", entityId: op.nodeId, before, after });
        break;
      }

      case "remove_node": {
        const before = nodes.get(op.nodeId);
        if (!before) break;
        if (before.frontier) {
          deletedFrontierNodeIds.add(op.nodeId);
          upsertedFrontiers.delete(op.nodeId);
          pushChange(item.id, "frontier", op.nodeId, "deleted", before.frontier, null);
        }
        for (let i = liveAnchors.length - 1; i >= 0; i--) {
          const anchor = liveAnchors[i]!;
          if (anchor.nodeId !== op.nodeId) continue;
          liveAnchors.splice(i, 1);
          anchorsDeleted.push(anchor);
          pushChange(item.id, "anchor", anchor.id, "deleted", anchor, null);
        }
        nodes.delete(op.nodeId);
        updatedNodes.delete(op.nodeId);
        deletedNodeIds.add(op.nodeId);
        pushChange(item.id, "node", op.nodeId, "deleted", before, null);
        events.push({ actorType: "human", eventType: "deleted", entityType: "node", entityId: op.nodeId, before, after: null });
        break;
      }

      case "update_edge": {
        const before = edges.get(op.edgeId);
        if (!before) break;
        const after: ExplorationEdge = { ...structuredClone(before), type: op.set.type };
        edges.set(op.edgeId, after);
        updatedEdges.set(op.edgeId, after);
        pushChange(item.id, "edge", op.edgeId, "updated", before, after);
        events.push({ actorType: "human", eventType: "updated", entityType: "edge", entityId: op.edgeId, before, after });
        break;
      }

      case "remove_edge": {
        const before = edges.get(op.edgeId);
        if (!before) break;
        edges.delete(op.edgeId);
        updatedEdges.delete(op.edgeId);
        deletedEdgeIds.add(op.edgeId);
        pushChange(item.id, "edge", op.edgeId, "deleted", before, null);
        events.push({ actorType: "human", eventType: "deleted", entityType: "edge", entityId: op.edgeId, before, after: null });
        break;
      }

      case "merge_nodes": {
        const from = nodes.get(op.fromId) ?? draftNodes.get(op.fromId);
        const into = nodes.get(op.intoId);
        if (!from || !into) break;
        const fromWasAccepted = nodes.has(op.fromId);
        // Judged on the state the earlier operations left (a correction in this patch can turn the survivor personal).
        const claimAttribution = mergeClaimAttribution(into, from);
        const mergeViolation = attributionViolation(into.provenance.generationType, claimAttribution);
        if (mergeViolation) {
          violations.push({ opId: item.id, code: "ATTRIBUTION_NOT_ALLOWED", field: "claimAttribution", message: mergeViolation });
          break;
        }
        if (!perspectivesAllow(item, op.fromId, op.intoId, from.claimAttribution, into.claimAttribution)) break;
        attributionTouched.add(op.intoId);

        // Re-point or drop edges touching fromId
        const allCurrentEdges = [...edges.values()];
        const kept = new Set(allCurrentEdges.filter((e) => e.sourceId !== op.fromId && e.targetId !== op.fromId).map(edgeKey));
        for (const e of allCurrentEdges.filter((e) => e.sourceId === op.fromId || e.targetId === op.fromId)) {
          const moved: ExplorationEdge = {
            ...structuredClone(e),
            sourceId: e.sourceId === op.fromId ? op.intoId : e.sourceId,
            targetId: e.targetId === op.fromId ? op.intoId : e.targetId,
          };
          if (moved.sourceId === moved.targetId || kept.has(edgeKey(moved))) {
            edges.delete(e.id);
            updatedEdges.delete(e.id);
            deletedEdgeIds.add(e.id);
            pushChange(item.id, "edge", e.id, "deleted", e, null, { mergedFrom: op.fromId, mergedInto: op.intoId });
            events.push({ actorType: "human", eventType: "deleted", entityType: "edge", entityId: e.id, before: e, after: null });
          } else {
            kept.add(edgeKey(moved));
            edges.set(e.id, moved);
            updatedEdges.set(e.id, moved);
            pushChange(item.id, "edge", e.id, "updated", e, moved, { mergedFrom: op.fromId, mergedInto: op.intoId });
            events.push({ actorType: "human", eventType: "updated", entityType: "edge", entityId: e.id, before: e, after: moved });
          }
        }

        const sourceRefs = [
          ...new Set([
            ...into.sourceRefs,
            ...from.sourceRefs,
            ...(into.provenance.sourceId ? [into.provenance.sourceId] : []),
            ...(from.provenance.sourceId ? [from.provenance.sourceId] : []),
          ]),
        ];
        const mergedCount = (into.provenance.mergedCount ?? 0) + 1 + (from.provenance.mergedCount ?? 0);
        const provenance: Provenance = { ...into.provenance, mergedCount };
        const nextFrontier = into.frontier ?? (from.frontier ? { ...from.frontier, approvedByHuman: true } : null);
        const merged: ExplorationNode = {
          ...structuredClone(into),
          sourceRefs,
          claimAttribution,
          provenance,
          frontier: nextFrontier,
          updatedAt: ctx.ts,
        };

        if (!into.frontier && nextFrontier) {
          upsertedFrontiers.set(op.intoId, nextFrontier);
          pushChange(item.id, "frontier", op.intoId, "created", null, nextFrontier);
        }
        if (from.frontier) {
          deletedFrontierNodeIds.add(op.fromId);
          upsertedFrontiers.delete(op.fromId);
          if (fromWasAccepted) pushChange(item.id, "frontier", op.fromId, "deleted", from.frontier, null);
        }

        nodes.set(op.intoId, merged);
        updatedNodes.set(op.intoId, merged);
        nodes.delete(op.fromId);
        updatedNodes.delete(op.fromId);
        deletedNodeIds.add(op.fromId);

        if (fromWasAccepted) {
          pushChange(item.id, "node", op.fromId, "merged", from, { mergedInto: op.intoId }, { mergedFrom: op.fromId, mergedInto: op.intoId });
          for (let i = 0; i < liveAnchors.length; i++) {
            const anchor = liveAnchors[i]!;
            if (anchor.nodeId !== op.fromId) continue;
            const moved = { ...anchor, nodeId: op.intoId };
            liveAnchors[i] = moved;
            anchorsUpdated.push(moved);
            pushChange(item.id, "anchor", anchor.id, "updated", anchor, moved, { mergedFrom: op.fromId, mergedInto: op.intoId });
          }
          if (from.provenance.anchor) {
            const materialized: NodeSourceAnchor = {
              id: mergedAnchorId(op.fromId),
              nodeId: op.intoId,
              sourceId: from.provenance.sourceId ?? "",
              anchor: from.provenance.anchor,
              claimAttribution: from.claimAttribution,
              revisionId: ctx.revisionId,
              createdAt: ctx.ts,
            };
            liveAnchors.push(materialized);
            anchorsAdded.push(materialized);
            pushChange(item.id, "anchor", materialized.id, "created", null, materialized, { mergedFrom: op.fromId, mergedInto: op.intoId });
          }
        }
        pushChange(item.id, "node", op.intoId, "updated", into, merged);
        events.push({ actorType: "human", eventType: "merged", entityType: "node", entityId: op.fromId, before: from, after: { mergedInto: op.intoId } });
        events.push({ actorType: "human", eventType: "updated", entityType: "node", entityId: op.intoId, before: into, after: merged });
        break;
      }

      case "attach_source": {
        const before = nodes.get(op.nodeId);
        if (!before) break;
        // The claim being attached, from the draft it came from when a merge candidate was rewritten into this op.
        const attachedFrom = (item.decision?.editedFrom as { nodeId?: string } | undefined)?.nodeId ?? op.anchorId;
        if (!perspectivesAllow(item, attachedFrom, op.nodeId, op.claimAttribution, before.claimAttribution)) break;
        const anchorRow: NodeSourceAnchor = {
          id: op.anchorId,
          nodeId: op.nodeId,
          sourceId: op.sourceId,
          anchor: op.anchor,
          claimAttribution: op.claimAttribution,
          revisionId: ctx.revisionId,
          createdAt: ctx.ts,
        };
        anchorsAdded.push(anchorRow);
        pushChange(item.id, "anchor", anchorRow.id, "created", null, anchorRow);

        const nextSourceRefs = [...new Set([...before.sourceRefs, op.sourceId])];
        if (nextSourceRefs.length !== before.sourceRefs.length) {
          const after: ExplorationNode = { ...structuredClone(before), sourceRefs: nextSourceRefs, updatedAt: ctx.ts };
          nodes.set(op.nodeId, after);
          updatedNodes.set(op.nodeId, after);
          pushChange(item.id, "node", op.nodeId, "updated", before, after);
          events.push({ actorType: "human", eventType: "updated", entityType: "node", entityId: op.nodeId, before, after });
        }
        break;
      }

      case "set_frontier": {
        const target = nodes.get(op.nodeId);
        if (!target) break;
        const beforeF = target.frontier;
        const afterF: FrontierState = {
          potential: op.set.potential ?? null,
          uncertainty: op.set.uncertainty ?? null,
          nextAction: op.set.nextAction ?? null,
          blockedBy: op.set.blockedBy ?? null,
          reopenCondition: op.set.reopenCondition ?? null,
          lastExploredAt: ctx.ts,
          authorship: beforeF?.authorship ?? "human",
          generationType: beforeF?.generationType ?? "human",
          approvedByHuman: true,
        };
        const updatedNode: ExplorationNode = { ...structuredClone(target), frontier: afterF };
        nodes.set(op.nodeId, updatedNode);
        upsertedFrontiers.set(op.nodeId, afterF);
        deletedFrontierNodeIds.delete(op.nodeId);
        pushChange(item.id, "frontier", op.nodeId, beforeF ? "updated" : "created", beforeF, afterF);
        events.push({
          actorType: "human",
          eventType: beforeF ? "updated" : "created",
          entityType: "frontier",
          entityId: op.nodeId,
          before: beforeF,
          after: afterF,
        });
        break;
      }

      case "clear_frontier": {
        const target = nodes.get(op.nodeId);
        if (!target || !target.frontier) break;
        const beforeF = target.frontier;
        const updatedNode: ExplorationNode = { ...structuredClone(target), frontier: null };
        nodes.set(op.nodeId, updatedNode);
        deletedFrontierNodeIds.add(op.nodeId);
        upsertedFrontiers.delete(op.nodeId);
        pushChange(item.id, "frontier", op.nodeId, "deleted", beforeF, null);
        events.push({ actorType: "human", eventType: "deleted", entityType: "frontier", entityId: op.nodeId, before: beforeF, after: null });
        break;
      }

      case "set_status": {
        const before = nodes.get(op.nodeId);
        if (!before) break;
        const after: ExplorationNode = {
          ...structuredClone(before),
          status: op.status,
          stopNote: op.stopNote,
          updatedAt: ctx.ts,
        };
        nodes.set(op.nodeId, after);
        updatedNodes.set(op.nodeId, after);
        nodeRevisions.push({ node: after, actorType: "human" });
        pushChange(item.id, "node", op.nodeId, "updated", before, after);
        events.push({ actorType: "human", eventType: "updated", entityType: "node", entityId: op.nodeId, before, after });
        break;
      }
    }
  }

  // Rows that end where they started are not knowledge changes: drop them together with their writes.
  const effective: GraphRevisionChange[] = [];
  const idle = new Set<string>();
  for (const change of coalesceChanges(changes)) {
    if (!isIdle(change)) {
      effective.push(change);
      continue;
    }
    idle.add(`${change.entityType}:${change.entityId}`);
    if (change.entityType === "node") updatedNodes.delete(change.entityId);
    if (change.entityType === "edge") updatedEdges.delete(change.entityId);
    if (change.entityType === "frontier") upsertedFrontiers.delete(change.entityId);
  }

  return {
    violations,
    attributionConflicts,
    nextGraph: {
      nodes: [...nodes.values()],
      edges: [...edges.values()],
    },
    changes: effective.map((c, i) => ({ ...c, ord: i })),
    anchorsAdded,
    anchorsUpdated,
    anchorsDeleted,
    promotedNodeIds,
    promotedEdgeIds,
    updatedNodes,
    deletedNodeIds,
    updatedEdges,
    deletedEdgeIds,
    upsertedFrontiers,
    deletedFrontierNodeIds,
    nodeRevisions: nodeRevisions.filter((r) => !idle.has(`node:${r.node.id}`)),
    events: events.filter((e) => !idle.has(`${e.entityType}:${e.entityId}`)),
  };
}
