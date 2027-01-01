import { UnprocessableError, ValidationError, type AttachEvidenceInput, type DecideOperationsInput, type EditOperationInput, type NewPatchOpInput, type NewPatchProposal } from "../src/domain/repository";
import type { SubmitTurnBody } from "../src/conversation/turnService";
import { TURN_INTENTS, TURN_MODES, type TurnFocus } from "../src/conversation/types";
import { MAX_SOURCE_CHARS, type ImportRequest } from "../src/import/importSource";
import type { ProjectionQuery } from "../src/projection/contract";
import { LAYOUT_MODES, type LayoutBatchInput, type LayoutTarget, type NodeLayoutInput, type PlacementQuery, type SpatialChange } from "../src/domain/spatial";
import {
  CLAIM_ORIGINS,
  EDGE_TYPES,
  GENERATION_TYPES,
  LEVELS,
  NODE_STATUSES,
  NODE_TYPES,
  SOURCE_KINDS,
  SOURCE_ORIGINS,
  type ClaimAttribution,
  type EdgeType,
  type FrontierInput,
  type FrontierKnowledge,
  type NewEdge,
  type NewNode,
  type NodePatch,
  type MergeConflictConfirmation,
  type PatchOp,
  type PerspectiveView,
  type SourceAnchor,
  type SourcePatch,
} from "../src/domain/types";

type Json = Record<string, unknown>;

function object(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ValidationError("expected a JSON object");
  return value as Json;
}

function oneOf<T extends string>(options: readonly T[], value: unknown, field: string): T {
  if (typeof value !== "string" || !options.includes(value as T)) {
    throw new ValidationError(`${field} must be one of ${options.join(", ")}`);
  }
  return value as T;
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError(`${field} must be an array`);
  return value;
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new ValidationError(`${field} must be a boolean`);
  return value;
}

function str(value: unknown, field: string): string {
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
  return value;
}

function nullableStr(value: unknown, field: string): string | null {
  return value === null ? null : str(value, field).trim() || null;
}

/** Retry safety depends on the client picking one key per intent, so review and creation calls must send it. */
function requiredKey(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new UnprocessableError("idempotencyKey is required", "IDEMPOTENCY_KEY_REQUIRED");
  return value;
}

/** Optional precondition accepted by every review call; absent keeps the unconditional behaviour. */
export function parseExpectedReviewSeq(body: unknown): { expectedReviewSeq?: number } {
  const value = body === undefined || body === null ? undefined : object(body).expectedReviewSeq;
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError("expectedReviewSeq must be a non-negative integer");
  }
  return { expectedReviewSeq: value };
}

export function parseRefresh(body: unknown, headerKey: string | undefined): { idempotencyKey: string; expectedReviewSeq?: number } {
  return {
    idempotencyKey: requiredKey(body === undefined ? headerKey : (object(body).idempotencyKey ?? headerKey)),
    ...parseExpectedReviewSeq(body),
  };
}

export function parseDiffPart(raw: string | undefined): "proposed" | "pending" | "committed" | "all" {
  return oneOf(["proposed", "pending", "committed", "all"] as const, raw ?? "all", "part");
}

function nullableNum(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ValidationError(`${field} must be a finite number`);
  return value;
}

function parseClaimAttribution(value: unknown): Partial<ClaimAttribution> {
  const o = object(value);
  const result: Partial<ClaimAttribution> = {};
  if (o.origin !== undefined) result.origin = oneOf(CLAIM_ORIGINS, o.origin, "claimAttribution.origin");
  if (o.speaker !== undefined) result.speaker = nullableStr(o.speaker, "claimAttribution.speaker");
  if (o.evidence !== undefined) result.evidence = nullableStr(o.evidence, "claimAttribution.evidence");
  return result;
}

export function parseNewNode(body: unknown): NewNode {
  const o = object(body);
  const parent = o.parent === undefined ? undefined : object(o.parent);
  return {
    type: oneOf(NODE_TYPES, o.type, "type"),
    title: str(o.title, "title"),
    body: o.body === undefined ? undefined : str(o.body, "body"),
    domain: o.domain === undefined ? undefined : str(o.domain, "domain"),
    claimAttribution: o.claimAttribution === undefined ? undefined : parseClaimAttribution(o.claimAttribution),
    x: o.x === undefined ? undefined : nullableNum(o.x, "x"),
    y: o.y === undefined ? undefined : nullableNum(o.y, "y"),
    pinned: o.pinned === undefined ? undefined : o.pinned === true,
    parent: parent && { nodeId: str(parent.nodeId, "parent.nodeId"), edgeType: oneOf(EDGE_TYPES, parent.edgeType, "parent.edgeType") },
  };
}

export function parseNodePatch(body: unknown): NodePatch {
  const o = object(body);
  const patch: NodePatch = {};
  if (o.type !== undefined) patch.type = oneOf(NODE_TYPES, o.type, "type");
  if (o.title !== undefined) patch.title = str(o.title, "title");
  if (o.body !== undefined) patch.body = str(o.body, "body");
  if (o.status !== undefined) patch.status = oneOf(NODE_STATUSES, o.status, "status");
  if (o.stopNote !== undefined) patch.stopNote = nullableStr(o.stopNote, "stopNote");
  if (o.domain !== undefined) patch.domain = str(o.domain, "domain").trim();
  if (o.confidence !== undefined) {
    if (o.confidence !== null && typeof o.confidence !== "number") throw new ValidationError("confidence must be a number");
    patch.confidence = o.confidence;
  }
  if (o.sourceRefs !== undefined) {
    if (!Array.isArray(o.sourceRefs)) throw new ValidationError("sourceRefs must be an array");
    patch.sourceRefs = o.sourceRefs.map((r) => str(r, "sourceRefs[]"));
  }
  if (o.x !== undefined) patch.x = nullableNum(o.x, "x");
  if (o.y !== undefined) patch.y = nullableNum(o.y, "y");
  if (o.pinned !== undefined) {
    if (typeof o.pinned !== "boolean") throw new ValidationError("pinned must be a boolean");
    patch.pinned = o.pinned;
  }
  if (o.claimAttribution !== undefined) {
    const ca = parseClaimAttribution(o.claimAttribution);
    if (ca.origin === undefined) throw new ValidationError("claimAttribution.origin is required");
    patch.claimAttribution = ca;
  }
  if (o.attributionReason !== undefined) patch.attributionReason = boundedText(o.attributionReason, "attributionReason", MAX_REASON);
  if (o.expectedUpdatedAt !== undefined) patch.expectedUpdatedAt = str(o.expectedUpdatedAt, "expectedUpdatedAt");
  if (o.expectedAttribution !== undefined) {
    const expected = object(o.expectedAttribution);
    patch.expectedAttribution = {
      origin: oneOf(CLAIM_ORIGINS, expected.origin, "expectedAttribution.origin"),
      speaker: expected.speaker === undefined ? null : nullableStr(expected.speaker, "expectedAttribution.speaker"),
    };
  }
  return patch;
}

const MAX_REASON = 280;

function boundedText(value: unknown, field: string, max: number): string {
  const text = str(value, field).trim();
  if (text.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return text;
}

function boundedNullable(value: unknown, field: string, max: number): string | null {
  if (value === null) return null;
  return boundedText(value, field, max) || null;
}

/** `YYYY`, `YYYY-MM` or `YYYY-MM-DD` and a real calendar date. */
function publishedAt(value: unknown): string | null {
  if (value === null) return null;
  const text = str(value, "publishedAt").trim();
  if (!text) return null;
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(text);
  if (!match) throw new ValidationError("publishedAt must be YYYY, YYYY-MM or YYYY-MM-DD");
  const [year, month, day] = [Number(match[1]), match[2] ? Number(match[2]) : 1, match[3] ? Number(match[3]) : 1];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || month < 1 || month > 12) {
    throw new ValidationError("publishedAt is not a valid calendar date");
  }
  return text;
}

/** Stored only and never fetched; only web URLs are accepted so it can be rendered as a link safely. */
function originalUrl(value: unknown): string | null {
  if (value === null) return null;
  const text = boundedText(value, "originalUrl", 2048);
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError("originalUrl must be an absolute http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ValidationError("originalUrl must be an http or https URL");
  return text;
}

export function parseSourcePatch(body: unknown): SourcePatch {
  const o = object(body);
  const patch: SourcePatch = {};
  if (o.origin !== undefined) patch.origin = oneOf(SOURCE_ORIGINS, o.origin, "origin");
  if (o.author !== undefined) patch.author = boundedNullable(o.author, "author", 200);
  if (o.publisher !== undefined) patch.publisher = boundedNullable(o.publisher, "publisher", 200);
  if (o.originalUrl !== undefined) patch.originalUrl = originalUrl(o.originalUrl);
  if (o.publishedAt !== undefined) patch.publishedAt = publishedAt(o.publishedAt);
  if (o.reapplyToNodes !== undefined) {
    if (typeof o.reapplyToNodes !== "boolean") throw new ValidationError("reapplyToNodes must be a boolean");
    patch.reapplyToNodes = o.reapplyToNodes;
  }
  if (o.dryRun !== undefined) {
    if (typeof o.dryRun !== "boolean") throw new ValidationError("dryRun must be a boolean");
    patch.dryRun = o.dryRun;
  }
  if (o.reason !== undefined) patch.reason = boundedText(o.reason, "reason", MAX_REASON);
  if (o.expected !== undefined) {
    const e = object(o.expected);
    const seq = (value: unknown, field: string) => {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new ValidationError(`${field} must be a non-negative integer`);
      return value;
    };
    patch.expected = { metadataSeq: seq(e.metadataSeq, "expected.metadataSeq"), ...(e.headSeq === undefined ? {} : { headSeq: seq(e.headSeq, "expected.headSeq") }) };
  }
  const fields = ["origin", "author", "publisher", "originalUrl", "publishedAt"] as const;
  if (!fields.some((f) => patch[f] !== undefined)) throw new ValidationError("provide at least one of origin, author, publisher, originalUrl or publishedAt");
  return patch;
}

export function parseAttachEvidence(body: unknown): AttachEvidenceInput {
  const o = object(body);
  const line = (value: unknown, field: string) => {
    if (typeof value !== "number" || !Number.isInteger(value)) throw new ValidationError(`${field} must be a whole number`);
    return value;
  };
  return {
    sourceId: str(o.sourceId, "sourceId"),
    lineStart: line(o.lineStart, "lineStart"),
    lineEnd: line(o.lineEnd, "lineEnd"),
    quote: str(o.quote, "quote"),
    ...(o.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: str(o.expectedUpdatedAt, "expectedUpdatedAt") }),
  };
}

export function parseNewEdge(body: unknown): NewEdge {
  const o = object(body);
  return { sourceId: str(o.sourceId, "sourceId"), targetId: str(o.targetId, "targetId"), type: oneOf(EDGE_TYPES, o.type, "type") };
}

export function parseEdgeType(body: unknown): EdgeType {
  return oneOf(EDGE_TYPES, object(body).type, "type");
}

export function parseEdgeRetype(body: unknown): { type: EdgeType; expectedType?: EdgeType } {
  const o = object(body);
  return { type: oneOf(EDGE_TYPES, o.type, "type"), ...(o.expectedType === undefined ? {} : { expectedType: oneOf(EDGE_TYPES, o.expectedType, "expectedType") }) };
}

export function parseFrontier(body: unknown): FrontierInput {
  const o = object(body);
  const level = (v: unknown, field: string) => (v === null ? null : oneOf(LEVELS, v, field));
  const input: FrontierInput = {};
  if (o.potential !== undefined) input.potential = level(o.potential, "potential");
  if (o.uncertainty !== undefined) input.uncertainty = level(o.uncertainty, "uncertainty");
  if (o.nextAction !== undefined) input.nextAction = nullableStr(o.nextAction, "nextAction");
  if (o.blockedBy !== undefined) input.blockedBy = nullableStr(o.blockedBy, "blockedBy");
  if (o.reopenCondition !== undefined) input.reopenCondition = nullableStr(o.reopenCondition, "reopenCondition");
  if (o.touch !== undefined) input.touch = o.touch === true;
  return input;
}

export function parseTitle(body: unknown): string {
  const o = object(body);
  return o.title === undefined ? "" : str(o.title, "title");
}

export function parseImport(body: unknown): ImportRequest & { extractor?: "ai" | "structural" } {
  const o = object(body);
  const content = str(o.content, "content");
  if (!content.trim()) throw new ValidationError("content is empty");
  if (content.length > MAX_SOURCE_CHARS) throw new ValidationError(`source is too large (max ${MAX_SOURCE_CHARS} characters)`);
  return {
    kind: oneOf(SOURCE_KINDS, o.kind ?? "text", "kind"),
    origin: o.origin === undefined ? "unknown" : oneOf(SOURCE_ORIGINS, o.origin, "origin"),
    name: o.name === undefined ? "Pasted text" : str(o.name, "name"),
    content,
    domain: o.domain === undefined ? undefined : str(o.domain, "domain"),
    ...(o.attachToNodeId === undefined ? {} : { attachToNodeId: str(o.attachToNodeId, "attachToNodeId") }),
    extractor: o.extractor === undefined ? undefined : oneOf(["ai", "structural"] as const, o.extractor, "extractor"),
  };
}

function parsePerspective(value: unknown, field: string): PerspectiveView {
  const o = object(value);
  return { origin: oneOf(CLAIM_ORIGINS, o.origin, `${field}.origin`), speaker: o.speaker === undefined ? null : nullableStr(o.speaker, `${field}.speaker`) };
}

/** What the user saw before confirming a merge across perspectives; matched exactly on the server. */
export function parseConfirmation(value: unknown, field: string, requireOpId: boolean): MergeConflictConfirmation {
  const o = object(value);
  return {
    fromId: str(o.fromId, `${field}.fromId`),
    intoId: str(o.intoId, `${field}.intoId`),
    ...(requireOpId ? { opId: str(o.opId, `${field}.opId`) } : o.opId !== undefined ? { opId: str(o.opId, `${field}.opId`) } : {}),
    from: parsePerspective(o.from, `${field}.from`),
    into: parsePerspective(o.into, `${field}.into`),
  };
}

/** `confirmMergeConflicts` of a decision-like body, each naming the op it authorizes. */
export function parseConfirmations(body: unknown): { confirmMergeConflicts?: MergeConflictConfirmation[] } {
  if (body === undefined || body === null) return {};
  const raw = object(body).confirmMergeConflicts;
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) throw new ValidationError("confirmMergeConflicts must be an array");
  return { confirmMergeConflicts: raw.map((item: unknown, i: number) => parseConfirmation(item, `confirmMergeConflicts[${i}]`, true)) };
}

export function parseMergeDecision(body: unknown): {
  proposedNodeId: string;
  existingNodeId: string;
  decision: "merge" | "keep";
  confirm?: MergeConflictConfirmation;
} {
  const o = object(body);
  return {
    proposedNodeId: str(o.proposedNodeId, "proposedNodeId"),
    existingNodeId: str(o.existingNodeId, "existingNodeId"),
    decision: oneOf(["merge", "keep"] as const, o.decision, "decision"),
    ...(o.confirm !== undefined && o.confirm !== null ? { confirm: parseConfirmation(o.confirm, "confirm", false) } : {}),
  };
}

export function parseMergeInto(body: unknown): { intoId: string; confirm?: MergeConflictConfirmation; updatedAt?: string; relations?: string; intoUpdatedAt?: string; intoRelations?: string } {
  const o = object(body);
  const opt = (key: string) => (o[key] === undefined ? undefined : str(o[key], key));
  const out: { intoId: string; confirm?: MergeConflictConfirmation; updatedAt?: string; relations?: string; intoUpdatedAt?: string; intoRelations?: string } = { intoId: str(o.intoId, "intoId") };
  if (o.confirm !== undefined && o.confirm !== null) out.confirm = parseConfirmation(o.confirm, "confirm", false);
  const updatedAt = opt("expectedUpdatedAt");
  const relations = opt("expectedRelations");
  const intoUpdatedAt = opt("intoExpectedUpdatedAt");
  const intoRelations = opt("intoExpectedRelations");
  if (updatedAt !== undefined) out.updatedAt = updatedAt;
  if (relations !== undefined) out.relations = relations;
  if (intoUpdatedAt !== undefined) out.intoUpdatedAt = intoUpdatedAt;
  if (intoRelations !== undefined) out.intoRelations = intoRelations;
  return out;
}

export function parseAcceptProposal(body: unknown): string[] | undefined {
  if (body === undefined || body === null) return undefined;
  const o = object(body);
  if (o.nodeIds === undefined) return undefined;
  if (!Array.isArray(o.nodeIds)) throw new ValidationError("nodeIds must be an array");
  return o.nodeIds.map((id) => str(id, "nodeIds[]"));
}

export function parseExplore(body: unknown): { useAi: boolean } {
  if (body === undefined || body === null) return { useAi: false };
  const o = object(body);
  return { useAi: o.useAi === true };
}

export function parseNonNegativeInt(raw: string | undefined, field: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new UnprocessableError(`${field} must be a non-negative integer`, "INVALID_REVISION");
  }
  return Number.parseInt(raw, 10);
}

export function parseDiffFrom(raw: string | undefined): number | "baseline" | "last_seen" {
  if (raw === undefined || raw === "baseline") return "baseline";
  if (raw === "last_seen") return "last_seen";
  return parseNonNegativeInt(raw, "from");
}

export function parseDiffTo(raw: string | undefined): number | "head" {
  if (raw === undefined || raw === "head") return "head";
  return parseNonNegativeInt(raw, "to");
}

export function parseAckCursor(body: unknown): { revisionSeq: number } {
  const o = object(body);
  if (typeof o.revisionSeq !== "number" || !Number.isInteger(o.revisionSeq) || o.revisionSeq < 0) {
    throw new UnprocessableError("revisionSeq must be a non-negative integer", "INVALID_CURSOR");
  }
  return { revisionSeq: o.revisionSeq };
}

function parseAnchor(value: unknown): SourceAnchor | null {
  if (value === null || value === undefined) return null;
  const o = object(value);
  if (typeof o.lineStart !== "number" || typeof o.lineEnd !== "number" || typeof o.quote !== "string") {
    throw new ValidationError("anchor must have lineStart, lineEnd, quote");
  }
  return { lineStart: Math.trunc(o.lineStart), lineEnd: Math.trunc(o.lineEnd), quote: o.quote };
}

function parseFrontierKnowledge(value: unknown): FrontierKnowledge {
  const o = object(value);
  const level = (v: unknown, field: string) => (v === null || v === undefined ? null : oneOf(LEVELS, v, field));
  return {
    potential: level(o.potential, "potential"),
    uncertainty: level(o.uncertainty, "uncertainty"),
    nextAction: o.nextAction === undefined ? null : nullableStr(o.nextAction, "nextAction"),
    blockedBy: o.blockedBy === undefined ? null : nullableStr(o.blockedBy, "blockedBy"),
    reopenCondition: o.reopenCondition === undefined ? null : nullableStr(o.reopenCondition, "reopenCondition"),
  };
}

export function parsePatchOpInput(raw: unknown): NewPatchOpInput {
  const o = object(raw);
  const kind = str(o.kind, "op.kind");
  const opId = o.opId === undefined ? undefined : str(o.opId, "op.opId");
  const dependsOn =
    o.dependsOn === undefined
      ? undefined
      : Array.isArray(o.dependsOn)
        ? o.dependsOn.map((d) => str(d, "dependsOn[]"))
        : (() => {
            throw new ValidationError("dependsOn must be an array");
          })();

  switch (kind) {
    case "add_node": {
      const n = object(o.node);
      return {
        opId,
        kind: "add_node",
        dependsOn,
        node: {
          id: n.id === undefined ? undefined : str(n.id, "node.id"),
          type: oneOf(NODE_TYPES, n.type, "node.type"),
          title: str(n.title, "node.title"),
          body: n.body === undefined ? undefined : str(n.body, "node.body"),
          domain: n.domain === undefined ? undefined : str(n.domain, "node.domain"),
          confidence: n.confidence === undefined ? undefined : nullableNum(n.confidence, "node.confidence"),
          status: n.status === undefined ? undefined : oneOf(NODE_STATUSES, n.status, "node.status"),
          stopNote: n.stopNote === undefined ? undefined : nullableStr(n.stopNote, "node.stopNote"),
          generationType: n.generationType === undefined ? undefined : oneOf(GENERATION_TYPES, n.generationType, "node.generationType"),
          anchor: parseAnchor(n.anchor),
          claimAttribution: n.claimAttribution === undefined ? undefined : parseClaimAttribution(n.claimAttribution),
          frontier: n.frontier === undefined || n.frontier === null ? null : parseFrontierKnowledge(n.frontier),
          x: n.x === undefined ? undefined : nullableNum(n.x, "node.x"),
          y: n.y === undefined ? undefined : nullableNum(n.y, "node.y"),
        },
      };
    }
    case "add_edge": {
      const e = object(o.edge);
      return {
        opId,
        kind: "add_edge",
        dependsOn,
        edge: {
          id: e.id === undefined ? undefined : str(e.id, "edge.id"),
          sourceId: str(e.sourceId, "edge.sourceId"),
          targetId: str(e.targetId, "edge.targetId"),
          type: oneOf(EDGE_TYPES, e.type, "edge.type"),
          generationType: e.generationType === undefined ? undefined : oneOf(GENERATION_TYPES, e.generationType, "edge.generationType"),
        },
      };
    }
    case "update_node":
      return {
        opId,
        kind: "update_node",
        dependsOn,
        nodeId: str(o.nodeId, "nodeId"),
        set: object(o.set),
        expect: o.expect === undefined ? undefined : object(o.expect),
      };
    case "remove_node":
      return {
        opId,
        kind: "remove_node",
        dependsOn,
        nodeId: str(o.nodeId, "nodeId"),
        expect: o.expect === undefined ? undefined : object(o.expect),
      };
    case "update_edge": {
      const setObj = object(o.set);
      const expectObj = o.expect === undefined ? undefined : object(o.expect);
      return {
        opId,
        kind: "update_edge",
        dependsOn,
        edgeId: str(o.edgeId, "edgeId"),
        set: { type: oneOf(EDGE_TYPES, setObj.type, "set.type") },
        expect: expectObj ? { type: oneOf(EDGE_TYPES, expectObj.type, "expect.type") } : undefined,
      };
    }
    case "remove_edge": {
      const expectObj = o.expect === undefined ? undefined : object(o.expect);
      return {
        opId,
        kind: "remove_edge",
        dependsOn,
        edgeId: str(o.edgeId, "edgeId"),
        expect: expectObj ? { type: oneOf(EDGE_TYPES, expectObj.type, "expect.type") } : undefined,
      };
    }
    case "merge_nodes":
      return {
        opId,
        kind: "merge_nodes",
        dependsOn,
        fromId: str(o.fromId, "fromId"),
        intoId: str(o.intoId, "intoId"),
      };
    case "attach_source":
      return {
        opId,
        kind: "attach_source",
        dependsOn,
        nodeId: str(o.nodeId, "nodeId"),
        sourceId: o.sourceId === undefined ? undefined : str(o.sourceId, "sourceId"),
        anchor: parseAnchor(o.anchor),
        claimAttribution: o.claimAttribution === undefined ? undefined : parseClaimAttribution(o.claimAttribution),
      };
    case "set_frontier":
      return {
        opId,
        kind: "set_frontier",
        dependsOn,
        nodeId: str(o.nodeId, "nodeId"),
        set: parseFrontierKnowledge(o.set),
        expect: o.expect === undefined ? undefined : o.expect === null ? null : parseFrontierKnowledge(o.expect),
      };
    case "clear_frontier":
      return {
        opId,
        kind: "clear_frontier",
        dependsOn,
        nodeId: str(o.nodeId, "nodeId"),
        expect: o.expect === undefined ? undefined : parseFrontierKnowledge(o.expect),
      };
    case "set_status": {
      const expectObj = o.expect === undefined ? undefined : object(o.expect);
      return {
        opId,
        kind: "set_status",
        dependsOn,
        nodeId: str(o.nodeId, "nodeId"),
        status: oneOf(NODE_STATUSES, o.status, "status"),
        stopNote: o.stopNote === undefined ? null : nullableStr(o.stopNote, "stopNote"),
        expect: expectObj ? { status: oneOf(NODE_STATUSES, expectObj.status, "expect.status") } : undefined,
      };
    }
    default:
      throw new ValidationError(`unknown patch operation kind: ${kind}`);
  }
}

function baseSeq(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new ValidationError("base must be a non-negative integer");
  return value;
}

export function parsePatchProposal(body: unknown): NewPatchProposal {
  const o = object(body);
  if (!Array.isArray(o.operations)) throw new ValidationError("operations must be an array");
  const operations = o.operations.map(parsePatchOpInput);
  let source: NewPatchProposal["source"];
  if (o.source !== undefined) {
    const s = object(o.source);
    source = {
      kind: oneOf(SOURCE_KINDS, s.kind ?? "text", "source.kind"),
      origin: s.origin === undefined ? "unknown" : oneOf(SOURCE_ORIGINS, s.origin, "source.origin"),
      name: s.name === undefined ? "Patch" : str(s.name, "source.name"),
      content: str(s.content, "source.content"),
    };
  }
  return {
    source,
    sourceId: o.sourceId === undefined ? undefined : str(o.sourceId, "sourceId"),
    domain: o.domain === undefined ? undefined : str(o.domain, "domain"),
    inputKind: o.inputKind === undefined ? undefined : oneOf(["import", "explore_next", "patch"] as const, o.inputKind, "inputKind"),
    producingClaimOrigin: o.producingClaimOrigin === undefined ? undefined : oneOf(CLAIM_ORIGINS, o.producingClaimOrigin, "producingClaimOrigin"),
    producingSpeaker: o.producingSpeaker === undefined ? undefined : nullableStr(o.producingSpeaker, "producingSpeaker"),
    base: o.base === undefined ? undefined : baseSeq(o.base),
    operations,
    idempotencyKey: requiredKey(o.idempotencyKey),
  };
}

export function parseDecideOperations(body: unknown): DecideOperationsInput {
  const o = object(body);
  let accept: string[] | "all" | undefined;
  if (o.accept === "all") {
    accept = "all";
  } else if (o.accept !== undefined) {
    if (!Array.isArray(o.accept)) throw new ValidationError("accept must be 'all' or an array of opIds");
    accept = o.accept.map((id) => str(id, "accept[]"));
  }
  let reject: string[] | undefined;
  if (o.reject !== undefined) {
    if (!Array.isArray(o.reject)) throw new ValidationError("reject must be an array of opIds");
    reject = o.reject.map((id) => str(id, "reject[]"));
  }
  return {
    accept,
    reject,
    includeDependencies: o.includeDependencies === true,
    idempotencyKey: requiredKey(o.idempotencyKey),
    ...parseExpectedReviewSeq(o),
    reason: o.reason === undefined ? undefined : str(o.reason, "reason"),
    ...parseConfirmations(o),
  };
}

export function parseEditOperation(body: unknown): EditOperationInput {
  const o = object(body);
  const res: EditOperationInput = {};
  if (o.op !== undefined) res.op = object(o.op) as Partial<PatchOp>;
  if (o.node !== undefined) {
    const n = object(o.node);
    const nodePatch: NonNullable<EditOperationInput["node"]> = {};
    if (n.type !== undefined) nodePatch.type = oneOf(NODE_TYPES, n.type, "node.type");
    if (n.title !== undefined) nodePatch.title = str(n.title, "node.title");
    if (n.body !== undefined) nodePatch.body = str(n.body, "node.body");
    if (n.status !== undefined) nodePatch.status = oneOf(NODE_STATUSES, n.status, "node.status");
    if (n.stopNote !== undefined) nodePatch.stopNote = nullableStr(n.stopNote, "node.stopNote");
    if (n.confidence !== undefined) nodePatch.confidence = nullableNum(n.confidence, "node.confidence");
    if (n.domain !== undefined) nodePatch.domain = str(n.domain, "node.domain");
    if (n.claimAttribution !== undefined) {
      const ca = parseClaimAttribution(n.claimAttribution);
      nodePatch.claimAttribution = { origin: ca.origin ?? "unknown", speaker: ca.speaker ?? null, evidence: ca.evidence ?? null };
    }
    res.node = nodePatch;
  }
  if (o.edge !== undefined) {
    const e = object(o.edge);
    res.edge = {
      ...(e.type === undefined ? {} : { type: oneOf(EDGE_TYPES, e.type, "edge.type") }),
      ...(e.sourceId === undefined ? {} : { sourceId: str(e.sourceId, "edge.sourceId") }),
      ...(e.targetId === undefined ? {} : { targetId: str(e.targetId, "edge.targetId") }),
    };
  }
  res.idempotencyKey = requiredKey(o.idempotencyKey);
  Object.assign(res, parseExpectedReviewSeq(o));
  return res;
}

const TURN_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

/** `POST /api/conversation/turns` (§8). Size limits are enforced by the service so they can return per-item reasons. */
export function parseSubmitTurn(body: unknown): SubmitTurnBody {
  const o = object(body);
  const clientTurnId = str(o.clientTurnId, "clientTurnId");
  if (!TURN_ID_RE.test(clientTurnId)) throw new ValidationError("clientTurnId must be 8-128 characters of letters, digits and _ . : -");
  const intent = oneOf(TURN_INTENTS, o.intent, "intent");
  const mode = oneOf(TURN_MODES, o.mode, "mode");
  const text = o.text === undefined ? undefined : str(o.text, "text");
  const textOrigin = o.textOrigin === undefined ? undefined : oneOf(SOURCE_ORIGINS, o.textOrigin, "textOrigin");
  const attachments = o.attachments === undefined ? undefined : list(o.attachments, "attachments").map((raw, i) => {
    const a = object(raw);
    return {
      name: str(a.name, `attachments[${i}].name`),
      content: str(a.content, `attachments[${i}].content`),
      ...(a.origin === undefined ? {} : { origin: oneOf(SOURCE_ORIGINS, a.origin, `attachments[${i}].origin`) }),
      ...(a.kind === undefined ? {} : { kind: oneOf(SOURCE_KINDS, a.kind, `attachments[${i}].kind`) }),
    };
  });
  const unsupported = o.unsupported === undefined ? undefined : list(o.unsupported, "unsupported").map((raw, i) => {
    const u = object(raw);
    return { name: str(u.name, `unsupported[${i}].name`), ...(u.reason === undefined ? {} : { reason: str(u.reason, `unsupported[${i}].reason`) }) };
  });
  let focus: TurnFocus | undefined;
  if (o.focus !== undefined) {
    const f = object(o.focus);
    focus = {
      ...(f.nodeIds === undefined ? {} : { nodeIds: list(f.nodeIds, "focus.nodeIds").map((id, i) => str(id, `focus.nodeIds[${i}]`)) }),
      ...(f.domain === undefined ? {} : { domain: str(f.domain, "focus.domain") }),
    };
  }
  return {
    clientTurnId,
    intent,
    mode,
    ...(text === undefined ? {} : { text }),
    ...(textOrigin === undefined ? {} : { textOrigin }),
    ...(attachments === undefined ? {} : { attachments }),
    ...(unsupported === undefined ? {} : { unsupported }),
    ...(focus === undefined ? {} : { focus }),
    ...(o.includeDrafts === undefined ? {} : { includeDrafts: bool(o.includeDrafts, "includeDrafts") }),
    ...(o.refinesProposalId === undefined ? {} : { refinesProposalId: str(o.refinesProposalId, "refinesProposalId") }),
    ...(o.copyFromTurnId === undefined ? {} : { copyFromTurnId: str(o.copyFromTurnId, "copyFromTurnId") }),
  };
}

export function parseRetryTurn(body: unknown): { attempt: number } {
  const attempt = object(body).attempt;
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) throw new ValidationError("attempt must be a positive integer");
  return { attempt };
}

function finite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ValidationError(`${field} must be a finite number`);
  return value;
}

function positive(value: unknown, field: string): number {
  const n = finite(value, field);
  if (n <= 0) throw new ValidationError(`${field} must be greater than zero`);
  return n;
}

/** Required but nullable: an unplaced node is expected as `null`, never as an omitted field. */
function expectCoordinate(o: Json, field: string): number | null {
  if (!(field in o)) throw new ValidationError(`${field} is required (use null for an unplaced node)`);
  return o[field] === null ? null : finite(o[field], field);
}

const FORBIDDEN_LAYOUT_FIELDS = ["pinned", "respectPins"] as const;

/** `PATCH /api/layout` body (§8.1). Automatic layout cannot name pins at all, so any such field is rejected. */
export function parseLayoutBatch(body: unknown): LayoutBatchInput {
  const o = object(body);
  for (const field of FORBIDDEN_LAYOUT_FIELDS) {
    if (field in o) throw new ValidationError(`${field} is not accepted: automatic layout never reads or writes pins`);
  }
  if (!Array.isArray(o.targets) || o.targets.length === 0) throw new ValidationError("targets must be a non-empty array");
  const seen = new Set<string>();
  const targets = o.targets.map((raw, i): LayoutTarget => {
    const t = object(raw);
    for (const field of FORBIDDEN_LAYOUT_FIELDS) {
      if (field in t) throw new ValidationError(`targets[${i}].${field} is not accepted: automatic layout never reads or writes pins`);
    }
    const id = str(t.id, `targets[${i}].id`);
    if (seen.has(id)) throw new ValidationError(`targets[${i}].id is duplicated`);
    seen.add(id);
    return {
      id,
      x: finite(t.x, `targets[${i}].x`),
      y: finite(t.y, `targets[${i}].y`),
      width: positive(t.width, `targets[${i}].width`),
      height: positive(t.height, `targets[${i}].height`),
      expectX: expectCoordinate(t, "expectX"),
      expectY: expectCoordinate(t, "expectY"),
    };
  });
  if ((o.envelopes !== undefined && !Array.isArray(o.envelopes))) throw new ValidationError("envelopes must be an array");
  const envelopes = ((o.envelopes as unknown[] | undefined) ?? []).map((raw, i) => {
    const e = object(raw);
    for (const field of ["x", "y", ...FORBIDDEN_LAYOUT_FIELDS]) {
      if (field in e) throw new ValidationError(`envelopes[${i}].${field} is not accepted: an envelope fill never moves or pins a card`);
    }
    const id = str(e.id, `envelopes[${i}].id`);
    if (seen.has(id)) throw new ValidationError(`envelopes[${i}].id is duplicated`);
    seen.add(id);
    return { id, width: positive(e.width, `envelopes[${i}].width`), height: positive(e.height, `envelopes[${i}].height`) };
  });
  return {
    viewId: str(o.viewId, "viewId"),
    snapshotToken: str(o.snapshotToken, "snapshotToken"),
    mode: oneOf(LAYOUT_MODES, o.mode, "mode"),
    targets,
    envelopes,
  };
}

/** `PATCH /api/nodes/:id/layout` body: a deliberate drag, pin or unpin with its required expectation. */
export function parseNodeLayout(body: unknown): NodeLayoutInput {
  const o = object(body);
  const change: SpatialChange = {};
  if ((o.x === undefined) !== (o.y === undefined)) throw new ValidationError("x and y must be provided together");
  if (o.x !== undefined) {
    change.x = finite(o.x, "x");
    change.y = finite(o.y, "y");
  }
  if (o.pinned !== undefined) {
    if (typeof o.pinned !== "boolean") throw new ValidationError("pinned must be a boolean");
    change.pinned = o.pinned;
  }
  if (change.x === undefined && change.pinned === undefined) throw new ValidationError("nothing to change: provide x and y, or pinned");
  if (o.expect === undefined || o.expect === null) throw new ValidationError("expect is required on this route");
  const e = object(o.expect);
  if (typeof e.pinned !== "boolean") throw new ValidationError("expect.pinned must be a boolean");
  const x = expectCoordinate(e, "x");
  const y = expectCoordinate(e, "y");
  if ((x === null) !== (y === null)) throw new ValidationError("expect.x and expect.y must both be numbers or both null");
  return { change, expect: { x, y, pinned: e.pinned } };
}

export function parsePlacementQuery(query: { viewId?: string; proposalId?: string; cursor?: string; limit?: string }): PlacementQuery {
  return {
    viewId: query.viewId ?? "hybrid-map",
    ...(query.proposalId ? { proposalId: query.proposalId } : {}),
    ...(query.cursor ? { cursor: query.cursor } : {}),
    ...(query.limit !== undefined ? { limit: parseNonNegativeInt(query.limit, "limit") } : {}),
  };
}

const PROJECTION_SCOPES = ["overview", "neighborhood", "detail", "changes"] as const;
const PROJECTION_MODES = ["before", "diff", "after"] as const;
const PROJECTION_PARTS = ["proposed", "pending", "committed"] as const;
const DETAIL_SECTIONS = ["body", "edges", "evidence"] as const;
const DIFF_KINDS = ["added", "changed", "removed", "merged"] as const;
const CHANGE_ENTITY_TYPES = ["node", "edge", "frontier", "anchor"] as const;

function optionalOneOf<T extends string>(raw: string | undefined, allowed: readonly T[], field: string): T | undefined {
  if (raw === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(raw)) throw new ValidationError(`${field} must be one of ${allowed.join(", ")}`);
  return raw as T;
}

function listOf<T extends string>(raw: string | undefined, allowed: readonly T[], field: string): T[] | undefined {
  if (raw === undefined || raw === "") return undefined;
  return raw.split(",").map((part) => optionalOneOf(part.trim(), allowed, field)!);
}

function intQuery(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new ValidationError(`${field} must be a non-negative integer`);
  return Number.parseInt(raw, 10);
}

/** Query of `GET /api/workspaces/:workspaceId/projection` (#8 spec §8.4). Unknown parameters are ignored. */
export function parseProjectionQuery(workspaceId: string, query: Record<string, string | undefined>): ProjectionQuery {
  const scope = optionalOneOf(query.scope, PROJECTION_SCOPES, "scope");
  if (!scope) throw new ValidationError(`scope is required (${PROJECTION_SCOPES.join(", ")})`);
  const revisionRaw = query.revision;
  const revision = revisionRaw === undefined || revisionRaw === "head" ? (revisionRaw as "head" | undefined) : intQuery(revisionRaw, "revision");
  const layer = optionalOneOf(query.layer, ["all", "accepted", "pending"] as const, "layer");
  const focus = query.focus === "" ? undefined : query.focus;
  if ((scope === "neighborhood" || scope === "detail") && focus === undefined) throw new ValidationError(`focus is required for the ${scope} scope`);
  const limit = intQuery(query.limit, "limit");
  if (limit !== undefined && limit < 1) throw new ValidationError("limit must be at least 1");
  const depth = intQuery(query.depth, "depth");
  if (depth !== undefined && (depth < 1 || depth > 2)) throw new ValidationError("depth must be 1 or 2");
  return {
    workspaceId,
    ...(revision === undefined ? {} : { revision }),
    ...(query.compare ? { compare: query.compare } : {}),
    ...(query.from === undefined ? {} : { from: intQuery(query.from, "from") }),
    ...(query.to === undefined ? {} : { to: intQuery(query.to, "to") }),
    ...(layer ? { layer } : {}),
    ...(query.part ? { part: optionalOneOf(query.part, PROJECTION_PARTS, "part") } : {}),
    ...(query.segment === undefined ? {} : { segment: intQuery(query.segment, "segment") }),
    ...(query.mode ? { mode: optionalOneOf(query.mode, PROJECTION_MODES, "mode") } : {}),
    scope,
    ...(focus ? { focus } : {}),
    ...(depth === undefined ? {} : { depth }),
    ...(query.group === undefined ? {} : { group: query.group }),
    ...(query.domain === undefined ? {} : { domain: query.domain }),
    ...(query.nodeTypes ? { nodeTypes: listOf(query.nodeTypes, NODE_TYPES, "nodeTypes") } : {}),
    ...(query.changeKinds ? { changeKinds: listOf(query.changeKinds, DIFF_KINDS, "changeKinds") } : {}),
    ...(query.changeEntityTypes ? { changeEntityTypes: listOf(query.changeEntityTypes, CHANGE_ENTITY_TYPES, "changeEntityTypes") } : {}),
    ...(query.section ? { section: optionalOneOf(query.section, DETAIL_SECTIONS, "section") } : {}),
    ...(limit === undefined ? {} : { limit }),
    ...(query.cursor ? { cursor: query.cursor } : {}),
  } as ProjectionQuery;
}
