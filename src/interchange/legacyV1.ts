/**
 * Reader for the legacy `GraphExport` (`version: 1`, no `format`) — spec §4.7. The body is never trusted: every
 * record is rebuilt from known fields and re-validated with the strict EGF record schemas.
 */
import { contentHashOf } from "./canonical";
import { diag, jsonPointer, type Diagnostic, type LossEntry } from "./diagnostics";
import type { InterchangeLimits } from "./limits";
import {
  edgeRecordSchema,
  frontierRecordSchema,
  legacyV1Schema,
  nodeRecordSchema,
  sourceRecordSchema,
  type EdgeRecord,
  type FrontierRecord,
  type NodeRecord,
  type SourceRecord,
} from "./schema";

/** A Snapshot-shaped view of a legacy export: no lineage, no revision, no digest (spec §4.7). */
export interface LegacySnapshot {
  kind: "snapshot";
  namespace: null;
  revision: null;
  scope: null;
  nodes: NodeRecord[];
  edges: EdgeRecord[];
  boundary: [];
  frontiers: FrontierRecord[];
  anchors: [];
  sources: SourceRecord[];
}

/** Keys added by #6 on top of `version: 1`; the v1 reader ignores them and says so (§4.7). */
const ADDITIVE_KEYS = ["sourceMetadataChanges", "graphRevisions", "revisionChanges", "proposalOperations", "proposalReviewLog", "sourceAnchors", "cursors"] as const;

type Row = Record<string, unknown>;
const row = (value: unknown): Row => (typeof value === "object" && value !== null ? (value as Row) : {});

export async function convertLegacyV1(
  doc: Record<string, unknown>,
  limits: InterchangeLimits,
): Promise<{ snapshot: LegacySnapshot | null; diagnostics: Diagnostic[]; lossReport: LossEntry[] }> {
  const diagnostics: Diagnostic[] = [];
  const lossReport: LossEntry[] = [{ code: "legacy_v1_no_revision_history", message: "legacy exports carry no revision history; the artifact has no revision" }];

  const shape = legacyV1Schema.safeParse(doc);
  if (!shape.success) {
    for (const issue of shape.error.issues) diagnostics.push(diag("SCHEMA_INVALID", jsonPointer(issue.path), "not a valid legacy GraphExport v1"));
    return { snapshot: null, diagnostics, lossReport };
  }
  const { nodes: rawNodes, edges: rawEdges, sources: rawSources } = shape.data;
  const over = (field: string, count: number, max: number) => {
    if (count <= max) return false;
    diagnostics.push(diag("LIMIT_EXCEEDED", `/${field}`, `${field} has ${count} entries; the limit is ${max}`));
    return true;
  };
  if (over("nodes", rawNodes.length, limits.nodes) || over("edges", rawEdges.length, limits.edges) || over("sources", rawSources.length, limits.sources)) {
    return { snapshot: null, diagnostics, lossReport };
  }

  const ignored = ADDITIVE_KEYS.filter((key) => doc[key] !== undefined);
  if (ignored.length > 0) lossReport.push({ code: "legacy_v1_additive_keys_ignored", message: `ignored: ${ignored.join(", ")}` });
  const audit = ["revisions", "sessions", "events"].filter((key) => Array.isArray(doc[key]) && (doc[key] as unknown[]).length > 0);
  if (audit.length > 0) lossReport.push({ code: "legacy_v1_audit_not_imported", message: `audit data is only carried by a workspace archive: ${audit.join(", ")}` });

  const nodes: NodeRecord[] = [];
  const frontiers: FrontierRecord[] = [];
  let drafts = 0;
  rawNodes.forEach((raw, i) => {
    const node = row(raw);
    if (node.proposalId !== null && node.proposalId !== undefined) {
      drafts++;
      return;
    }
    const record = {
      id: node.id,
      type: node.type,
      title: node.title,
      body: node.body,
      status: node.status,
      stopNote: node.stopNote ?? null,
      confidence: node.confidence ?? null,
      domain: node.domain,
      sourceRefs: node.sourceRefs ?? [],
      claimAttribution: node.claimAttribution ?? { origin: "unknown", speaker: null, evidence: null },
      attribution: attributionOf(node),
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
    };
    const parsed = nodeRecordSchema.safeParse(record);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) diagnostics.push(diag("SCHEMA_INVALID", `/nodes/${i}${jsonPointer(issue.path)}`, issue.message, { entity: { type: "node", id: String(node.id) } }));
      return;
    }
    nodes.push(parsed.data);
    if (node.frontier) {
      const f = row(node.frontier);
      const frontier = frontierRecordSchema.safeParse({
        nodeId: node.id,
        potential: f.potential ?? null,
        uncertainty: f.uncertainty ?? null,
        nextAction: f.nextAction ?? null,
        blockedBy: f.blockedBy ?? null,
        reopenCondition: f.reopenCondition ?? null,
        lastExploredAt: f.lastExploredAt,
        authorship: f.authorship,
        generationType: f.generationType,
        approvedByHuman: f.approvedByHuman,
      });
      if (frontier.success) frontiers.push(frontier.data);
      else for (const issue of frontier.error.issues) diagnostics.push(diag("SCHEMA_INVALID", `/nodes/${i}/frontier${jsonPointer(issue.path)}`, issue.message));
    }
  });

  const edges: EdgeRecord[] = [];
  rawEdges.forEach((raw, i) => {
    const edge = row(raw);
    if (edge.proposalId !== null && edge.proposalId !== undefined) {
      drafts++;
      return;
    }
    const parsed = edgeRecordSchema.safeParse({
      id: edge.id,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      type: edge.type,
      metadata: {},
      attribution: attributionOf(edge),
      createdAt: edge.createdAt,
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) diagnostics.push(diag("SCHEMA_INVALID", `/edges/${i}${jsonPointer(issue.path)}`, issue.message, { entity: { type: "edge", id: String(edge.id) } }));
      return;
    }
    edges.push(parsed.data);
  });
  if (drafts > 0) lossReport.push({ code: "legacy_v1_draft_rows_dropped", message: "rows that belong to an open proposal are not part of the accepted graph", count: drafts });

  const sources: SourceRecord[] = [];
  for (const [i, raw] of rawSources.entries()) {
    const source = row(raw);
    const content = typeof source.content === "string" ? source.content : "";
    const parsed = sourceRecordSchema.safeParse({
      id: source.id,
      kind: source.kind,
      origin: source.origin ?? "unknown",
      author: source.author ?? null,
      publisher: source.publisher ?? null,
      originalUrl: source.originalUrl ?? null,
      publishedAt: source.publishedAt ?? null,
      name: source.name,
      content,
      contentHash: await contentHashOf(content),
      createdAt: source.createdAt,
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) diagnostics.push(diag("SCHEMA_INVALID", `/sources/${i}${jsonPointer(issue.path)}`, issue.message, { entity: { type: "source", id: String(source.id) } }));
      continue;
    }
    sources.push(parsed.data);
  }

  // The same integrity rules as for a native snapshot.
  const nodeIds = new Set(nodes.map((n) => n.id));
  const sourceIds = new Set(sources.map((s) => s.id));
  const seen = new Set<string>();
  for (const [i, node] of nodes.entries()) {
    if (seen.has(node.id)) diagnostics.push(diag("DUPLICATE_ID", `/nodes/${i}/id`, "duplicate node id", { entity: { type: "node", id: node.id } }));
    seen.add(node.id);
    node.sourceRefs.forEach((ref, j) => {
      if (!sourceIds.has(ref)) diagnostics.push(diag("UNKNOWN_REFERENCE", `/nodes/${i}/sourceRefs/${j}`, "source reference does not resolve inside the export", { entity: { type: "node", id: node.id } }));
    });
  }
  const edgeSeen = new Set<string>();
  for (const [i, edge] of edges.entries()) {
    if (edgeSeen.has(edge.id)) diagnostics.push(diag("DUPLICATE_ID", `/edges/${i}/id`, "duplicate edge id", { entity: { type: "edge", id: edge.id } }));
    edgeSeen.add(edge.id);
    if (!nodeIds.has(edge.sourceId) || !nodeIds.has(edge.targetId)) {
      diagnostics.push(diag("UNKNOWN_REFERENCE", `/edges/${i}`, "edge endpoint does not resolve inside the export", { entity: { type: "edge", id: edge.id } }));
    }
  }

  const failed = diagnostics.some((d) => d.severity === "error");
  return {
    snapshot: failed ? null : { kind: "snapshot", namespace: null, revision: null, scope: null, nodes, edges, boundary: [], frontiers, anchors: [], sources },
    diagnostics,
    lossReport,
  };
}

function attributionOf(entity: Row) {
  const provenance = row(entity.provenance);
  return {
    authorship: entity.authorship,
    generationType: provenance.generationType,
    provenance: entity.provenance,
    approvedByHuman: entity.approvedByHuman,
    approvedAt: entity.approvedAt ?? null,
  };
}
