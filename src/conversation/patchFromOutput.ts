import { edgeKey } from "../domain/patch";
import type { NewPatchOpInput } from "../domain/repository";
import type {
  ClaimAttribution,
  EdgeType,
  ExplorationEdge,
  ExplorationNode,
  ExtractedMerge,
  ExtractedNode,
  GenerationType,
  MergeCandidate,
  NodeSourceAnchor,
  NodeStatus,
  SourceAnchor,
} from "../domain/types";
import { EDGE_TYPES, NODE_TYPES } from "../domain/types";
import { resolveAnchor, sanitizeClaimAttribution, sourceLines } from "../import/extraction";
import { normalizeClaimText } from "../import/extractionToPatch";
import { lexicalMergeCandidates } from "../import/similarity";
import { claimKey, sameClaim } from "./equivalence";
import type { AcceptedBase } from "./repository";
import type { ValidationNote } from "./types";

/** A claim a producer proposes. `key` is a temp key scoped to this output; it never reaches storage (I5). */
export interface ProducerNode extends ExtractedNode {
  /** The turn source occurrence the claim comes from. */
  sourceId: string;
  status?: NodeStatus;
  stopNote?: string | null;
}

/** An endpoint is a temp key of this output or the ID of an existing accepted node. */
export interface ProducerEdge {
  source: string;
  target: string;
  type: EdgeType;
  generationType: GenerationType;
}

/** What any producer hands back: structural today, the AI capability once #20/#21 land (slices 4–5). */
export interface ProducerOutput {
  domain: string;
  nodes: ProducerNode[];
  edges: ProducerEdge[];
  mergeCandidates?: ExtractedMerge[];
  /** Operations a producer asked for beyond additions; each is dropped with a note (§4.3). */
  otherOps?: Array<{ kind: string; nodeId?: string }>;
}

export interface TurnSourceFacts {
  id: string;
  name: string;
  content: string;
  hash: string;
}

/** Proposal rows of the draft being refined, offered for identity carry-over (§7.2). */
export interface CarryDrafts {
  nodes: ReadonlyMap<string, ExplorationNode>;
  edges: ReadonlyMap<string, ExplorationEdge>;
}

export interface NormalizeContext {
  base: AcceptedBase;
  sources: ReadonlyMap<string, TurnSourceFacts>;
  domain: string;
  newId: () => string;
  carry?: CarryDrafts;
}

export interface NormalizedPatch {
  operations: NewPatchOpInput[];
  mergeCandidates: MergeCandidate[];
  notes: ValidationNote[];
  /** Draft node and edge IDs kept from the refined draft, so its rows are transferred instead of rebuilt. */
  retainedNodeIds: Set<string>;
  retainedEdgeIds: Set<string>;
  /** Claims that were already accepted: what the user can be told "is already in your map". */
  alreadyAccepted: Array<{ nodeId: string; title: string }>;
}

const OPS_NEVER_ALLOWED = new Set(["remove_node", "remove_edge", "merge_nodes", "update_attribution"]);

function sameAttribution(a: Pick<ClaimAttribution, "origin" | "speaker">, b: Pick<ClaimAttribution, "origin" | "speaker">): boolean {
  return a.origin === b.origin && (a.speaker ?? null) === (b.speaker ?? null);
}

const sameAnchor = (a: SourceAnchor | null | undefined, b: SourceAnchor | null | undefined): boolean =>
  (a ?? null) === (b ?? null) || (!!a && !!b && a.lineStart === b.lineStart && a.lineEnd === b.lineEnd && a.quote === b.quote);

/**
 * Whether `target` already carries this evidence: the same content (by hash), the same line range and verified quote,
 * and the same attribution. Overlapping or identical anchors never establish that two *claims* are equivalent (§4.5);
 * this only decides whether *evidence* for an equivalent claim is already there.
 */
function evidencePresent(
  target: ExplorationNode,
  anchors: readonly NodeSourceAnchor[],
  hashes: ReadonlyMap<string, string>,
  incoming: { hash: string; anchor: SourceAnchor | null; attribution: ClaimAttribution },
): boolean {
  const sameContent = (sourceId: string | undefined | null) => !!sourceId && hashes.get(sourceId) === incoming.hash;
  if (sameContent(target.provenance.sourceId) && sameAnchor(target.provenance.anchor, incoming.anchor) && sameAttribution(target.claimAttribution, incoming.attribution)) return true;
  if (incoming.anchor === null && target.sourceRefs.some(sameContent)) return true;
  return anchors.some((a) => a.nodeId === target.id && sameContent(a.sourceId) && sameAnchor(a.anchor, incoming.anchor) && sameAttribution(a.claimAttribution, incoming.attribution));
}

/**
 * The shared normalization pipeline of §4.1 step 4 and §4.5 for every producer: temp keys become fresh IDs, anchors are
 * rebuilt from the actual source lines, attribution is sanitized, forbidden operations are dropped, and every claim is
 * compared to **accepted** state at the turn's base. Whatever is dropped or rewritten becomes a note (never silent).
 */
export function patchFromOutput(output: ProducerOutput, ctx: NormalizeContext): NormalizedPatch {
  const { base } = ctx;
  const notes: ValidationNote[] = [];
  const operations: NewPatchOpInput[] = [];
  const keyToNodeId = new Map<string, string>();
  const draftOpByNodeId = new Map<string, string>();
  const retainedNodeIds = new Set<string>();
  const retainedEdgeIds = new Set<string>();
  const alreadyAccepted: NormalizedPatch["alreadyAccepted"] = [];
  const survivors: ProducerNode[] = [];
  const hashes = new Map<string, string>(base.sourceHashes);
  for (const s of ctx.sources.values()) hashes.set(s.id, s.hash);

  for (const other of output.otherOps ?? []) {
    notes.push(
      OPS_NEVER_ALLOWED.has(other.kind)
        ? { code: "OP_NOT_ALLOWED", message: `A "${other.kind}" operation is never produced from a turn; it was dropped. Removing or merging stays a human decision.`, ...(other.nodeId ? { nodeId: other.nodeId } : {}) }
        : { code: "OP_NOT_SUPPORTED", message: `A "${other.kind}" operation is not supported in this mode; it was dropped.`, ...(other.nodeId ? { nodeId: other.nodeId } : {}) },
    );
  }

  const acceptedByTitle = new Map<string, ExplorationNode[]>();
  for (const n of base.graph.nodes) {
    const k = `${n.type}|${normalizeClaimText(n.title)}`;
    acceptedByTitle.set(k, [...(acceptedByTitle.get(k) ?? []), n]);
  }
  const carriedUnused = new Map(ctx.carry?.nodes ?? []);
  const seenInTurn = new Map<string, string>();

  output.nodes.forEach((raw, index) => {
    const source = ctx.sources.get(raw.sourceId);
    const title = raw.title?.trim();
    if (!source || !title || !NODE_TYPES.includes(raw.type)) {
      notes.push({ code: "NODE_DROPPED", op: index, message: `A proposed claim was dropped: ${!source ? "it cites a source that is not part of this turn" : "it has no title or an unknown type"}.` });
      return;
    }
    const generationType = raw.generationType;
    const claimAttribution = sanitizeClaimAttribution(raw.claimAttribution, generationType);
    const anchor = raw.anchor ? resolveAnchor(raw.anchor, sourceLines(source.content)) : null;
    if (raw.anchor && !anchor) notes.push({ code: "ANCHOR_UNRESOLVED", op: index, message: `The quote for "${title}" could not be found in ${source.name}; the claim was kept without a line reference.` });
    const incoming = {
      type: raw.type,
      title,
      body: raw.body ?? "",
      claimAttribution,
      confidence: raw.confidence ?? null,
      status: raw.status ?? "open",
      stopNote: raw.stopNote ?? null,
      domain: ctx.domain,
      frontier: raw.frontier ? { potential: raw.frontier.potential, uncertainty: raw.frontier.uncertainty, nextAction: raw.frontier.nextAction } : null,
    };

    // 1) Equivalent to an accepted claim: only its evidence can still be new.
    const sameTitle = acceptedByTitle.get(`${raw.type}|${normalizeClaimText(title)}`) ?? [];
    const existing = sameTitle.find((candidate) => sameClaim(incoming, candidate));
    if (existing) {
      keyToNodeId.set(raw.key, existing.id);
      alreadyAccepted.push({ nodeId: existing.id, title: existing.title });
      if (evidencePresent(existing, base.anchors, hashes, { hash: source.hash, anchor, attribution: claimAttribution })) {
        notes.push({ code: "ALREADY_ACCEPTED", op: index, nodeId: existing.id, message: `"${title}" is already in your map with this evidence.` });
      } else {
        operations.push({ opId: ctx.newId(), kind: "attach_source", nodeId: existing.id, sourceId: source.id, anchor, claimAttribution });
        notes.push({ code: "EVIDENCE_ATTACHED", op: index, nodeId: existing.id, message: `"${title}" is already in your map; this input is attached as additional evidence.` });
      }
      return;
    }

    // 2) Equivalent to an earlier claim of this same turn: one node, one set of evidence.
    const key = claimKey(incoming);
    const earlier = seenInTurn.get(key);
    if (earlier) {
      keyToNodeId.set(raw.key, earlier);
      notes.push({ code: "DUPLICATE_IN_TURN", op: index, nodeId: earlier, message: `"${title}" appears more than once in this turn; it is proposed once.` });
      return;
    }

    // 3) A new draft claim. A refinement keeps the identity of the identical draft claim it replaces (§7.2).
    let nodeId: string | undefined;
    for (const [id, draft] of carriedUnused) {
      if (draft.type === incoming.type && claimKey(draft) === key) {
        nodeId = id;
        carriedUnused.delete(id);
        retainedNodeIds.add(id);
        break;
      }
    }
    nodeId ??= ctx.newId();
    keyToNodeId.set(raw.key, nodeId);
    seenInTurn.set(key, nodeId);
    const opId = ctx.newId();
    draftOpByNodeId.set(nodeId, opId);
    survivors.push({ ...raw, title, claimAttribution, anchor });
    const titled = sameTitle[0];
    operations.push({
      opId,
      kind: "add_node",
      node: {
        id: nodeId,
        sourceId: source.id,
        type: raw.type,
        title,
        body: raw.body ?? "",
        domain: ctx.domain,
        confidence: raw.confidence ?? null,
        ...(raw.status ? { status: raw.status } : {}),
        ...(raw.stopNote ? { stopNote: raw.stopNote } : {}),
        generationType,
        anchor,
        claimAttribution,
        frontier: raw.frontier ? { potential: raw.frontier.potential, uncertainty: raw.frontier.uncertainty, nextAction: raw.frontier.nextAction, blockedBy: null, reopenCondition: null } : null,
      },
      ...(titled ? { possibleDuplicateOf: { nodeId: titled.id, reason: "same type and title as an accepted claim, but body, speaker, origin, confidence, or status differs" } } : {}),
    });
  });

  // Edges: endpoints are temp keys of this output or existing accepted nodes; anything already present is dropped.
  const plannedEdges = new Set(base.graph.edges.map(edgeKey));
  const carriedEdgeByKey = new Map<string, ExplorationEdge>();
  for (const e of ctx.carry?.edges.values() ?? []) carriedEdgeByKey.set(edgeKey(e), e);
  output.edges.forEach((raw, index) => {
    const resolve = (ref: string): string | null => keyToNodeId.get(ref) ?? (base.liveNodeIds.has(ref) ? ref : null);
    const sourceId = resolve(raw.source);
    const targetId = resolve(raw.target);
    if (!sourceId || !targetId || sourceId === targetId || !EDGE_TYPES.includes(raw.type)) {
      notes.push({ code: "EDGE_DROPPED", op: index, message: "A proposed link was dropped: one end is not a claim in this turn or in your map." });
      return;
    }
    const key = edgeKey({ sourceId, targetId, type: raw.type });
    if (plannedEdges.has(key)) {
      notes.push({ code: "EDGE_ALREADY_PRESENT", op: index, message: "A proposed link already exists." });
      return;
    }
    plannedEdges.add(key);
    const carried = carriedEdgeByKey.get(key);
    const edgeId = carried?.id ?? ctx.newId();
    if (carried) retainedEdgeIds.add(carried.id);
    const dependsOn = [draftOpByNodeId.get(sourceId), draftOpByNodeId.get(targetId)].filter((x): x is string => !!x);
    operations.push({ opId: ctx.newId(), kind: "add_edge", edge: { id: edgeId, sourceId, targetId, type: raw.type, generationType: raw.generationType }, dependsOn });
  });

  // Advisory merge candidates, only for the claims that survive as new drafts (I6).
  const byKey = new Map<string, ExtractedMerge>((output.mergeCandidates ?? []).map((m) => [m.key, m]));
  for (const lexical of lexicalMergeCandidates(survivors, base.graph.nodes)) if (!byKey.has(lexical.key)) byKey.set(lexical.key, lexical);
  const mergeCandidates: MergeCandidate[] = [];
  for (const node of survivors) {
    const m = byKey.get(node.key);
    const proposedNodeId = keyToNodeId.get(node.key);
    if (m && proposedNodeId && base.liveNodeIds.has(m.existingNodeId)) {
      mergeCandidates.push({ proposedNodeId, existingNodeId: m.existingNodeId, likelihood: m.likelihood, reason: m.reason });
    }
  }
  return { operations, mergeCandidates, notes, retainedNodeIds, retainedEdgeIds, alreadyAccepted };
}
