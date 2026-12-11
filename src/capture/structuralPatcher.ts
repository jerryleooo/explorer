import type { SourceAnchor } from "../domain/types";
import type { ProducerEdge, ProducerNode, ProducerOutput } from "../conversation/patchFromOutput";
import type { StructuralSource } from "../conversation/structuralPatcher";
import { StructuralPatcher } from "../conversation/structuralPatcher";
import type { ValidationNote } from "../conversation/types";
import { quoteLines, renderCapture, type RenderedCapture } from "./render";
import type { CaptureEnvelope, CaptureItem, ItemKind } from "./schema";

const NODE_FOR: Record<ItemKind, ProducerNode["type"]> = {
  question: "question",
  hypothesis: "hypothesis",
  finding: "finding",
  evidence: "evidence",
  decision: "finding",
  unresolved: "question",
};

/** The body of a compiled claim: what the agent wrote, plus the parts the node model has no field for, as plain text. */
function bodyOf(item: CaptureItem): string {
  const parts: string[] = [];
  const body = (item.body ?? "").trim();
  parts.push(item.kind === "decision" ? `Decision: ${body || item.title}` : body);
  const f = item.frontier;
  if (f?.blockedBy) parts.push(`Blocked by: ${f.blockedBy}`);
  if (f?.reopenCondition) parts.push(`Reopen when: ${f.reopenCondition}`);
  const refs = (item.references ?? []).map((r) => [r.label, r.url, r.citation].filter((p) => !!p?.trim()).join(" — ")).filter(Boolean);
  if (refs.length) parts.push(`References:\n${refs.map((r) => `- ${r}`).join("\n")}`);
  return parts.filter(Boolean).join("\n\n");
}

/**
 * The no-model producer for a typed capture (#42 §7.2): items become claims, relations become edges, and nothing else.
 * Attribution is the item's own origin after the validator's downgrading; it is never inferred from the rendering.
 */
export class CaptureStructuralPatcher {
  private readonly fallback = new StructuralPatcher();
  readonly rendered: RenderedCapture;
  readonly notes: ValidationNote[] = [];

  /** `validationNotes` are the ones the validator raised on admission; they travel with the proposal into Changes. */
  constructor(private readonly envelope: CaptureEnvelope, private readonly validationNotes: readonly ValidationNote[] = []) {
    this.rendered = renderCapture(envelope);
  }

  async produce(sources: readonly StructuralSource[], domainHint: string, existingNodeIds: ReadonlySet<string>): Promise<ProducerOutput> {
    const source = sources[0]!;
    const items = this.envelope.items ?? [];
    if (items.length === 0) {
      // Markdown-only capture: the same structural import as pasted text, with source origin `unknown` (#3).
      return { ...(await this.fallback.produce(sources, domainHint, existingNodeIds)), notes: [...this.validationNotes] };
    }
    const key = (id: string) => `${source.id}:${id}`;
    const nodes: ProducerNode[] = [];
    const edges: ProducerEdge[] = [];
    for (const item of items) {
      const own = this.rendered.itemLines.get(item.id);
      let anchor: SourceAnchor | null = own ? { lineStart: own.lineStart, lineEnd: own.lineEnd, quote: "" } : null;
      for (const a of item.anchors ?? []) {
        const lines = quoteLines(this.envelope, this.rendered, a.excerptId, a.quote);
        if (lines) {
          anchor = { ...lines, quote: "" };
          break;
        }
      }
      if (item.frontier && item.kind !== "unresolved") {
        this.notes.push({ code: "FRONTIER_IGNORED", nodeId: item.id, message: `The next-step details on "${item.title}" were not turned into a frontier: only an unresolved item gets one.` });
      }
      const frontier =
        item.kind === "unresolved"
          ? { nextAction: item.frontier?.nextAction?.trim() || null, potential: null, uncertainty: item.frontier?.uncertainty ?? null }
          : null;
      nodes.push({
        key: key(item.id),
        sourceId: source.id,
        type: NODE_FOR[item.kind],
        title: item.title.trim().slice(0, 200),
        body: bodyOf(item),
        generationType: "import",
        confidence: item.confidence ?? null,
        anchor,
        claimAttribution: { origin: item.origin, speaker: item.speaker?.trim() || null, evidence: null },
        frontier,
        ...(item.status ? { status: item.status } : {}),
      });
      for (const r of item.relations ?? []) edges.push({ source: key(item.id), target: key(r.to), type: r.type, generationType: "import" });
    }
    return { domain: domainHint || this.envelope.scope?.topics?.[0]?.trim() || "", nodes, edges, mergeCandidates: [], notes: [...this.validationNotes, ...this.notes] };
  }
}
