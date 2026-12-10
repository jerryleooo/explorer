import type { ExtractorInfo, SourceKind, SourceOrigin } from "../domain/types";
import { sanitizeExtraction } from "../import/extraction";
import { HeuristicExtractor } from "../import/heuristicExtractor";
import type { ProducerOutput, ProducerNode } from "./patchFromOutput";

export interface StructuralSource {
  id: string;
  name: string;
  kind: SourceKind;
  origin: SourceOrigin;
  content: string;
}

export const STRUCTURAL_INFO: ExtractorInfo = { capabilityId: "structural-import", capabilityVersion: "1" };

/**
 * The no-AI producer (§4.1 step 3). It wraps the existing line-prefix extractor and emits only additions and links;
 * it never proposes semantic updates, and the turn summary says so. Retrieval is not used, so it reads no graph.
 */
export class StructuralPatcher {
  readonly info = STRUCTURAL_INFO;
  private readonly extractor = new HeuristicExtractor();

  async produce(sources: readonly StructuralSource[], domainHint: string, existingNodeIds: ReadonlySet<string>): Promise<ProducerOutput> {
    const nodes: ProducerNode[] = [];
    const output: ProducerOutput = { domain: domainHint, nodes, edges: [], mergeCandidates: [] };
    for (const source of sources) {
      const raw = await this.extractor.extract({
        source: { kind: source.kind, origin: source.origin, name: source.name, content: source.content },
        existing: [],
        domainHint,
      });
      const clean = sanitizeExtraction(raw, source.content, existingNodeIds);
      const scope = (key: string) => `${source.id}:${key}`;
      if (!output.domain && clean.domain) output.domain = clean.domain;
      for (const n of clean.nodes) nodes.push({ ...n, key: scope(n.key), sourceId: source.id });
      for (const e of clean.edges) output.edges.push({ source: scope(e.sourceKey), target: scope(e.targetKey), type: e.type, generationType: e.generationType });
    }
    return output;
  }
}
