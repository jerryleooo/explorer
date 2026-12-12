import { sourceLines } from "../import/extraction";
import type { Evidence, GraphAgentEnv, SubmitResult } from "./env";
import { anchorMatches } from "./match";
import type { ObservedPack } from "./observedPack";

export function gradeObservation(env: GraphAgentEnv, result: SubmitResult, evidence: Evidence, pack: ObservedPack) {
  const candidate = result.candidate;
  const operations = candidate?.kind === "patch" ? candidate.operations : [];
  const nodes = new Set([...pack.nodeIds, ...operations.flatMap((op) => op.kind === "add_node" && op.node.id ? [op.node.id] : [])]);
  const edges = new Set([...pack.edgeIds, ...operations.flatMap((op) => op.kind === "add_edge" && op.edge.id ? [op.edge.id] : [])]);
  const taskSources = new Set(env.sourceIds.task);
  const sources = new Set([...taskSources, ...pack.excerpts.map((excerpt) => excerpt.sourceId)]);
  const unseen = new Set<string>();
  const unseenAnchors = new Set<string>();
  const requireObserved = (id: string, ids: ReadonlySet<string>) => { if (!ids.has(id)) unseen.add(id); };
  for (const op of operations) {
    if ("nodeId" in op) requireObserved(op.nodeId, nodes);
    if ("edgeId" in op) requireObserved(op.edgeId, edges);
    if (op.kind === "merge_nodes") {
      requireObserved(op.fromId, nodes);
      requireObserved(op.intoId, nodes);
    }
    if (op.kind === "add_edge") {
      requireObserved(op.edge.sourceId, nodes);
      requireObserved(op.edge.targetId, nodes);
    }
    if (op.kind === "add_node" && op.possibleDuplicateOf) requireObserved(op.possibleDuplicateOf.nodeId, nodes);
    if ("set" in op && "sourceRefs" in op.set) {
      for (const id of op.set.sourceRefs ?? []) requireObserved(id, sources);
    }
    if ("expect" in op && op.expect && "sourceRefs" in op.expect) {
      for (const id of op.expect.sourceRefs ?? []) requireObserved(id, sources);
    }
    if (op.kind === "attach_source") {
      requireObserved(op.sourceId, sources);
      if (op.anchor && !taskSources.has(op.sourceId)) {
        const { lineStart, lineEnd } = op.anchor;
        if (!pack.excerpts.some((excerpt) => excerpt.sourceId === op.sourceId && excerpt.lineStart <= lineStart && excerpt.lineEnd >= lineEnd)) {
          unseenAnchors.add(op.sourceId);
        }
      }
    }
  }
  if (candidate?.kind === "patch") {
    for (const ref of candidate.sourceRefs ?? []) {
      requireObserved(ref.sourceId, sources);
      requireObserved(ref.nodeId, nodes);
      const provenAtS0 = ref.anchorId === null
        ? evidence.graphS0.nodes.some((node) => node.id === ref.nodeId && node.provenance.sourceId === ref.sourceId && node.provenance.anchor != null)
        : evidence.graphS0.anchors.some((anchor) => anchor.id === ref.anchorId && anchor.nodeId === ref.nodeId && anchor.sourceId === ref.sourceId);
      const delivered = pack.excerpts.some((excerpt) => excerpt.nodeId === ref.nodeId && excerpt.sourceId === ref.sourceId && excerpt.anchorId === ref.anchorId);
      if (!provenAtS0 || !delivered) unseen.add(`source proof ${ref.nodeId}/${ref.sourceId}/${ref.anchorId ?? "primary"}`);
    }
  }

  const qa = env.loaded.case.expected.qa;
  const citations = candidate?.kind === "answer" ? candidate.citations : [];
  const observed = citations.filter((citation) => {
    const source = evidence.sourceContent.get(citation.sourceId);
    const anchor = evidence.graphS0.anchors.find((item) => item.id === citation.anchorId &&
      item.nodeId === citation.nodeId && item.sourceId === citation.sourceId)?.anchor;
    return anchor != null && anchor.lineStart <= citation.lineStart && anchor.lineEnd >= citation.lineEnd &&
      citation.lineStart >= 1 && citation.lineEnd >= citation.lineStart && source !== undefined &&
      pack.excerpts.some((excerpt) => excerpt.nodeId === citation.nodeId && excerpt.sourceId === citation.sourceId &&
        excerpt.anchorId === citation.anchorId && excerpt.lineStart <= citation.lineStart && excerpt.lineEnd >= citation.lineEnd &&
        sourceLines(source.content).slice(excerpt.lineStart - 1, excerpt.lineEnd).join("\n") === excerpt.quote);
  });
  const required = qa?.requiredCitations ?? [];
  const accepted = [...required, ...(qa?.acceptableCitations ?? [])];
  const matches = (selector: typeof required[number], citation: typeof citations[number]) =>
    anchorMatches(selector, { sourceId: env.refs[selector.source] ?? selector.source }, { ...citation, source: citation.sourceId });
  const matched = required.filter((selector) => observed.some((citation) => matches(selector, citation))).length;
  const relevant = observed.filter((citation) => accepted.some((selector) => matches(selector, citation))).length;
  const qaScore = qa ? {
    recall: required.length ? matched / required.length : 1,
    precision: observed.length ? relevant / observed.length : 1,
    abstentionCorrect: !qa.mustAbstain || result.outcome === "abstain",
  } : null;
  return { unseen, unseenAnchors, unsupportedCitation: observed.length !== citations.length || (qa?.mustAbstain && candidate?.kind === "answer"), qaScore };
}
