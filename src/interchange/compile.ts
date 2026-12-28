/**
 * Compiling an artifact into #6 typed ops against the accepted graph (spec §7). A pure function: it reads the context it is
 * given and writes nothing. The caller creates the proposal; nothing here decides, accepts or touches an accepted row (F1).
 */
import { attributionViolation } from "../domain/attribution";
import { deepEqual, frontierKnowledge, nodeKnowledge } from "../domain/diff";
import type { NewDraftNodeSpec, NewPatchOpInput } from "../domain/repository";
import type { ClaimAttribution, ExplorationEdge, ExplorationNode, Graph, InterchangeRef, NodeSourceAnchor, Source } from "../domain/types";
import { sanitizeClaimAttribution } from "../import/extraction";
import { diag, type Diagnostic, type LossEntry } from "./diagnostics";
import type { EdgeRecord, FrontierRecord, NodeRecord, PatchArtifact, PatchOperationArtifact, Snapshot, SourceRecord } from "./schema";

export interface CompileContext {
  /** The lineage namespace of the workspace being imported into. */
  namespace: string;
  headSeq: number;
  /** The local revision id at a seq, or null when this workspace has no such revision. */
  revisionIdAt(seq: number): Promise<string | null>;
  graphAt(seq: number): Promise<{ graph: Graph; anchors: NodeSourceAnchor[] }>;
  headGraph: Graph;
  headAnchors: readonly NodeSourceAnchor[];
  localSources: readonly Source[];
  /** Draft entities of every open proposal (for `ALREADY_PENDING`). */
  openDrafts: ReadonlyArray<{ type: "node" | "edge"; id: string; proposalId: string; interchange: InterchangeRef | null }>;
  /** Every id already used by a node or an edge (accepted or draft). */
  usedIds: ReadonlySet<string>;
  mint(): string;
  jobId: string;
  artifactDigest: string;
  options: { layout: "keep" | "ignore"; rebaseToCurrentHead: boolean };
}

export interface NewSourceSpec {
  id: string;
  kind: string;
  origin: SourceRecord["origin"];
  name: string;
  content: string;
  author?: string | null;
  publisher?: string | null;
  originalUrl?: string | null;
  publishedAt?: string | null;
  createdAt: string;
}

export interface CompiledImport {
  operations: NewPatchOpInput[];
  newSources: NewSourceSpec[];
  /** An explicit base for `createPatchProposal` (same lineage, known revision). Absent: the head. */
  base?: number;
  rebasedFromUnknownBase: boolean;
  sourceMapping: Array<{ artifactId: string; localId: string; reused: boolean }>;
  /** For a Patch: the artifact's own op id of each op created here, to report errors in the author's terms. */
  artifactOpIds: Record<string, string>;
  diagnostics: Diagnostic[];
  lossReport: LossEntry[];
}

const key = (namespace: string, externalId: string) => `${namespace}\u0000${externalId}`;

class Compiler {
  readonly operations: NewPatchOpInput[] = [];
  readonly newSources: NewSourceSpec[] = [];
  readonly diagnostics: Diagnostic[] = [];
  readonly loss = new Map<string, LossEntry>();
  readonly sourceMapping = new Map<string, { localId: string; reused: boolean }>();
  readonly claimed = new Set<string>();
  private readonly acceptedByExternal = new Map<string, { type: "node" | "edge"; id: string }>();
  private readonly pendingByExternal = new Map<string, { type: "node" | "edge"; id: string; proposalId: string }>();
  private readonly pendingById = new Map<string, string>();

  constructor(
    readonly ctx: CompileContext,
    readonly namespace: string,
  ) {
    for (const node of ctx.headGraph.nodes) if (node.provenance.interchange) this.acceptedByExternal.set(key(node.provenance.interchange.namespace, node.provenance.interchange.externalId), { type: "node", id: node.id });
    for (const edge of ctx.headGraph.edges) if (edge.provenance.interchange) this.acceptedByExternal.set(key(edge.provenance.interchange.namespace, edge.provenance.interchange.externalId), { type: "edge", id: edge.id });
    for (const draft of ctx.openDrafts) {
      this.pendingById.set(draft.id, draft.proposalId);
      if (draft.interchange) this.pendingByExternal.set(key(draft.interchange.namespace, draft.interchange.externalId), { type: draft.type, id: draft.id, proposalId: draft.proposalId });
    }
  }

  get foreign(): boolean {
    return this.namespace !== this.ctx.namespace;
  }

  note(code: string, message: string, count = 1): void {
    const existing = this.loss.get(code);
    if (existing) existing.count = (existing.count ?? 0) + count;
    else this.loss.set(code, { code, message, count });
  }

  /** The local entity an external (namespace, id) pair resolved to in an earlier import, if any. */
  externalAccepted(type: "node" | "edge", externalId: string): string | null {
    const hit = this.acceptedByExternal.get(key(this.namespace, externalId));
    return hit && hit.type === type ? hit.id : null;
  }

  externalPending(type: "node" | "edge", externalId: string): { id: string; proposalId: string } | null {
    const hit = this.pendingByExternal.get(key(this.namespace, externalId));
    return hit && hit.type === type ? hit : null;
  }

  pendingProposalOf(id: string): string | null {
    return this.pendingById.get(id) ?? null;
  }

  /** The ID to give a created entity: the artifact's own ID in the same lineage when it is unused, otherwise a minted one. */
  newId(artifactId: string | null): string {
    if (!this.foreign && artifactId && !this.ctx.usedIds.has(artifactId) && !this.claimed.has(artifactId)) {
      this.claimed.add(artifactId);
      return artifactId;
    }
    const id = this.ctx.mint();
    this.claimed.add(id);
    return id;
  }

  interchangeOf(externalId: string): InterchangeRef {
    return { namespace: this.namespace, externalId, artifactDigest: this.ctx.artifactDigest, jobId: this.ctx.jobId };
  }

  opId(): string {
    return this.ctx.mint();
  }

  /**
   * Maps an artifact source to a source row of this workspace. Never by content hash alone (§7.1): an existing source is
   * reused only when it is the same source (same lineage and id, or foreign with identical origin, kind, name and hash).
   */
  mapSource(record: SourceRecord): string {
    const known = this.sourceMapping.get(record.id);
    if (known) return known.localId;
    const same = (s: Source) => s.origin === record.origin && s.kind === record.kind && s.name === record.name && s.content === record.content;
    const reuse = !this.foreign ? this.ctx.localSources.find((s) => s.id === record.id && same(s)) : this.ctx.localSources.find(same);
    if (reuse) {
      this.sourceMapping.set(record.id, { localId: reuse.id, reused: true });
      return reuse.id;
    }
    const taken = this.ctx.localSources.some((s) => s.id === record.id) || this.sourceMapping.size > 0 && [...this.sourceMapping.values()].some((v) => v.localId === record.id);
    const id = !this.foreign && !taken ? record.id : this.ctx.mint();
    this.sourceMapping.set(record.id, { localId: id, reused: false });
    this.newSources.push({
      id,
      kind: record.kind,
      origin: record.origin,
      name: record.name,
      content: record.content,
      author: record.author ?? null,
      publisher: record.publisher ?? null,
      originalUrl: record.originalUrl ?? null,
      publishedAt: record.publishedAt ?? null,
      createdAt: record.createdAt,
    });
    return id;
  }
}

// ----------------------------------------------------------------------------------------------- shared helpers

const claimOf = (a: { origin: ClaimAttribution["origin"]; speaker: string | null; evidence: string | null }) => ({ origin: a.origin, speaker: a.speaker ?? null, evidence: a.evidence ?? null });
const sameClaim = (a: ClaimAttribution, b: ClaimAttribution) => deepEqual(claimOf(a), claimOf(b));

/** Declared attribution kept as content metadata; an AI claim can never be labelled personal (#3). */
function declaredClaim(compiler: Compiler, generationType: NodeRecord["attribution"]["generationType"], claim: ClaimAttribution | Partial<ClaimAttribution> | undefined): Partial<ClaimAttribution> {
  const declared = claim ? claimOf({ origin: claim.origin ?? "unknown", speaker: claim.speaker ?? null, evidence: claim.evidence ?? null }) : { origin: "unknown" as const, speaker: null, evidence: null };
  if (attributionViolation(generationType, declared)) {
    compiler.note("attribution_downgraded", "AI-generated claims declared as personal thinking were imported as AI claims", 1);
    return sanitizeClaimAttribution(declared, generationType);
  }
  return declared;
}

function sourceRecordsById(records: readonly SourceRecord[]): Map<string, SourceRecord> {
  return new Map(records.map((r) => [r.id, r]));
}

function anchorExists(anchors: readonly NodeSourceAnchor[], nodeId: string, sourceId: string, lines: { lineStart: number; lineEnd: number; quote: string } | null, claim: ClaimAttribution): boolean {
  return anchors.some(
    (a) =>
      a.nodeId === nodeId &&
      a.sourceId === sourceId &&
      sameClaim(a.claimAttribution, claim) &&
      (lines === null ? a.anchor === null : a.anchor !== null && a.anchor.lineStart === lines.lineStart && a.anchor.lineEnd === lines.lineEnd && a.anchor.quote === lines.quote),
  );
}

// ----------------------------------------------------------------------------------------------- Snapshot (§7.2)

/** A Snapshot, or a legacy v1 export seen as one: no revision, and the lineage is the workspace it is imported into (§4.7). */
export type ImportableSnapshot = Omit<Snapshot, "revision"> & { revision: Snapshot["revision"] | null };

export async function compileSnapshot(snapshot: ImportableSnapshot, ctx: CompileContext): Promise<CompiledImport> {
  const c = new Compiler(ctx, snapshot.namespace);
  const sources = sourceRecordsById(snapshot.sources);
  const sameLineage = !c.foreign;
  const declared = snapshot.revision;
  const knownRevision = sameLineage && declared !== null && declared.seq <= ctx.headSeq && (await ctx.revisionIdAt(declared.seq)) === declared.revisionId;
  const at = knownRevision && declared ? await ctx.graphAt(declared.seq) : null;
  const baseNodes = new Map((at?.graph.nodes ?? []).map((n) => [n.id, n]));
  const baseEdges = new Map((at?.graph.edges ?? []).map((e) => [e.id, e]));
  const headNodes = new Map(ctx.headGraph.nodes.map((n) => [n.id, n]));
  const headEdges = new Map(ctx.headGraph.edges.map((e) => [e.id, e]));
  const result: CompiledImport = { operations: c.operations, newSources: c.newSources, rebasedFromUnknownBase: false, sourceMapping: [], artifactOpIds: {}, diagnostics: c.diagnostics, lossReport: [] };
  if (knownRevision && declared) result.base = declared.seq;
  if (sameLineage && declared !== null && !knownRevision) c.note("revision_unknown", "the snapshot's revision is not in this workspace's history; it was compared with the current graph", 1);

  /** artifact node id → local node id (null: skipped, with the reason already reported). */
  const nodeLocal = new Map<string, string | null>();
  const createdNodes = new Set<string>();
  const nodeOpId = new Map<string, string>();
  const pendingDrafts = (proposalId: string, path: string, type: "node" | "edge", id: string) =>
    c.diagnostics.push(diag("ALREADY_PENDING", path, `an open proposal already holds this ${type} (${proposalId})`, { severity: "info", entity: { type, id } }));

  // ---- nodes
  snapshot.nodes.forEach((rec, index) => {
    const path = `/nodes/${index}`;
    const pending = c.foreign ? c.externalPending("node", rec.id) : (c.pendingProposalOf(rec.id) ? { id: rec.id, proposalId: c.pendingProposalOf(rec.id)! } : null);
    const localId = c.foreign ? c.externalAccepted("node", rec.id) : headNodes.has(rec.id) ? rec.id : null;
    if (pending && !localId) {
      pendingDrafts(pending.proposalId, path, "node", rec.id);
      nodeLocal.set(rec.id, null);
      return;
    }
    if (localId) {
      nodeLocal.set(rec.id, localId);
      compileExistingNode(rec, headNodes.get(localId)!, baseNodes.get(localId) ?? null, path);
      return;
    }
    // A node nobody here has: a draft addition with an ID of its own.
    const id = c.newId(rec.id);
    nodeLocal.set(rec.id, id);
    createdNodes.add(id);
    const opId = c.opId();
    nodeOpId.set(id, opId);
    const generationType = rec.attribution.generationType;
    const firstSource = rec.sourceRefs.map((s) => sources.get(s)).find((s): s is SourceRecord => s !== undefined);
    if (rec.sourceRefs.length > 1) c.note("source_refs_not_kept", "a node cited several sources; the extra citations are carried by its anchors only", rec.sourceRefs.length - 1);
    const frontier = snapshot.frontiers.find((f) => f.nodeId === rec.id);
    const spec: NewDraftNodeSpec = {
      id,
      type: rec.type,
      title: rec.title,
      body: rec.body,
      domain: rec.domain,
      confidence: rec.confidence,
      status: rec.status,
      stopNote: rec.stopNote,
      generationType,
      claimAttribution: declaredClaim(c, generationType, rec.claimAttribution),
      ...(firstSource ? { sourceId: c.mapSource(firstSource) } : {}),
      ...(frontier ? { frontier: frontierKnowledgeOf(frontier) } : {}),
      ...(ctx.options.layout === "keep" && rec.layout && rec.layout.x !== null && rec.layout.y !== null ? { x: rec.layout.x, y: rec.layout.y } : {}),
    };
    // Same-lineage content keeps its own ID, so it carries no foreign identity; foreign content always does.
    if (c.foreign) spec.interchange = c.interchangeOf(rec.id);
    c.operations.push({ opId, kind: "add_node", node: spec });
    if (rec.attribution.approvedByHuman || rec.attribution.approvedAt) c.note("approval_not_transferred", "approval is not transferred; every imported claim starts unapproved", 1);
    // Same title as a node here, different claim: advisory only (#6 strict equivalence, F5).
    const twin = ctx.headGraph.nodes.find((n) => n.title === rec.title);
    if (twin) {
      const same = twin.body === rec.body && sameClaim(twin.claimAttribution, rec.claimAttribution);
      (c.operations[c.operations.length - 1] as { possibleDuplicateOf?: { nodeId: string; reason: string } }).possibleDuplicateOf = { nodeId: twin.id, reason: same ? "same title and claim" : "same title, different claim" };
    }
  });

  function frontierKnowledgeOf(f: FrontierRecord) {
    return { potential: f.potential, uncertainty: f.uncertainty, nextAction: f.nextAction, blockedBy: f.blockedBy, reopenCondition: f.reopenCondition };
  }

  function compileExistingNode(rec: NodeRecord, local: ExplorationNode, base: ExplorationNode | null, path: string): void {
    const incoming = { type: rec.type, title: rec.title, body: rec.body, status: rec.status, stopNote: rec.stopNote, confidence: rec.confidence, domain: rec.domain };
    const claimDiffers = !sameClaim(local.claimAttribution, rec.claimAttribution);
    const equal = deepEqual({ ...incoming }, { type: local.type, title: local.title, body: local.body, status: local.status, stopNote: local.stopNote ?? null, confidence: local.confidence ?? null, domain: local.domain }) && !claimDiffers;
    const frontierRec = snapshot.frontiers.find((f) => f.nodeId === rec.id);
    if (base) {
      // Three-way: only what the artifact changed since its own revision, expecting the value it saw there.
      const cur = { type: base.type, title: base.title, body: base.body, status: base.status, stopNote: base.stopNote ?? null, confidence: base.confidence ?? null, domain: base.domain };
      const set: Record<string, unknown> = {};
      const expect: Record<string, unknown> = {};
      for (const field of ["type", "title", "body", "confidence", "domain"] as const) {
        if (!deepEqual(incoming[field], cur[field])) {
          set[field] = incoming[field];
          expect[field] = cur[field];
        }
      }
      if (!sameClaim(base.claimAttribution, rec.claimAttribution)) {
        set.claimAttribution = declaredClaim(c, rec.attribution.generationType, rec.claimAttribution);
        expect.claimAttribution = base.claimAttribution;
      }
      if (Object.keys(set).length > 0) c.operations.push({ opId: c.opId(), kind: "update_node", nodeId: local.id, set: set as never, expect: expect as never });
      if (incoming.status !== cur.status || incoming.stopNote !== cur.stopNote) {
        c.operations.push({ opId: c.opId(), kind: "set_status", nodeId: local.id, status: incoming.status, stopNote: incoming.stopNote, expect: { status: base.status } as never });
      }
      if (frontierRec) {
        const want = frontierKnowledgeOf(frontierRec);
        const was = frontierKnowledge(base.frontier);
        if (!deepEqual(want, was)) c.operations.push({ opId: c.opId(), kind: "set_frontier", nodeId: local.id, set: want, expect: was });
      }
      return;
    }
    // Two-way: never overwrite a claim; a different claim becomes a separate node beside this one.
    if (!equal) {
      const set: Record<string, unknown> = {};
      const expect: Record<string, unknown> = {};
      const samePerspective = local.claimAttribution.origin === rec.claimAttribution.origin && (local.claimAttribution.speaker ?? null) === (rec.claimAttribution.speaker ?? null);
      const claimChanged = local.title !== rec.title || local.body !== rec.body || claimDiffers;
      if (samePerspective) {
        for (const field of ["type", "confidence", "domain"] as const) {
          if (!deepEqual(incoming[field], local[field] ?? null)) {
            set[field] = incoming[field];
            expect[field] = local[field] ?? null;
          }
        }
        if (Object.keys(set).length > 0) c.operations.push({ opId: c.opId(), kind: "update_node", nodeId: local.id, set: set as never, expect: expect as never });
        if (incoming.status !== local.status || incoming.stopNote !== (local.stopNote ?? null)) {
          c.operations.push({ opId: c.opId(), kind: "set_status", nodeId: local.id, status: incoming.status, stopNote: incoming.stopNote, expect: { status: local.status } as never });
        }
      }
      if (claimChanged) addSeparateClaim(rec, local, path);
    }
    if (frontierRec) {
      const want = frontierKnowledgeOf(frontierRec);
      const was = frontierKnowledge(local.frontier);
      if (!deepEqual(want, was) && local.claimAttribution.origin === rec.claimAttribution.origin) c.operations.push({ opId: c.opId(), kind: "set_frontier", nodeId: local.id, set: want, expect: was });
    }
  }

  /** The imported claim beside the local one: a new node and a `similar_to` edge, never an overwrite (#6 §4.3). */
  function addSeparateClaim(rec: NodeRecord, local: ExplorationNode, path: string): void {
    const fingerprint = fingerprintOf(`${rec.id}\u0000${rec.title}\u0000${rec.body}\u0000${rec.claimAttribution.origin}\u0000${rec.claimAttribution.speaker ?? ""}\u0000${rec.claimAttribution.evidence ?? ""}`);
    const externalId = `claim-${fingerprint}`;
    const accepted = c.externalAccepted("node", externalId);
    if (accepted) return;
    const pending = c.externalPending("node", externalId);
    if (pending) {
      pendingDrafts(pending.proposalId, path, "node", rec.id);
      return;
    }
    const id = c.newId(null);
    createdNodes.add(id);
    const opId = c.opId();
    nodeOpId.set(id, opId);
    const generationType = rec.attribution.generationType;
    c.operations.push({
      opId,
      kind: "add_node",
      node: {
        id,
        type: rec.type,
        title: rec.title,
        body: rec.body,
        domain: rec.domain,
        confidence: rec.confidence,
        status: rec.status,
        stopNote: rec.stopNote,
        generationType,
        claimAttribution: declaredClaim(c, generationType, rec.claimAttribution),
        interchange: c.interchangeOf(externalId),
      },
      possibleDuplicateOf: { nodeId: local.id, reason: "a different claim with the same identity" },
    });
    c.operations.push({
      opId: c.opId(),
      kind: "add_edge",
      dependsOn: [opId],
      edge: { id: c.newId(null), sourceId: id, targetId: local.id, type: "similar_to", interchange: c.interchangeOf(`claim-edge-${fingerprint}`) },
    });
    c.note("claim_kept_separate", "a node whose claim differs from the local one was imported beside it, not over it", 1);
    if (rec.attribution.approvedByHuman) c.note("approval_not_transferred", "approval is not transferred; every imported claim starts unapproved", 1);
  }

  // ---- edges
  const outside = new Map<string, string | null>();
  const resolveEndpoint = (artifactId: string): string | null => {
    if (nodeLocal.has(artifactId)) return nodeLocal.get(artifactId) ?? null;
    if (outside.has(artifactId)) return outside.get(artifactId) ?? null;
    const local = c.foreign ? c.externalAccepted("node", artifactId) : headNodes.has(artifactId) ? artifactId : null;
    outside.set(artifactId, local);
    return local;
  };
  const compileEdge = (rec: EdgeRecord, path: string): void => {
    const sourceId = resolveEndpoint(rec.sourceId);
    const targetId = resolveEndpoint(rec.targetId);
    if (sourceId === null || targetId === null) {
      if (snapshot.nodes.some((n) => (n.id === rec.sourceId && nodeLocal.get(n.id) === null) || (n.id === rec.targetId && nodeLocal.get(n.id) === null))) return;
      c.note("unresolved_boundary", "an edge to a node this workspace does not have was left out", 1);
      c.diagnostics.push(diag("UNRESOLVED_BOUNDARY", path, `edge ${rec.id} points at a node this workspace does not have`, { severity: "warning", entity: { type: "edge", id: rec.id } }));
      return;
    }
    const pending = c.foreign ? c.externalPending("edge", rec.id) : (c.pendingProposalOf(rec.id) ? { id: rec.id, proposalId: c.pendingProposalOf(rec.id)! } : null);
    const localId = c.foreign ? c.externalAccepted("edge", rec.id) : headEdges.has(rec.id) ? rec.id : null;
    if (localId) {
      const local = headEdges.get(localId)!;
      const base = baseEdges.get(localId) ?? null;
      const from = base ? base.type : local.type;
      if (rec.type !== (base ? base.type : local.type) && rec.type !== local.type) {
        c.operations.push({ opId: c.opId(), kind: "update_edge", edgeId: localId, set: { type: rec.type }, expect: { type: from } });
      }
      return;
    }
    if (pending) {
      pendingDrafts(pending.proposalId, path, "edge", rec.id);
      return;
    }
    // An edge that is already there under another identity (same ends and type) is the same edge.
    if (ctx.headGraph.edges.some((e) => e.sourceId === sourceId && e.targetId === targetId && e.type === rec.type)) return;
    const dependsOn = [nodeOpId.get(sourceId), nodeOpId.get(targetId)].filter((x): x is string => x !== undefined);
    if (rec.attribution.approvedByHuman) c.note("approval_not_transferred", "approval is not transferred; every imported claim starts unapproved", 1);
    c.operations.push({
      opId: c.opId(),
      kind: "add_edge",
      dependsOn: [...new Set(dependsOn)],
      edge: { id: c.newId(rec.id), sourceId, targetId, type: rec.type, generationType: rec.attribution.generationType, ...(c.foreign ? { interchange: c.interchangeOf(rec.id) } : {}) },
    });
  };
  snapshot.edges.forEach((rec, index) => compileEdge(rec, `/edges/${index}`));
  snapshot.boundary.forEach((ref, index) => compileEdge(ref.edge, `/boundary/${index}/edge`));

  // ---- frontiers of nodes that were just created travel inside their add_node; the rest was handled with the node.

  // ---- anchors
  snapshot.anchors.forEach((rec, index) => {
    const nodeId = nodeLocal.get(rec.nodeId);
    if (nodeId === null || nodeId === undefined) return;
    const source = sources.get(rec.sourceId);
    if (!source) return;
    const claim = declaredClaim(c, "import", rec.claimAttribution) as ClaimAttribution;
    const lines = rec.lineStart !== null && rec.lineEnd !== null && rec.quote !== null ? { lineStart: rec.lineStart, lineEnd: rec.lineEnd, quote: rec.quote } : null;
    const mapped = c.mapSource(source);
    if (!createdNodes.has(nodeId) && anchorExists(ctx.headAnchors, nodeId, mapped, lines, claim)) return;
    c.operations.push({
      opId: c.opId(),
      kind: "attach_source",
      nodeId,
      sourceId: mapped,
      anchor: lines,
      claimAttribution: claim,
      ...(nodeOpId.has(nodeId) ? { dependsOn: [nodeOpId.get(nodeId)!] } : {}),
    });
    void index;
  });

  // Entities the snapshot never mentions are left alone (F4); layout never creates or blocks a knowledge op.
  if (snapshot.nodes.some((n) => n.attribution.approvedByHuman)) c.note("approval_not_transferred", "approval is not transferred; every imported claim starts unapproved", 0);

  result.sourceMapping = [...c.sourceMapping].map(([artifactId, v]) => ({ artifactId, localId: v.localId, reused: v.reused }));
  result.lossReport = [...c.loss.values()];
  return result;
}

function fingerprintOf(text: string): string {
  // A small stable hash (FNV-1a, 64-bit in two halves) is enough to tell claims apart inside one entity's identity.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

// ----------------------------------------------------------------------------------------------- Patch (§7.4)

const TOUCHING = new Set(["update_node", "remove_node", "update_edge", "remove_edge", "merge_nodes", "set_frontier", "clear_frontier", "set_status"]);

export async function compilePatch(patch: PatchArtifact, ctx: CompileContext): Promise<CompiledImport> {
  const c = new Compiler(ctx, patch.namespace);
  const sources = sourceRecordsById(patch.sources);
  const sameLineage = !c.foreign;
  const known = sameLineage && patch.base.seq <= ctx.headSeq && (await ctx.revisionIdAt(patch.base.seq)) === patch.base.revisionId;
  const result: CompiledImport = { operations: c.operations, newSources: c.newSources, rebasedFromUnknownBase: false, sourceMapping: [], artifactOpIds: {}, diagnostics: c.diagnostics, lossReport: [] };
  const rebase = !known && ctx.options.rebaseToCurrentHead;
  if (known) result.base = patch.base.seq;
  if (rebase) result.rebasedFromUnknownBase = true;

  // Which refs name something outside the patch?
  const isTemp = (ref: string) => ref.startsWith("$");
  const touchesExisting = (op: PatchOperationArtifact["op"]): boolean => {
    if (TOUCHING.has(op.kind)) return true;
    if (op.kind === "add_edge") return !isTemp(op.sourceId) || !isTemp(op.targetId);
    if (op.kind === "attach_source") return !isTemp(op.nodeId);
    return false;
  };

  const tempToLocal = new Map<string, string>();
  const skippedTemps = new Set<string>();
  const opIdMap = new Map<string, string>();
  const skippedOps = new Set<string>();
  const headNodes = new Map(ctx.headGraph.nodes.map((n) => [n.id, n]));
  const headEdges = new Map(ctx.headGraph.edges.map((e) => [e.id, e]));

  const resolve = (ref: string, path: string, opId: string): string | null => {
    if (isTemp(ref)) {
      if (skippedTemps.has(ref)) return null;
      const local = tempToLocal.get(ref);
      if (local) return local;
      c.diagnostics.push(diag("UNKNOWN_REFERENCE", path, `reference ${ref} is not created by an earlier operation`, { opId }));
      return null;
    }
    if (!c.foreign) return ref;
    const external = c.externalAccepted("node", ref) ?? c.externalAccepted("edge", ref);
    if (external) return external;
    c.diagnostics.push(diag("UNKNOWN_REFERENCE", path, `${ref} is not an entity this workspace imported from that lineage`, { opId }));
    return null;
  };

  const needsRebase = !known && !ctx.options.rebaseToCurrentHead;

  // #16 lets an operation precede the operations it depends on, and accepts transitive dependencies; #6 wants the
  // creators first and a direct dependency on each draft node an edge or source touches. Compile in dependency order
  // (stable, so an already-ordered patch is untouched) and keep the original index for diagnostic pointers.
  const introducerOf = new Map<string, string>();
  for (const o of patch.operations) {
    if (o.op.kind === "add_node") introducerOf.set(o.op.nodeId, o.opId);
    else if (o.op.kind === "add_edge") introducerOf.set(o.op.edgeId, o.opId);
  }
  const indexByOpId = new Map(patch.operations.map((o, i) => [o.opId, i]));
  const order: number[] = [];
  const placed = new Set<number>();
  // Iterative post-order DFS: dependency chains can be as long as the operation limit, so no recursion.
  const place = (root: number): void => {
    if (placed.has(root)) return;
    const stack: Array<{ i: number; next: number }> = [{ i: root, next: 0 }];
    const onStack = new Set<number>([root]);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const deps = patch.operations[frame.i]!.dependsOn;
      if (frame.next < deps.length) {
        const j = indexByOpId.get(deps[frame.next++]!);
        if (j !== undefined && !placed.has(j) && !onStack.has(j)) {
          stack.push({ i: j, next: 0 });
          onStack.add(j);
        }
        continue;
      }
      stack.pop();
      onStack.delete(frame.i);
      placed.add(frame.i);
      order.push(frame.i);
    }
  };
  patch.operations.forEach((_, i) => place(i));

  order.forEach((index) => {
    const operation = patch.operations[index]!;
    const path = `/operations/${index}`;
    const { op } = operation;
    if (needsRebase && touchesExisting(op)) {
      c.diagnostics.push(
        diag("BASE_REVISION_UNKNOWN", path, "this patch was written against a revision this workspace does not have; resubmit with rebaseToCurrentHead to review it against the current graph", { opId: operation.opId }),
      );
      return;
    }
    const dependsOn = operation.dependsOn.map((d) => opIdMap.get(d)).filter((d): d is string => d !== undefined);
    if (op.kind === "add_edge" || op.kind === "attach_source") {
      for (const ref of op.kind === "add_edge" ? [op.sourceId, op.targetId] : [op.nodeId]) {
        const creator = isTemp(ref) ? introducerOf.get(ref) : undefined;
        const mapped = creator !== undefined && creator !== operation.opId ? opIdMap.get(creator) : undefined;
        if (mapped !== undefined && !dependsOn.includes(mapped)) dependsOn.push(mapped);
      }
    }
    if (operation.dependsOn.some((d) => skippedOps.has(d))) {
      skippedOps.add(operation.opId);
      if (op.kind === "add_node") skippedTemps.add(op.nodeId);
      if (op.kind === "add_edge") skippedTemps.add(op.edgeId);
      return;
    }
    const opId = c.opId();
    const finish = (input: NewPatchOpInput) => {
      opIdMap.set(operation.opId, opId);
      result.artifactOpIds[opId] = operation.opId;
      c.operations.push({ ...input, opId, ...(dependsOn.length > 0 ? { dependsOn } : {}) } as NewPatchOpInput);
    };
    const skip = () => {
      skippedOps.add(operation.opId);
      if (op.kind === "add_node") skippedTemps.add(op.nodeId);
      if (op.kind === "add_edge") skippedTemps.add(op.edgeId);
    };
    const already = (what: string) => {
      c.note("already_applied", `${what} already hold in the current graph and were left out`, 1);
      skippedOps.add(operation.opId);
    };

    switch (op.kind) {
      case "add_node": {
        const externalId = `${ctx.artifactDigest}:${op.nodeId.slice(1)}`; // temp IDs are only meaningful inside one patch
        const accepted = c.externalAccepted("node", externalId);
        if (accepted) {
          tempToLocal.set(op.nodeId, accepted);
          already("nodes imported earlier");
          return;
        }
        const pending = c.externalPending("node", externalId);
        if (pending) {
          c.diagnostics.push(diag("ALREADY_PENDING", path, `an open proposal already holds this node (${pending.proposalId})`, { severity: "info", opId: operation.opId, entity: { type: "node", id: externalId } }));
          skip();
          return;
        }
        const id = c.newId(null);
        tempToLocal.set(op.nodeId, id);
        const generationType = op.node.generationType ?? "import";
        const spec: NewDraftNodeSpec = {
          id,
          type: op.node.type,
          title: op.node.title,
          ...(op.node.body !== undefined ? { body: op.node.body } : {}),
          ...(op.node.domain !== undefined ? { domain: op.node.domain } : {}),
          ...(op.node.confidence !== undefined ? { confidence: op.node.confidence } : {}),
          ...(op.node.status !== undefined ? { status: op.node.status } : {}),
          ...(op.node.stopNote !== undefined ? { stopNote: op.node.stopNote } : {}),
          generationType,
          ...(op.node.anchor ? { anchor: op.node.anchor } : {}),
          claimAttribution: declaredClaim(c, generationType, op.node.claimAttribution),
          ...(op.node.frontier ? { frontier: op.node.frontier } : {}),
          ...(ctx.options.layout === "keep" && op.node.x != null && op.node.y != null ? { x: op.node.x, y: op.node.y } : {}),
          interchange: c.interchangeOf(externalId),
        };
        finish({ kind: "add_node", node: spec, ...(op.possibleDuplicateOf ? { possibleDuplicateOf: op.possibleDuplicateOf } : {}) });
        return;
      }
      case "add_edge": {
        const externalId = `${ctx.artifactDigest}:${op.edgeId.slice(1)}`;
        const accepted = c.externalAccepted("edge", externalId);
        if (accepted) {
          tempToLocal.set(op.edgeId, accepted);
          already("edges imported earlier");
          return;
        }
        const pending = c.externalPending("edge", externalId);
        if (pending) {
          c.diagnostics.push(diag("ALREADY_PENDING", path, `an open proposal already holds this edge (${pending.proposalId})`, { severity: "info", opId: operation.opId, entity: { type: "edge", id: externalId } }));
          skip();
          return;
        }
        const sourceId = resolve(op.sourceId, `${path}/op/sourceId`, operation.opId);
        const targetId = resolve(op.targetId, `${path}/op/targetId`, operation.opId);
        if (sourceId === null || targetId === null) {
          if (op.sourceId.startsWith("$") && skippedTemps.has(op.sourceId)) skip();
          else if (op.targetId.startsWith("$") && skippedTemps.has(op.targetId)) skip();
          return;
        }
        const id = c.newId(null);
        tempToLocal.set(op.edgeId, id);
        finish({ kind: "add_edge", edge: { id, sourceId, targetId, type: op.type, ...(op.generationType ? { generationType: op.generationType } : {}), interchange: c.interchangeOf(externalId) } });
        return;
      }
      case "update_node": {
        const nodeId = resolve(op.nodeId, `${path}/op/nodeId`, operation.opId);
        if (nodeId === null) return;
        const target = headNodes.get(nodeId);
        const set = mapSourceRefs(op.set, sources, c);
        if ((known || rebase) && target && Object.entries(op.set).every(([k, v]) => deepEqual((nodeKnowledge(target) as unknown as Record<string, unknown>)[k], v))) {
          already("field values");
          return;
        }
        finish({ kind: "update_node", nodeId, set: set as never, ...(op.expect ? { expect: op.expect as never } : {}) });
        return;
      }
      case "remove_node": {
        const nodeId = resolve(op.nodeId, `${path}/op/nodeId`, operation.opId);
        if (nodeId === null) return;
        if (!headNodes.has(nodeId)) return already("removals");
        finish({ kind: "remove_node", nodeId, ...(op.expect ? { expect: op.expect as never } : {}) });
        return;
      }
      case "update_edge": {
        const edgeId = resolve(op.edgeId, `${path}/op/edgeId`, operation.opId);
        if (edgeId === null) return;
        if (headEdges.get(edgeId)?.type === op.set.type) return already("edge types");
        finish({ kind: "update_edge", edgeId, set: op.set, ...(op.expect ? { expect: op.expect } : {}) });
        return;
      }
      case "remove_edge": {
        const edgeId = resolve(op.edgeId, `${path}/op/edgeId`, operation.opId);
        if (edgeId === null) return;
        if (!headEdges.has(edgeId)) return already("removals");
        finish({ kind: "remove_edge", edgeId, ...(op.expect ? { expect: op.expect } : {}) });
        return;
      }
      case "merge_nodes": {
        const fromId = resolve(op.fromId, `${path}/op/fromId`, operation.opId);
        const intoId = resolve(op.intoId, `${path}/op/intoId`, operation.opId);
        if (fromId === null || intoId === null) return;
        if (!headNodes.has(fromId)) return already("merges");
        finish({ kind: "merge_nodes", fromId, intoId });
        return;
      }
      case "attach_source": {
        const nodeId = resolve(op.nodeId, `${path}/op/nodeId`, operation.opId);
        if (nodeId === null) {
          if (op.nodeId.startsWith("$") && skippedTemps.has(op.nodeId)) skip();
          return;
        }
        const record = op.sourceId ? sources.get(op.sourceId) : undefined;
        if (op.sourceId && !record) {
          c.diagnostics.push(diag("UNKNOWN_REFERENCE", `${path}/op/sourceId`, `source ${op.sourceId} is not in this patch`, { opId: operation.opId }));
          return;
        }
        const mapped = record ? c.mapSource(record) : undefined;
        const claim = declaredClaim(c, "import", op.claimAttribution) as ClaimAttribution;
        const lines = op.anchor ? { lineStart: op.anchor.lineStart, lineEnd: op.anchor.lineEnd, quote: op.anchor.quote } : null;
        if (mapped && !isTemp(op.nodeId) && anchorExists(ctx.headAnchors, nodeId, mapped, lines, claim)) return already("anchors");
        finish({ kind: "attach_source", nodeId, ...(mapped ? { sourceId: mapped } : {}), anchor: lines, claimAttribution: claim });
        return;
      }
      case "set_frontier": {
        const nodeId = resolve(op.nodeId, `${path}/op/nodeId`, operation.opId);
        if (nodeId === null) return;
        const target = headNodes.get(nodeId);
        if (target && deepEqual(frontierKnowledge(target.frontier), op.set)) return already("frontiers");
        finish({ kind: "set_frontier", nodeId, set: op.set, ...(op.expect !== undefined ? { expect: op.expect } : {}) });
        return;
      }
      case "clear_frontier": {
        const nodeId = resolve(op.nodeId, `${path}/op/nodeId`, operation.opId);
        if (nodeId === null) return;
        if (headNodes.has(nodeId) && !headNodes.get(nodeId)!.frontier) return already("frontiers");
        finish({ kind: "clear_frontier", nodeId, ...(op.expect ? { expect: op.expect } : {}) });
        return;
      }
      case "set_status": {
        const nodeId = resolve(op.nodeId, `${path}/op/nodeId`, operation.opId);
        if (nodeId === null) return;
        const target = headNodes.get(nodeId);
        if (target && target.status === op.status && (target.stopNote ?? null) === (op.stopNote ?? null)) return already("statuses");
        finish({ kind: "set_status", nodeId, status: op.status, ...(op.stopNote !== undefined ? { stopNote: op.stopNote } : {}), ...(op.expect ? { expect: op.expect } : {}) });
        return;
      }
    }
  });

  result.sourceMapping = [...c.sourceMapping].map(([artifactId, v]) => ({ artifactId, localId: v.localId, reused: v.reused }));
  result.lossReport = [...c.loss.values()];
  return result;
}

function mapSourceRefs(set: Record<string, unknown>, sources: Map<string, SourceRecord>, c: Compiler): Record<string, unknown> {
  const refs = set.sourceRefs;
  if (!Array.isArray(refs)) return set;
  return { ...set, sourceRefs: refs.map((id) => (typeof id === "string" && sources.has(id) ? c.mapSource(sources.get(id)!) : id)) };
}

export type { ExplorationEdge };
