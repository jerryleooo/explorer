import { producerClaimBasis } from "../domain/attribution";
import { edgeKey } from "../domain/patch";
import type { NewDraftEdgeSpec, NewDraftNodeSpec, NewPatchOpInput } from "../domain/repository";
import type {
  ClaimAttribution,
  EdgeType,
  ExplorationNode,
  Extraction,
  Graph,
  MergeCandidate,
  NodeSourceAnchor,
  SourceAnchor,
} from "../domain/types";
import { sanitizeClaimAttribution } from "./extraction";

/** Normalizes line endings and trims whitespace before hashing source content. */
export function normalizeSourceContent(content: string): string {
  return content.replace(/\r\n?/g, "\n").trim();
}

/** Deterministic SHA-256 hex digest of normalized source content (Web Crypto API: Workers + Node). */
export async function hashSourceContent(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalizeSourceContent(content));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** NFKC, case-fold, collapse whitespace, strip trailing sentence punctuation ("C++" and "C#" are not "C"). */
export function normalizeClaimText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!?,;:。、]+$/u, "");
}

export function normalizeClaimTitle(title: string): string {
  return normalizeClaimText(title);
}

function persistedStatus(status: string | null | undefined): string {
  return status && status.length > 0 ? status : "open";
}

function sameClaim(existing: ExplorationNode, incoming: { type: string; title: string; body?: string; confidence?: number | null; claimAttribution: { origin: string; speaker?: string | null } }): boolean {
  return (
    existing.type === incoming.type &&
    normalizeClaimText(existing.title) === normalizeClaimText(incoming.title) &&
    normalizeClaimText(existing.body ?? "") === normalizeClaimText(incoming.body ?? "") &&
    existing.claimAttribution.origin === incoming.claimAttribution.origin &&
    (existing.claimAttribution.speaker ?? null) === (incoming.claimAttribution.speaker ?? null) &&
    existing.confidence === (incoming.confidence ?? null) &&
    persistedStatus(existing.status) === "open"
  );
}

/** The keys nothing else points at. A group whose links form a cycle has none, so its first key stands in. */
export function groupRoots(keys: readonly string[], edges: ReadonlyArray<{ source: string; target: string }>): string[] {
  const hasIncoming = new Set(edges.map((e) => e.target));
  const roots = keys.filter((k) => !hasIncoming.has(k));
  const reached = new Set<string>();
  const reach = (from: string) => {
    const queue = [from];
    for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
      if (reached.has(key)) continue;
      reached.add(key);
      for (const e of edges) if (e.source === key) queue.push(e.target);
    }
  };
  roots.forEach(reach);
  for (const key of keys) {
    if (reached.has(key)) continue;
    roots.push(key);
    reach(key);
  }
  return roots;
}

export interface ExtractionToPatchOptions {
  sourceId: string;
  sourceContentHash: string;
  domain: string;
  /** Map of existing sourceId -> contentHash (for duplicate source detection). */
  sourceHashesById: ReadonlyMap<string, string>;
  /** Existing attached anchors grouped by nodeId. */
  existingAnchorsByNodeId: ReadonlyMap<string, readonly NodeSourceAnchor[]>;
  /** Advisory merge candidates keyed by extracted node key. */
  mergeCandidates: ReadonlyArray<Omit<MergeCandidate, "proposedNodeId"> & { key: string }>;
  /** Optional parent node to attach root extracted nodes under (explore-next, or a document added to a node). */
  attachTo?: { nodeId: string; edgeType: EdgeType };
  newId: () => string;
}

export interface ExtractionPatchResult {
  operations: NewPatchOpInput[];
  mergeCandidates: MergeCandidate[];
  /** Extracted key -> resolved node id (new draft id or existing accepted id). */
  keyToNodeId: Map<string, string>;
}

function isAlreadyAttached(
  existing: ExplorationNode,
  sourceId: string,
  sourceContentHash: string,
  quote: string | null,
  sourceHashesById: ReadonlyMap<string, string>,
  existingAnchors: readonly NodeSourceAnchor[],
): boolean {
  const matchesSource = (sid: string | undefined): boolean => {
    if (!sid) return false;
    if (sid === sourceId) return true;
    const h = sourceHashesById.get(sid);
    return h != null && h === sourceContentHash;
  };

  // Check primary provenance source + anchor
  if (matchesSource(existing.provenance.sourceId)) {
    const existingQuote = existing.provenance.anchor?.quote ?? null;
    if (existingQuote === quote) return true;
  }

  // Check sourceRefs when no quote is specified
  if (quote == null && existing.sourceRefs.some((sid) => matchesSource(sid))) {
    return true;
  }

  // Check additional attached anchors
  for (const a of existingAnchors) {
    if (matchesSource(a.sourceId) && (a.anchor?.quote ?? null) === quote) {
      return true;
    }
  }

  return false;
}

/**
 * Deterministic adapter (§4.1): converts an Extraction into a validated sequence of typed patch
 * operations against the current accepted graph.
 * - Normalizes duplicate claims (same type, normalized title, and claim origin) into `attach_source`
 *   or drops them if the exact source+quote is already attached.
 * - Preserves conflicting claim origins as separate `add_node` ops (I6).
 * - Re-points edges from dropped duplicate nodes to the existing node, dropping already-existing edges.
 */
export function extractionToPatch(
  extraction: Extraction,
  acceptedGraph: Graph,
  opts: ExtractionToPatchOptions,
): ExtractionPatchResult {
  const acceptedByTitle = new Map<string, ExplorationNode[]>();
  for (const n of acceptedGraph.nodes) {
    const k = `${n.type}|${normalizeClaimText(n.title)}`;
    acceptedByTitle.set(k, [...(acceptedByTitle.get(k) ?? []), n]);
  }
  const acceptedEdgeKeys = new Set(acceptedGraph.edges.map(edgeKey));

  const operations: NewPatchOpInput[] = [];
  const keyToNodeId = new Map<string, string>();
  const draftOpIdByKey = new Map<string, string>();
  const addedDraftKeys = new Set<string>();

  for (const n of extraction.nodes) {
    const claimAttribution = sanitizeClaimAttribution(n.claimAttribution, n.generationType);
    const titleKey = `${n.type}|${normalizeClaimText(n.title)}`;
    const sameTitle = acceptedByTitle.get(titleKey) ?? [];
    const existing = sameTitle.find((candidate) => sameClaim(candidate, { ...n, claimAttribution }));
    const titled = sameTitle[0];

    if (existing) {
      keyToNodeId.set(n.key, existing.id);
      const anchors = opts.existingAnchorsByNodeId.get(existing.id) ?? [];
      const quote = n.anchor?.quote ?? null;
      if (!isAlreadyAttached(existing, opts.sourceId, opts.sourceContentHash, quote, opts.sourceHashesById, anchors)) {
        operations.push({
          opId: opts.newId(),
          kind: "attach_source",
          nodeId: existing.id,
          sourceId: opts.sourceId,
          anchor: n.anchor,
          claimAttribution,
        });
      }
      continue;
    }

    const nodeId = opts.newId();
    const opId = opts.newId();
    keyToNodeId.set(n.key, nodeId);
    draftOpIdByKey.set(n.key, opId);
    addedDraftKeys.add(n.key);

    const spec: NewDraftNodeSpec = {
      id: nodeId,
      type: n.type,
      title: n.title,
      body: n.body,
      domain: opts.domain,
      confidence: n.confidence,
      generationType: n.generationType,
      anchor: n.anchor,
      claimAttribution,
      claimBasis: producerClaimBasis(n.generationType, n.claimBasis),
      frontier: n.frontier
        ? {
            potential: n.frontier.potential,
            uncertainty: n.frontier.uncertainty,
            nextAction: n.frontier.nextAction,
            blockedBy: null,
            reopenCondition: null,
          }
        : null,
    };
    operations.push({
      opId,
      kind: "add_node",
      node: spec,
      ...(titled
        ? { possibleDuplicateOf: { nodeId: titled.id, reason: "same type and normalized title, but body, speaker, origin, confidence, or status differs" } }
        : {}),
    });
  }

  const plannedEdgeKeys = new Set<string>(acceptedEdgeKeys);

  for (const e of extraction.edges) {
    const sourceId = keyToNodeId.get(e.sourceKey);
    const targetId = keyToNodeId.get(e.targetKey);
    if (!sourceId || !targetId || sourceId === targetId) continue;
    const ek = edgeKey({ sourceId, targetId, type: e.type });
    if (plannedEdgeKeys.has(ek)) continue;
    plannedEdgeKeys.add(ek);

    const dependsOn: string[] = [];
    const srcOp = draftOpIdByKey.get(e.sourceKey);
    const tgtOp = draftOpIdByKey.get(e.targetKey);
    if (srcOp) dependsOn.push(srcOp);
    if (tgtOp) dependsOn.push(tgtOp);

    const edgeSpec: NewDraftEdgeSpec = {
      id: opts.newId(),
      sourceId,
      targetId,
      type: e.type,
      generationType: e.generationType,
    };
    operations.push({ opId: opts.newId(), kind: "add_edge", edge: edgeSpec, dependsOn });
  }

  if (opts.attachTo) {
    const rootKeys = groupRoots(extraction.nodes.map((n) => n.key), extraction.edges.map((e) => ({ source: e.sourceKey, target: e.targetKey })));
    for (const key of rootKeys) {
      const targetId = keyToNodeId.get(key);
      if (!targetId || targetId === opts.attachTo.nodeId) continue;
      const ek = edgeKey({ sourceId: opts.attachTo.nodeId, targetId, type: opts.attachTo.edgeType });
      if (plannedEdgeKeys.has(ek)) continue;
      plannedEdgeKeys.add(ek);

      const extracted = extraction.nodes.find((n) => n.key === key)!;
      const dependsOn: string[] = [];
      const tgtOp = draftOpIdByKey.get(key);
      if (tgtOp) dependsOn.push(tgtOp);

      operations.push({
        opId: opts.newId(),
        kind: "add_edge",
        edge: {
          id: opts.newId(),
          sourceId: opts.attachTo.nodeId,
          targetId,
          type: opts.attachTo.edgeType,
          generationType: extracted.generationType,
        },
        dependsOn,
      });
    }
  }

  // Keep advisory merge candidates only for surviving draft nodes (I6).
  const mergeCandidates: MergeCandidate[] = opts.mergeCandidates.flatMap((c) => {
    if (!addedDraftKeys.has(c.key)) return [];
    const proposedNodeId = keyToNodeId.get(c.key);
    return proposedNodeId ? [{ proposedNodeId, existingNodeId: c.existingNodeId, likelihood: c.likelihood, reason: c.reason }] : [];
  });

  return { operations, mergeCandidates, keyToNodeId };
}

/**
 * Expresses a conflicting external/AI claim against an existing node as a separate `add_node` +
 * `add_edge` (`contradicts` or `supports`), never overwriting the existing node (§4.3, I6).
 */
export function conflictingClaimToPatchOps(
  targetNodeId: string,
  incoming: {
    type: ExplorationNode["type"];
    title: string;
    body?: string;
    domain?: string;
    confidence?: number | null;
    anchor?: SourceAnchor | null;
    claimAttribution: ClaimAttribution;
    relation?: "contradicts" | "supports";
    generationType?: ExplorationNode["provenance"]["generationType"];
  },
  newId: () => string,
): NewPatchOpInput[] {
  const nodeId = newId();
  const addNodeOpId = newId();
  const edgeId = newId();
  const addEdgeOpId = newId();
  const generationType = incoming.generationType ?? "ai_extracted";
  return [
    {
      opId: addNodeOpId,
      kind: "add_node",
      node: {
        id: nodeId,
        type: incoming.type,
        title: incoming.title,
        body: incoming.body ?? "",
        domain: incoming.domain ?? "",
        confidence: incoming.confidence ?? null,
        generationType,
        anchor: incoming.anchor ?? null,
        claimAttribution: sanitizeClaimAttribution(incoming.claimAttribution, generationType),
        claimBasis: producerClaimBasis(generationType, undefined),
      },
    },
    {
      opId: addEdgeOpId,
      kind: "add_edge",
      edge: {
        id: edgeId,
        sourceId: nodeId,
        targetId: targetNodeId,
        type: incoming.relation ?? "contradicts",
        generationType,
      },
      dependsOn: [addNodeOpId],
    },
  ];
}
