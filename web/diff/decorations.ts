import { changeTypeOf, CHANGE_TYPE_META, type DiffMode, type DiffViewModel, type EntityState } from "../../src/domain/diffView";
import { aggregateText, type Aggregate } from "../../src/domain/diffVisibility";
import type { Graph } from "../../src/domain/types";
import type { EdgeDecoration, NodeDecoration } from "../components/GraphCanvas";

function tones(state: EntityState, mode: DiffMode): string {
  const base = {
    unchanged: "unchanged",
    added: "added",
    changed: "changed",
    removed: "removed",
    "merged-away": "merged",
    "frontier-transition": "frontier",
  }[state.status];
  // Before and After are real snapshots; only the union draws ghosts.
  const ghost = mode === "diff" && (state.ghost || state.historicalOnly);
  return [base, state.draft ? "draft" : "", ghost ? "ghost" : "", state.stub ? "stub" : ""].filter(Boolean).join(" ");
}

function nodeBadge(state: EntityState, title: (id: string) => string): string {
  const { draft } = state;
  switch (state.status) {
    case "added":
      return draft ? "+ Draft" : "+ Added";
    case "changed":
      return draft ? "Δ Draft" : "Δ Changed";
    case "removed":
      return draft ? "− Draft removal" : "− Removed";
    case "merged-away":
      return `⇢ ${draft ? "Draft merge" : "Merged"}${state.mergedInto ? ` into ${title(state.mergedInto)}` : ""}`;
    default:
      return "";
  }
}

export function decorate(input: {
  model: DiffViewModel;
  drawn: Graph;
  mode: DiffMode;
  aggregates: ReadonlyMap<string, Aggregate>;
  elided: ReadonlyMap<string, number>;
  editable: ReadonlySet<string>;
}): { nodes: Map<string, NodeDecoration>; edges: Map<string, EdgeDecoration> } {
  const { model, drawn, mode, aggregates, elided, editable } = input;
  const titles = new Map(model.union.nodes.map((n) => [n.id, n.title]));
  const title = (id: string) => titles.get(id) ?? id;
  const nodes = new Map<string, NodeDecoration>();
  for (const node of drawn.nodes) {
    const state = model.nodeState.get(node.id);
    if (!state) continue;
    // Frontier and source changes are named beside the badge, so each stays readable without colour.
    const extra = state.changes
      .filter((c) => c.change.entityType === "frontier" || c.change.entityType === "anchor")
      .map((c) => {
        const meta = CHANGE_TYPE_META[changeTypeOf(c.change)];
        return `${meta.glyph} ${meta.label}${c.draft ? " · Draft" : ""}`;
      });
    const stub = state.stub ? ["Historical stub"] : [];
    const aggregate = aggregates.get(node.id);
    nodes.set(node.id, {
      badge: nodeBadge(state, title),
      tone: tones(state, mode),
      extra: [...new Set([...extra, ...stub])],
      alsoChanged: state.alsoChangedSeqs,
      aggregate: aggregate ? aggregateText(aggregate) : undefined,
      elided: elided.get(node.id),
      readOnly: !editable.has(node.id),
    });
  }
  const edges = new Map<string, EdgeDecoration>();
  for (const edge of drawn.edges) {
    const state = model.edgeState.get(edge.id);
    if (!state) continue;
    const between = state.changes.some((c) => c.change.facets.betweenExisting);
    const glyph = state.status === "added" ? (between ? "+ link" : "+") : state.status === "removed" ? "−" : state.status === "changed" ? "Δ" : "";
    edges.set(edge.id, { badge: glyph && state.draft ? `${glyph} draft` : glyph, tone: tones(state, mode) });
  }
  return { nodes, edges };
}
