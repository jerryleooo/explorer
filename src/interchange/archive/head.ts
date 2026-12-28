/**
 * The accepted head of a validated archive, as a Snapshot (spec §7.4): only accepted rows (no proposal), the sources they
 * cite and the frontier state. History, drafts and the review log are NOT carried (no fabricated history); the loss report
 * says so. The result goes through the ordinary Snapshot compile, so an archive import is exactly a Snapshot import.
 */
import type { ExplorationEdge, ExplorationNode, NodeSourceAnchor, Source } from "../../domain/types";
import { toEdge, toNode, toNodeSourceAnchor, toSource, type EdgeRow, type NodeRow, type NodeSourceAnchorRow, type SourceRow } from "../../storage/sqlHelpers";
import type { LossEntry } from "../diagnostics";
import { buildSnapshot } from "../snapshot";
import type { Snapshot } from "../schema";
import { recordToRow, specFor, type ArchiveRecord, type Row } from "./codec";
import type { ArchiveManifest } from "./manifest";

type Parsed = { records: Map<string, ArchiveRecord[]>; contents: Map<string, string> };

const rowsOf = (parsed: Parsed, record: string): Row[] => {
  const spec = specFor(record);
  return (parsed.records.get(record) ?? []).map((r) => recordToRow(spec, r));
};

export async function archiveHeadSnapshot(parsed: Parsed, manifest: ArchiveManifest): Promise<{ snapshot: Snapshot; lossReport: LossEntry[] }> {
  const frontiers = new Map(rowsOf(parsed, "frontier").map((r) => [String(r.node_id), r]));
  const nodes: ExplorationNode[] = rowsOf(parsed, "node")
    .filter((r) => r.proposal_id === null)
    .map((r) => {
      const f = frontiers.get(String(r.id));
      return toNode({
        ...r,
        f_node_id: f ? String(f.node_id) : null,
        potential: (f?.potential as string | null) ?? null,
        uncertainty: (f?.uncertainty as string | null) ?? null,
        next_action: (f?.next_action as string | null) ?? null,
        blocked_by: (f?.blocked_by as string | null) ?? null,
        reopen_condition: (f?.reopen_condition as string | null) ?? null,
        last_explored_at: (f?.last_explored_at as string | null) ?? null,
        f_authorship: (f?.authorship as string | null) ?? null,
        f_generation_type: (f?.generation_type as string | null) ?? null,
        f_approved: f ? Number(f.approved_by_human) : null,
      } as unknown as NodeRow);
    });
  const ids = new Set(nodes.map((n) => n.id));
  const edges: ExplorationEdge[] = rowsOf(parsed, "edge")
    .filter((r) => r.proposal_id === null)
    .map((r) => toEdge(r as unknown as EdgeRow))
    .filter((e) => ids.has(e.sourceId) && ids.has(e.targetId));
  const anchors: NodeSourceAnchor[] = rowsOf(parsed, "anchor")
    .filter((r) => r.proposal_id === null && ids.has(String(r.node_id)))
    .map((r) => toNodeSourceAnchor(r as unknown as NodeSourceAnchorRow));
  const sourceSpec = specFor("source");
  const sources: Source[] = (parsed.records.get("source") ?? []).map((rec) => {
    const row = recordToRow(sourceSpec, rec);
    return toSource({ ...row, content: parsed.contents.get(String(rec.contentDigest)) ?? "" } as unknown as SourceRow);
  });
  const placements = new Map(nodes.map((n) => [n.id, { x: n.x, y: n.y, pinned: n.pinned }]));
  const snapshot = await buildSnapshot({
    namespace: manifest.head.namespace,
    revision: { seq: manifest.head.seq, revisionId: manifest.head.revisionId, historyComplete: manifest.baseline.historyComplete },
    graph: { nodes, edges },
    anchors,
    sources,
    sourceMetadata: { mode: "fixed", revision: 0, sourceMetadataCutoff: {}, sources: sources.map((s) => ({ id: s.id, origin: s.origin, author: s.author ?? null, publisher: s.publisher ?? null, originalUrl: s.originalUrl ?? null, publishedAt: s.publishedAt ?? null })) },
    layout: "live",
    livePlacements: placements,
    deterministic: true,
  });
  const lossReport: LossEntry[] = [
    { code: "history_not_merged", message: "the archive's revision history is not merged; only its accepted head is imported" },
    { code: "drafts_not_merged", message: "open proposals, drafts and the review log in the archive are not imported" },
  ];
  return { snapshot, lossReport };
}
