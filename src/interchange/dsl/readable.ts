/**
 * The readable profile on import (spec-graph-dsl §5.3). A readable graph document is not lowered to a full EGF record
 * set by guessing defaults: it is compiled as an EDIT against a fixed baseline into a sparse #16 Patch, which then goes
 * through the same #16 `compilePatch` and #6 review path as every other patch. Pure: graphs are passed in.
 *
 *   edit detection first   a statement with no edited field emits nothing (re-submitting unchanged text is a no-op)
 *   edited entity gone     TARGET_REMOVED_SINCE_BASE, never an `add`
 *   new ID                 add_node / add_edge under a bounded, injective temp ID; anchors and refs become attach_source
 *   absent ≠ default       a field that is not written is never compared and never changed (D4)
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { deepEqual, frontierKnowledge } from "../../domain/diff";
import { UNMINTED_NAMESPACE } from "../importer";
import type { ExplorationEdge, ExplorationNode, Graph, GraphRevisionChange, NodeSourceAnchor, Source } from "../../domain/types";
import { artifactDigest, contentHashOf, sha256Hex } from "../canonical";
import { diag, type Diagnostic, type LossEntry } from "../diagnostics";
import { EGF_FORMAT } from "../schema";
import { GENERATOR } from "../snapshot";
import { DEFAULT_FORMAT_VERSION } from "./keywords";
import { SourceMap, submitterClaim } from "./lower";
import type { Span } from "./lexer";
import type { EgdlAst, Statement } from "./parser";

export interface ReadableContext {
  /** This workspace's lineage namespace. */
  namespace: string;
  head: { seq: number; revisionId: string; createdAt: string };
  revisionIdAt(seq: number): Promise<string | null>;
  graphAt(seq: number): Promise<{ graph: Graph; anchors: NodeSourceAnchor[] }>;
  headGraph: Graph;
  /** Workspace sources (`listSources`). */
  localSources: Source[];
  /** Graph changes in `(seq, head]`, to say when a removed entity was removed. */
  changesSince(seq: number): Promise<GraphRevisionChange[]>;
  options: { rebaseToCurrentHead?: boolean };
  /** A stand-in for a workspace that has no baseline or namespace yet: good for checking a document, never for creating from. */
  provisional?: boolean;
  /** What an import of this document will create besides its proposal (namespace, baseline); opaque to the compiler. */
  initialization?: unknown;
}

export interface ReadableResult {
  /** The sealed sparse Patch. Absent when the document was rejected. */
  patch?: Record<string, any>;
  diagnostics: Diagnostic[];
  /** `/operations/<i>` → the statement that produced the operation. */
  sourceMap: SourceMap;
  lossReport: LossEntry[];
  /** The revision the patch was compiled against and how it was found. */
  compiledAgainst: { seq: number; revisionId: string; how: "revision" | "head-at-compile" } | null;
}

type Json = Record<string, any>;
type Op = { opId: string; dependsOn: string[]; op: Json };

const TEMP_PLAIN = /^[A-Za-z0-9._:-]{1,124}$/;

/** Bounded, injective map from a written node/edge ID to a temp ID (both forms ≤ 128 characters, disjoint prefixes). */
export async function tempFor(kind: "node" | "edge", id: string): Promise<string> {
  const p = kind === "node" ? "n" : "e";
  return TEMP_PLAIN.test(id) ? `$${p}.${id}` : `$${p === "n" ? "h" : "g"}.${await sha256Hex(id)}`;
}

const claimNorm = (c: { origin?: unknown; speaker?: unknown; evidence?: unknown } | null | undefined) => ({ origin: c?.origin ?? "unknown", speaker: c?.speaker ?? null, evidence: c?.evidence ?? null });
const sameClaim = (a: any, b: any) => deepEqual(claimNorm(a), claimNorm(b));


const here = (span: Span): Diagnostic["location"] => ({ line: span.line, column: span.column, endLine: span.endLine, endColumn: span.endColumn });

export async function compileReadable(ast: EgdlAst, ctx: ReadableContext): Promise<ReadableResult> {
  const diagnostics: Diagnostic[] = [];
  const spans = new Map<string, Span>();
  spans.set("", ast.openingSpan);
  const loss = new Map<string, LossEntry>();
  const note = (code: string, message: string, count = 1) => {
    const hit = loss.get(code);
    if (hit) hit.count = (hit.count ?? 0) + count;
    else loss.set(code, { code, message, count });
  };
  const fail = (code: Diagnostic["code"], span: Span, message: string, details?: Record<string, unknown>) =>
    diagnostics.push({ ...diag(code, "", message, { severity: "error" }), location: here(span), ...(details ? { details } : {}) });
  const reject = (compiledAgainst: ReadableResult["compiledAgainst"] = null): ReadableResult => ({
    diagnostics,
    sourceMap: new SourceMap(spans),
    lossReport: [...loss.values()],
    compiledAgainst,
  });

  const h = ast.header.value as Json;
  const headerSpan = (pointer: string) => ast.header.spans.get(pointer) ?? ast.openingSpan;
  // The placeholder an export of a workspace that was never minted carries (a read-only export writes nothing): it means "this workspace".
  const namespace = typeof h.namespace === "string" && h.namespace !== UNMINTED_NAMESPACE ? h.namespace : ctx.namespace;
  const sameLineage = namespace === ctx.namespace;
  const declared = h.revision as { seq: number; revisionId: string } | undefined;

  if (ctx.options.rebaseToCurrentHead) {
    fail("OPTION_NOT_APPLICABLE", ast.openingSpan, "rebaseToCurrentHead applies to patch documents; a readable graph document is compared with the revision named on its `revision` line (or must only add new entities)");
    return reject();
  }

  // ---- baseline: present and resolvable, absent, or unresolvable are three different cases
  let compiledAgainst: NonNullable<ReadableResult["compiledAgainst"]>;
  let base: { graph: Graph; anchors: NodeSourceAnchor[] } | null = null;
  let changes: GraphRevisionChange[] = [];
  if (declared) {
    const known = sameLineage && declared.seq <= ctx.head.seq && (await ctx.revisionIdAt(declared.seq)) === declared.revisionId;
    if (!known) {
      fail("BASE_REVISION_UNKNOWN", headerSpan("/revision"), "this document was exported at a revision this workspace does not have; re-export it, or delete the `revision` line if the document only adds new entities");
      return reject();
    }
    base = await ctx.graphAt(declared.seq);
    changes = declared.seq < ctx.head.seq ? await ctx.changesSince(declared.seq) : [];
    compiledAgainst = { seq: declared.seq, revisionId: declared.revisionId, how: "revision" };
  } else {
    compiledAgainst = { seq: ctx.head.seq, revisionId: ctx.head.revisionId, how: "head-at-compile" };
    note("base", "no `revision` line: compiled against the head at compile time (pure-add document)");
  }

  const baseNodes = new Map((base?.graph.nodes ?? []).map((n) => [n.id, n]));
  const baseEdges = new Map((base?.graph.edges ?? []).map((e) => [e.id, e]));
  const headNodes = new Map(ctx.headGraph.nodes.map((n) => [n.id, n]));
  const headEdges = new Map(ctx.headGraph.edges.map((e) => [e.id, e]));
  const removal = new Map<string, number>();
  for (const change of changes) if ((change.changeKind === "deleted" || change.changeKind === "merged") && (change.entityType === "node" || change.entityType === "edge")) removal.set(change.entityId, change.revisionSeq ?? 0);
  const localSources = new Map(ctx.localSources.map((s) => [s.id, s]));

  const stmts = (kind: Statement["kind"]) => ast.statements.filter((s) => s.kind === kind);
  const sourceStmts = stmts("source");
  const nodeStmts = stmts("node");
  const edgeStmts = stmts("edge");
  const anchorStmts = stmts("anchor");
  const docSources = new Set(sourceStmts.map((s) => String(s.rec.value.id)));
  const docNodes = new Set(nodeStmts.map((s) => String(s.rec.value.id)));

  // ---- the submitter decides attribution of new entities (§5.3): never `personal` for text nobody vouches for
  const submitter = h.submitter as { kind: "app" | "human" | "ai"; name: string } | undefined;
  const generationType = submitter?.kind === "human" ? "human" : submitter?.kind === "ai" ? "ai_generated" : "import";
  const guardClaim = (claim: any) => {
    const guarded = claimNorm(submitterClaim(submitter?.kind, claim));
    if (guarded.origin !== claimNorm(claim).origin) note("claim_not_personal", "a `claim personal` written by a submitter who is not a declared human was recorded as `unknown`", 1);
    return guarded;
  };
  note("attribution", `new entities are attributed to the submitter (${submitter ? `${submitter.kind} ${submitter.name.slice(0, 40)}` : "undeclared external submission"}, generation ${generationType}); omitted profile fields of existing entities are taken from the baseline`);

  // ---- pure-add: every statement must be new and every reference must stay inside the document
  if (!declared) {
    for (const s of [...nodeStmts, ...edgeStmts]) {
      const id = String(s.rec.value.id);
      if (headNodes.has(id) || headEdges.has(id)) fail("READABLE_BASE_REQUIRED", s.rec.spans.get("/id") ?? s.span, `\`${id.slice(0, 40)}\` already exists in the workspace: a document without a \`revision\` line can only add new entities; re-export the graph to edit it`);
    }
    for (const s of edgeStmts) {
      for (const end of ["sourceId", "targetId"] as const) {
        const ref = String(s.rec.value[end]);
        if (!docNodes.has(ref)) fail("READABLE_BASE_REQUIRED", s.rec.spans.get(`/${end}`) ?? s.span, `without a \`revision\` line an edge may only connect nodes written in the same document; \`${ref.slice(0, 40)}\` is not`);
      }
    }
    for (const s of sourceStmts) {
      const id = String(s.rec.value.id);
      if (localSources.has(id)) fail("READABLE_BASE_REQUIRED", s.rec.spans.get("/id") ?? s.span, `source \`${id.slice(0, 40)}\` already exists in the workspace: a document without a \`revision\` line can only add new entities`);
    }
    for (const s of anchorStmts) {
      const src = String(s.rec.value.sourceId);
      if (!docSources.has(src)) fail("READABLE_BASE_REQUIRED", s.rec.spans.get("/sourceId") ?? s.span, `without a \`revision\` line an anchor may only cite a source written in the same document; \`${src.slice(0, 40)}\` is not`);
    }
    for (const s of anchorStmts) {
      const ref = String(s.rec.value.nodeId);
      if (!docNodes.has(ref)) fail("READABLE_BASE_REQUIRED", s.rec.spans.get("/nodeId") ?? s.span, `without a \`revision\` line an anchor may only cite a node written in the same document; \`${ref.slice(0, 40)}\` is not`);
    }
    for (const s of nodeStmts) {
      for (const [i, ref] of ((s.rec.value.sourceRefs as string[] | undefined) ?? []).entries()) {
        if (!docSources.has(ref)) fail("READABLE_BASE_REQUIRED", s.rec.spans.get(`/sourceRefs/${i}`) ?? s.span, `without a \`revision\` line \`refs\` may only name sources written in the same document; \`${ref.slice(0, 40)}\` is not`);
      }
    }
    if (diagnostics.length > 0) return reject(compiledAgainst);
  }

  // ---- operations
  const operations: Op[] = [];
  const opStatement: Statement[] = [];
  const tempOf = new Map<string, string>(); // written node ID → temp ID
  const edgeTempOf = new Map<string, string>(); // written edge ID → temp ID (a node and an edge may be written with the same ID)
  const creator = new Map<string, string>(); // temp ID → opId of the op that creates it
  const nextOpId = () => `r${operations.length + 1}`;
  const push = (s: Statement, op: Json, dependsOn: string[] = []): string => {
    const opId = nextOpId();
    operations.push({ opId, dependsOn, op });
    opStatement.push(s);
    return opId;
  };
  const newSourceIds = new Set<string>([...docSources].filter((id) => !localSources.has(id)));
  const citedExisting = new Set<string>(); // existing workspace sources an emitted op needs a SourceRecord for

  // temp IDs for everything new (known up front, so edges may precede the nodes they connect)
  const isNewNode = (id: string) => docNodes.has(id) && !baseNodes.has(id) && !(declared ? headNodes.has(id) : false);
  for (const s of nodeStmts) {
    const id = String(s.rec.value.id);
    if (isNewNode(id)) tempOf.set(id, await tempFor("node", id));
  }
  for (const s of edgeStmts) {
    const id = String(s.rec.value.id);
    if (!baseEdges.has(id) && !headEdges.has(id)) edgeTempOf.set(id, await tempFor("edge", id));
  }

  const usesSource = (id: string) => {
    if (!newSourceIds.has(id) && localSources.has(id)) citedExisting.add(id);
  };

  // ---- nodes
  for (const s of nodeStmts) {
    const v = s.rec.value as Json;
    const id = String(v.id);
    const idSpan = s.rec.spans.get("/id") ?? s.span;
    const inBase = baseNodes.get(id);
    if (inBase) {
      compileEditedNode(s, v, id, inBase);
      continue;
    }
    if (declared && headNodes.has(id)) {
      fail("ID_CREATED_SINCE_BASE", idSpan, `\`${id.slice(0, 40)}\` was created after revision ${declared.seq}; re-export to edit it, or write a new ID to propose a new node`, { id });
      continue;
    }
    // a new node
    const temp = tempOf.get(id)!;
    const node: Json = { type: v.type, title: v.title, generationType };
    for (const key of ["body", "domain", "confidence", "status", "stopNote"]) if (v[key] !== undefined) node[key] = v[key];
    if (v.claimAttribution !== undefined) node.claimAttribution = guardClaim(v.claimAttribution);
    if (v.frontier) node.frontier = { ...v.frontier };
    const opId = push(s, { kind: "add_node", nodeId: temp, node });
    creator.set(temp, opId);
    note("temp_ids", `written ID → temp ID: ${id.length > 40 ? `${id.slice(0, 40)}…` : id} → ${temp.length > 40 ? `${temp.slice(0, 40)}…` : temp}`, 1);
    // anchors of this node, then refs not covered by an anchor
    const covered = new Set<string>();
    for (const a of anchorStmts.filter((x) => String(x.rec.value.nodeId) === id)) {
      covered.add(String(a.rec.value.sourceId));
      pushAttach(a, temp, [opId]);
    }
    for (const ref of (v.sourceRefs as string[] | undefined) ?? []) {
      if (covered.has(ref)) continue;
      covered.add(ref);
      usesSource(ref);
      push(s, { kind: "attach_source", nodeId: temp, sourceId: ref, anchor: null }, [opId]);
    }
  }

  // ---- anchors of existing nodes
  for (const a of anchorStmts) {
    const nodeId = String(a.rec.value.nodeId);
    if (isNewNode(nodeId)) continue; // handled with its node
    if (!baseNodes.has(nodeId) && !headNodes.has(nodeId)) {
      fail("UNKNOWN_REFERENCE", a.rec.spans.get("/nodeId") ?? a.span, `\`${nodeId.slice(0, 40)}\` is neither a node of this workspace nor written in this document`);
      continue;
    }
    const lines = linesOf(a.rec.value);
    const claim = a.rec.value.claimAttribution as Json | undefined;
    const existing = (base?.anchors ?? []).filter((x) => x.nodeId === nodeId);
    const matches = existing.some(
      (x) =>
        x.sourceId === a.rec.value.sourceId &&
        (lines === null ? x.anchor === null : x.anchor !== null && x.anchor.lineStart === lines.lineStart && x.anchor.lineEnd === lines.lineEnd && x.anchor.quote === lines.quote) &&
        (claim === undefined || sameClaim(x.claimAttribution, claim)),
    );
    if (matches) continue; // baseline anchors that are written are context; baseline anchors that are not written stay (D4)
    if (declared && !baseNodes.has(nodeId)) {
      fail("ID_CREATED_SINCE_BASE", a.rec.spans.get("/nodeId") ?? a.span, `\`${nodeId.slice(0, 40)}\` was created after revision ${declared.seq}; re-export to edit it`, { id: nodeId });
      continue;
    }
    if (declared && !headNodes.has(nodeId)) {
      fail("TARGET_REMOVED_SINCE_BASE", a.rec.spans.get("/nodeId") ?? a.span, `\`${nodeId.slice(0, 40)}\` was removed after revision ${declared.seq}`, { id: nodeId, changedInSeq: removal.get(nodeId) ?? null });
      continue;
    }
    pushAttach(a, nodeId, []);
  }

  // ---- edges
  for (const s of edgeStmts) {
    const v = s.rec.value as Json;
    const id = String(v.id);
    const idSpan = s.rec.spans.get("/id") ?? s.span;
    const inBase = baseEdges.get(id);
    if (inBase) {
      if (inBase.sourceId !== v.sourceId || inBase.targetId !== v.targetId) {
        fail("READABLE_EDIT_UNSUPPORTED", s.rec.spans.get(inBase.sourceId !== v.sourceId ? "/sourceId" : "/targetId") ?? s.span, "an edge's endpoints cannot be changed by editing text; remove the edge in a patch document and add a new one");
        continue;
      }
      if (inBase.type === v.type) continue; // unedited: context only
      if (!headEdges.has(id)) {
        fail("TARGET_REMOVED_SINCE_BASE", idSpan, `edge \`${id.slice(0, 40)}\` was removed after revision ${declared!.seq}`, { id, changedInSeq: removal.get(id) ?? null });
        continue;
      }
      push(s, { kind: "update_edge", edgeId: id, set: { type: v.type }, expect: { type: inBase.type } });
      continue;
    }
    if (declared && headEdges.has(id)) {
      fail("ID_CREATED_SINCE_BASE", idSpan, `edge \`${id.slice(0, 40)}\` was created after revision ${declared.seq}; re-export to edit it`, { id });
      continue;
    }
    const endpoint = (end: "sourceId" | "targetId"): string | null => {
      const ref = String(v[end]);
      if (docNodes.has(ref) && tempOf.has(ref)) return tempOf.get(ref)!;
      if (baseNodes.has(ref) || headNodes.has(ref)) return ref;
      fail("UNKNOWN_REFERENCE", s.rec.spans.get(`/${end}`) ?? s.span, `\`${ref.slice(0, 40)}\` is neither a node of this workspace nor written in this document`);
      return null;
    };
    const source = endpoint("sourceId");
    const target = endpoint("targetId");
    if (source === null || target === null) continue;
    const temp = edgeTempOf.get(id)!;
    const deps = [source, target].map((t) => creator.get(t)).filter((x): x is string => x !== undefined);
    const opId = push(s, { kind: "add_edge", edgeId: temp, sourceId: source, targetId: target, type: v.type, generationType }, [...new Set(deps)]);
    creator.set(temp, opId);
    note("temp_ids", `written ID → temp ID: ${id.slice(0, 40)} → ${temp.slice(0, 40)}`, 1);
  }

  function linesOf(rec: Json): { lineStart: number; lineEnd: number; quote: string } | null {
    return rec.lineStart !== undefined && rec.lineEnd !== undefined && rec.lineStart !== null && rec.lineEnd !== null ? { lineStart: rec.lineStart, lineEnd: rec.lineEnd, quote: rec.quote ?? "" } : null;
  }

  function pushAttach(a: Statement, nodeRef: string, dependsOn: string[]): void {
    const sourceId = String(a.rec.value.sourceId);
    usesSource(sourceId);
    const lines = linesOf(a.rec.value);
    const op: Json = { kind: "attach_source", nodeId: nodeRef, sourceId, anchor: lines };
    if (a.rec.value.claimAttribution !== undefined) op.claimAttribution = guardClaim(a.rec.value.claimAttribution);
    push(a, op, dependsOn);
  }

  function compileEditedNode(s: Statement, v: Json, id: string, was: ExplorationNode): void {
    const set: Json = {};
    const expect: Json = {};
    for (const field of ["type", "title", "body", "domain"] as const) {
      if (v[field] !== undefined && v[field] !== was[field]) {
        set[field] = v[field];
        expect[field] = was[field];
      }
    }
    if (v.confidence !== undefined && v.confidence !== (was.confidence ?? null)) {
      set.confidence = v.confidence;
      expect.confidence = was.confidence ?? null;
    }
    if (v.claimAttribution !== undefined && !sameClaim(was.claimAttribution, v.claimAttribution)) {
      set.claimAttribution = guardClaim(v.claimAttribution);
      expect.claimAttribution = claimNorm(was.claimAttribution);
    }
    if (v.sourceRefs !== undefined && !deepEqual(v.sourceRefs, was.sourceRefs ?? [])) {
      set.sourceRefs = v.sourceRefs;
      expect.sourceRefs = was.sourceRefs ?? [];
      for (const ref of v.sourceRefs as string[]) usesSource(ref);
    }
    const statusEdited = (v.status !== undefined && v.status !== was.status) || (v.stopNote !== undefined && v.stopNote !== (was.stopNote ?? null));
    let frontierOp: Json | null = null;
    if (v.frontier !== undefined) {
      const was5 = frontierKnowledge(was.frontier);
      if (v.frontier === null) {
        if (was5 !== null) frontierOp = { kind: "clear_frontier", nodeId: id, expect: was5 };
      } else {
        const want = { potential: v.frontier.potential ?? null, uncertainty: v.frontier.uncertainty ?? null, nextAction: v.frontier.nextAction ?? null, blockedBy: v.frontier.blockedBy ?? null, reopenCondition: v.frontier.reopenCondition ?? null };
        if (!deepEqual(want, was5)) frontierOp = { kind: "set_frontier", nodeId: id, set: want, expect: was5 };
      }
    }
    const edited = Object.keys(set).length > 0 || statusEdited || frontierOp !== null;
    if (!edited) return; // nothing edited: context only, whatever happened at head since
    if (!headNodes.has(id)) {
      fail("TARGET_REMOVED_SINCE_BASE", s.rec.spans.get("/id") ?? s.span, `\`${id.slice(0, 40)}\` was removed or merged after revision ${declared!.seq}; it cannot be edited (write a new ID to propose it again)`, { id, changedInSeq: removal.get(id) ?? null });
      return;
    }
    if (Object.keys(set).length > 0) push(s, { kind: "update_node", nodeId: id, set, expect });
    if (statusEdited) {
      push(s, { kind: "set_status", nodeId: id, status: v.status ?? was.status, stopNote: v.stopNote !== undefined ? v.stopNote : (was.stopNote ?? null), expect: { status: was.status } });
    }
    if (frontierOp) push(s, frontierOp);
  }

  if (diagnostics.some((d) => d.severity === "error")) return reject(compiledAgainst);

  // ---- sources: new `source` statements, plus the existing records an emitted op cites (#16 compilePatch needs them in `sources`)
  const sources: Json[] = [];
  // deterministic: the same text against the same head is the same artifact (idempotency, ALREADY_PENDING)
  const ts = ctx.head.createdAt;
  for (const s of sourceStmts) {
    const v = s.rec.value as Json;
    const id = String(v.id);
    if (!newSourceIds.has(id)) continue;
    if (typeof v.content !== "string") {
      fail("SCHEMA_INVALID", s.span, `source \`${id.slice(0, 40)}\` needs a \`text\` field`);
      continue;
    }
    sources.push({
      id,
      kind: v.kind,
      origin: v.origin,
      name: v.name,
      content: v.content,
      contentHash: v.contentHash ?? (await contentHashOf(v.content)),
      ...(v.author !== undefined ? { author: v.author } : {}),
      ...(v.publisher !== undefined ? { publisher: v.publisher } : {}),
      ...(v.originalUrl !== undefined ? { originalUrl: v.originalUrl } : {}),
      ...(v.publishedAt !== undefined ? { publishedAt: v.publishedAt } : {}),
      createdAt: ts,
    });
  }
  for (const id of [...citedExisting].sort()) {
    const existing = localSources.get(id)!;
    sources.push({
      id,
      kind: existing.kind,
      origin: existing.origin,
      name: existing.name,
      content: existing.content,
      contentHash: await contentHashOf(existing.content),
      ...(existing.author != null ? { author: existing.author } : {}),
      ...(existing.publisher != null ? { publisher: existing.publisher } : {}),
      ...(existing.originalUrl != null ? { originalUrl: existing.originalUrl } : {}),
      ...(existing.publishedAt != null ? { publishedAt: existing.publishedAt } : {}),
      createdAt: existing.createdAt,
    });
  }
  sources.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (diagnostics.some((d) => d.severity === "error")) return reject(compiledAgainst);

  const patch: Json = {
    format: EGF_FORMAT,
    formatVersion: h.formatVersion ?? DEFAULT_FORMAT_VERSION,
    kind: "patch",
    profile: "knowledge",
    namespace,
    features: [],
    requires: [],
    generator: { ...GENERATOR },
    base: { namespace, seq: compiledAgainst.seq, revisionId: compiledAgainst.revisionId },
    sources,
    operations: operations.map((o) => ({ opId: o.opId, dependsOn: o.dependsOn, op: o.op })),
  };
  patch.contentDigest = await artifactDigest(patch);
  operations.forEach((_, i) => spans.set(`/operations/${i}`, opStatement[i]!.span));
  spans.set("/base", ast.header.spans.get("/revision") ?? ast.openingSpan);
  return {
    patch,
    diagnostics,
    sourceMap: new SourceMap(spans, new Map(operations.map((o, i) => [o.opId, i] as [string, number]))),
    lossReport: [...loss.values()],
    compiledAgainst,
  };
}

export type { ExplorationEdge };
