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
  Level,
  MergeCandidate,
  NodeSourceAnchor,
  NodeStatus,
  SourceAnchor,
  SourceOrigin,
} from "../domain/types";
import { EDGE_TYPES, NODE_TYPES } from "../domain/types";
import { resolveAnchor, sanitizeClaimAttribution, sourceLines } from "../import/extraction";
import { groupRoots, normalizeClaimText } from "../import/extractionToPatch";
import { lexicalMergeCandidates } from "../import/similarity";
import { claimKey, sameClaim } from "./equivalence";
import { isIdentified, passageVoice } from "./voice";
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

/** Where a change to an existing claim is grounded: the turn source it cites, and the voice the producer says it came from. */
interface OpGrounding {
  reason: string;
  claimAttribution: ClaimAttribution;
  sourceId?: string;
  anchor?: SourceAnchor | null;
}

/** An operation on an existing accepted node (AI producers only; §4.3). */
export type ProducerNodeOp =
  | ({
      kind: "update_node";
      nodeId: string;
      set: { title?: string; body?: string; type?: ExplorationNode["type"]; confidence?: number | null };
      generationType: GenerationType;
    } & OpGrounding)
  | { kind: "attach_source"; nodeId: string; sourceId: string; anchor: SourceAnchor | null; claimAttribution: ClaimAttribution; reason: string; generationType?: GenerationType }
  | (OpGrounding & { kind: "set_status"; nodeId: string; status: NodeStatus; stopNote: string | null })
  | (OpGrounding & { kind: "set_frontier"; nodeId: string; frontier: { nextAction: string | null; potential: Level | null; uncertainty: Level | null } })
  | (OpGrounding & { kind: "clear_frontier"; nodeId: string });

/** What any producer hands back: the structural importer, or the AI capability (slice 4). */
export interface ProducerOutput {
  domain: string;
  nodes: ProducerNode[];
  edges: ProducerEdge[];
  mergeCandidates?: ExtractedMerge[];
  /** Operations on existing nodes (update, attach, status, frontier). The structural producer never sets this. */
  nodeOps?: ProducerNodeOp[];
  /**
   * Existing node IDs the producer was allowed to reference: the turn's context manifest (C5). When set, a node
   * operation or edge endpoint naming an accepted node outside it is dropped, even if the node exists.
   */
  allowedNodeIds?: ReadonlySet<string>;
  /** Notes the producer's own adapter raised while reading its output (a malformed operation it dropped, ...). */
  notes?: ValidationNote[];
  /** Operations a producer asked for beyond additions; each is dropped with a note (§4.3). */
  otherOps?: Array<{ kind: string; nodeId?: string }>;
}

export interface TurnSourceFacts {
  id: string;
  name: string;
  /** Whose thinking the source is, as the user declared it; the only basis for a producer's claim to speak as the user. */
  origin: SourceOrigin;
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
  /**
   * Draft edge IDs still under review. Structural refinements rebuild every claim but know no links into the map, so the
   * draft's own links from accepted nodes are kept; a link the user already rejected is not among them.
   */
  keepMapLinks?: ReadonlySet<string>;
  /** Files added with a node selected: what they say hangs under that accepted node. */
  attachTo?: { nodeId: string; edgeType: EdgeType; sourceIds: ReadonlySet<string> };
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

/**
 * The voice an operation can really speak in, derived from the cited passage and not from the model's label (§4.4): who
 * said those lines (user, assistant, a named external speaker, a quote) comes from the text and the source's declared origin.
 * A generated claim is never a human voice (sanitized by generation type). `evidence` is the model's cue and carries no authority.
 */
function verifiedVoice(claimed: Partial<ClaimAttribution> | null | undefined, source: TurnSourceFacts, anchor: SourceAnchor | null, generationType: GenerationType): ClaimAttribution {
  const passage = passageVoice(source.content, source.origin, anchor);
  return sanitizeClaimAttribution({ origin: passage.origin, speaker: passage.speaker, evidence: claimed?.evidence }, generationType);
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

  notes.push(...(output.notes ?? []));
  for (const other of output.otherOps ?? []) {
    notes.push(
      OPS_NEVER_ALLOWED.has(other.kind)
        ? { code: "OP_NOT_ALLOWED", message: `A "${other.kind}" operation is never produced from a turn; it was dropped. Removing or merging stays a human decision.`, ...(other.nodeId ? { nodeId: other.nodeId } : {}) }
        : { code: "OP_NOT_SUPPORTED", message: `A "${other.kind}" operation is not supported in this mode; it was dropped.`, ...(other.nodeId ? { nodeId: other.nodeId } : {}) },
    );
  }

  // C5: an existing node may be referenced only if the producer was shown it (when the producer declares its scope).
  const allowed = (id: string): boolean => !output.allowedNodeIds || output.allowedNodeIds.has(id);
  const acceptedById = new Map(base.graph.nodes.map((n) => [n.id, n]));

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
    const anchor = raw.anchor ? resolveAnchor(raw.anchor, sourceLines(source.content)) : null;
    let claimAttribution = sanitizeClaimAttribution(raw.claimAttribution, generationType);
    if (output.allowedNodeIds && claimAttribution.origin === "personal") {
      // A new claim may say it is the user's only when the cited passage really is (§4.4).
      const passage = verifiedVoice(raw.claimAttribution, source, anchor, generationType);
      if (passage.origin !== "personal") claimAttribution = { ...claimAttribution, origin: passage.origin, speaker: passage.speaker };
    }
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

  // Operations on existing accepted nodes (AI producers). Each needs a node the producer was shown and that is still live.
  const unusable = (op: ProducerNodeOp, index: number): ExplorationNode | null => {
    const node = acceptedById.get(op.nodeId);
    if (!node || !base.liveNodeIds.has(op.nodeId) || !allowed(op.nodeId)) {
      notes.push({ code: "NODE_NOT_IN_CONTEXT", op: index, nodeId: op.nodeId, message: `A proposed ${op.kind.replace("_", " ")} was dropped: it names a claim that was not part of what the assistant was shown.` });
      return null;
    }
    return node;
  };
  const unresolved = (op: ProducerNodeOp, index: number, node: ExplorationNode, source: TurnSourceFacts, name: string): SourceAnchor | null | "invalid" => {
    if (!op.anchor) return null;
    const anchor = resolveAnchor(op.anchor, sourceLines(source.content));
    if (anchor) return anchor;
    notes.push({ code: "ANCHOR_UNRESOLVED", op: index, nodeId: node.id, message: `A proposed ${name} on "${node.title}" was dropped: the lines it cites are not in ${source.name}.` });
    return "invalid";
  };
  (output.nodeOps ?? []).forEach((op, index) => {
    const node = unusable(op, index);
    if (!node) return;
    const title = node.title;
    const what = op.kind.replace("_", " ");
    // Every change to an existing claim is grounded in a document of this turn: the voice is verified against it.
    const source = op.sourceId ? ctx.sources.get(op.sourceId) : undefined;
    if (!source) {
      notes.push({ code: "OP_UNGROUNDED", op: index, nodeId: node.id, message: `A proposed ${what} on "${title}" was dropped: it cites no document of this turn.` });
      return;
    }
    const anchor = unresolved(op, index, node, source, what);
    if (anchor === "invalid") return;
    if (!anchor) {
      notes.push({ code: "OP_UNGROUNDED", op: index, nodeId: node.id, message: `A proposed ${what} on "${title}" was dropped: it cites no lines of the document.` });
      return;
    }
    const generationType: GenerationType = op.kind === "update_node" || op.kind === "attach_source" ? op.generationType ?? "ai_extracted" : "ai_extracted";
    const producing = verifiedVoice(op.claimAttribution, source, anchor, generationType);

    if (op.kind === "attach_source") {
      if (evidencePresent(node, base.anchors, hashes, { hash: source.hash, anchor, attribution: producing })) {
        notes.push({ code: "ALREADY_ACCEPTED", op: index, nodeId: node.id, message: `"${title}" already has this evidence.` });
        return;
      }
      operations.push({ opId: ctx.newId(), kind: "attach_source", nodeId: node.id, sourceId: source.id, anchor, claimAttribution: producing });
      return;
    }
    // An unresolved voice (a quote, mixed speakers, an unnamed source) never establishes that two claims share an author.
    const sameVoice = isIdentified(producing) && sameAttribution(node.claimAttribution, producing);
    if (op.kind === "update_node") {
      const set: Partial<Pick<ExplorationNode, "title" | "body" | "type" | "confidence">> = {};
      const expect: Partial<Pick<ExplorationNode, "title" | "body" | "type" | "confidence">> = {};
      for (const key of ["title", "body", "type", "confidence"] as const) {
        const next = op.set[key];
        if (next === undefined || (key === "title" && !String(next).trim())) continue;
        if ((node[key] ?? null) === (next ?? null)) continue;
        (set as Record<string, unknown>)[key] = typeof next === "string" ? next.trim() : next;
        (expect as Record<string, unknown>)[key] = node[key];
      }
      if (Object.keys(set).length === 0) {
        notes.push({ code: "ALREADY_CURRENT", op: index, nodeId: node.id, message: `"${title}" already says this; no update was proposed.` });
        return;
      }
      if (!sameVoice || generationType === "ai_generated") {
        // §4.3: never overwrite another perspective, and a generated rewrite is never an edit of a human claim. The revision
        // becomes its own attributed claim, linked to the original.
        const nodeId = ctx.newId();
        const opId = ctx.newId();
        draftOpByNodeId.set(nodeId, opId);
        operations.push({
          opId,
          kind: "add_node",
          node: {
            id: nodeId,
            sourceId: source.id,
            type: set.type ?? node.type,
            title: set.title ?? node.title,
            body: set.body ?? node.body,
            domain: ctx.domain,
            confidence: set.confidence ?? node.confidence,
            generationType,
            anchor,
            claimAttribution: producing,
            frontier: null,
          },
        });
        operations.push({ opId: ctx.newId(), kind: "add_edge", edge: { id: ctx.newId(), sourceId: nodeId, targetId: node.id, type: "contradicts", generationType }, dependsOn: [opId] });
        notes.push({ code: "UPDATE_REWRITTEN", op: index, nodeId: node.id, message: `"${title}" was expressed by someone else, so the change is proposed as a separate attributed claim linked to it instead of an edit.` });
        return;
      }
      // The revised text keeps its own verified evidence, and cannot be accepted without it when that evidence is new.
      const evidenceOpId = ctx.newId();
      const needsEvidence = !evidencePresent(node, base.anchors, hashes, { hash: source.hash, anchor, attribution: producing });
      if (needsEvidence) operations.push({ opId: evidenceOpId, kind: "attach_source", nodeId: node.id, sourceId: source.id, anchor, claimAttribution: producing });
      operations.push({ opId: ctx.newId(), kind: "update_node", nodeId: node.id, set, expect, ...(needsEvidence ? { dependsOn: [evidenceOpId] } : {}) });
      return;
    }
    if (!sameVoice) {
      notes.push({ code: "TRANSITION_NOT_ALLOWED", op: index, nodeId: node.id, message: `A proposed ${what} on "${title}" was dropped: it did not come from the same voice as the claim.` });
      return;
    }
    if (op.kind === "set_status") {
      if (node.status === op.status && (node.stopNote ?? null) === (op.stopNote ?? null)) {
        notes.push({ code: "ALREADY_CURRENT", op: index, nodeId: node.id, message: `"${title}" is already ${op.status}.` });
        return;
      }
      operations.push({ opId: ctx.newId(), kind: "set_status", nodeId: node.id, status: op.status, stopNote: op.stopNote, expect: { status: node.status } });
      return;
    }
    if (op.kind === "clear_frontier") {
      if (!node.frontier) {
        notes.push({ code: "ALREADY_CURRENT", op: index, nodeId: node.id, message: `"${title}" has no frontier to clear.` });
        return;
      }
      const f = node.frontier;
      operations.push({ opId: ctx.newId(), kind: "clear_frontier", nodeId: node.id, expect: { potential: f.potential, uncertainty: f.uncertainty, nextAction: f.nextAction, blockedBy: f.blockedBy, reopenCondition: f.reopenCondition } });
      return;
    }
    const f = node.frontier;
    const set = { potential: op.frontier.potential, uncertainty: op.frontier.uncertainty, nextAction: op.frontier.nextAction, blockedBy: f?.blockedBy ?? null, reopenCondition: f?.reopenCondition ?? null };
    if (f && f.potential === set.potential && f.uncertainty === set.uncertainty && f.nextAction === set.nextAction) {
      notes.push({ code: "ALREADY_CURRENT", op: index, nodeId: node.id, message: `"${title}" already has this frontier.` });
      return;
    }
    operations.push({
      opId: ctx.newId(),
      kind: "set_frontier",
      nodeId: node.id,
      set,
      expect: f ? { potential: f.potential, uncertainty: f.uncertainty, nextAction: f.nextAction, blockedBy: f.blockedBy, reopenCondition: f.reopenCondition } : null,
    });
  });

  // Edges: endpoints are temp keys of this output or existing accepted nodes; anything already present is dropped.
  const plannedEdges = new Set(base.graph.edges.map(edgeKey));
  const carriedEdgeByKey = new Map<string, ExplorationEdge>();
  for (const e of ctx.carry?.edges.values() ?? []) carriedEdgeByKey.set(edgeKey(e), e);
  output.edges.forEach((raw, index) => {
    const resolve = (ref: string): string | null => keyToNodeId.get(ref) ?? (base.liveNodeIds.has(ref) && allowed(ref) ? ref : null);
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

  const linkToMap = (sourceId: string, targetId: string, type: EdgeType, generationType: GenerationType) => {
    const key = edgeKey({ sourceId, targetId, type });
    if (sourceId === targetId || plannedEdges.has(key)) return;
    plannedEdges.add(key);
    const carried = carriedEdgeByKey.get(key);
    if (carried) retainedEdgeIds.add(carried.id);
    const dependsOn = [draftOpByNodeId.get(targetId)].filter((x): x is string => !!x);
    operations.push({ opId: ctx.newId(), kind: "add_edge", edge: { id: carried?.id ?? ctx.newId(), sourceId, targetId, type, generationType }, dependsOn });
  };
  if (ctx.keepMapLinks) {
    const proposed = new Set(keyToNodeId.values());
    for (const e of carriedEdgeByKey.values()) {
      if (ctx.keepMapLinks.has(e.id) && base.liveNodeIds.has(e.sourceId) && proposed.has(e.targetId)) linkToMap(e.sourceId, e.targetId, e.type, e.provenance.generationType);
    }
  }
  if (ctx.attachTo) {
    const { nodeId: parentId, edgeType, sourceIds } = ctx.attachTo;
    const added = new Map(output.nodes.filter((n) => sourceIds.has(n.sourceId) && keyToNodeId.has(n.key)).map((n) => [n.key, n]));
    const edges = output.edges.filter((e) => added.has(e.source) && added.has(e.target));
    // A group the producer already linked to the node (in either direction) is placed; a second link would only repeat it.
    const placed = new Set(output.edges.flatMap((e) => (e.source === parentId ? [e.target] : e.target === parentId ? [e.source] : [])));
    for (const key of placed) for (const e of edges) {
      if (e.source === key) placed.add(e.target);
      if (e.target === key) placed.add(e.source);
    }
    for (const key of groupRoots([...added.keys()], edges)) {
      if (!placed.has(key)) linkToMap(parentId, keyToNodeId.get(key)!, edgeType, added.get(key)!.generationType);
    }
  }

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
