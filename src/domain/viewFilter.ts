import { matchesPerspective, type PerspectiveFilter } from "./attribution";
import type { ExplorationNode } from "./types";

export interface ViewFilterOptions {
  onlyFrontiers: boolean;
  perspective: PerspectiveFilter;
  /** The selected node stays visible through both filters. */
  selectedId: string | null;
}

export interface FilteredView {
  /** Nodes the map is laid out over: the perspective filter never changes it, so positions stay put. */
  laidOut: Set<string>;
  /** Nodes actually drawn. */
  visible: Set<string>;
}

/** Applies the view-only filters to the nodes already scoped by domain or focus. Writes nothing. */
export function filterView(nodes: ReadonlyArray<ExplorationNode>, scope: ReadonlySet<string>, options: ViewFilterOptions): FilteredView {
  const { onlyFrontiers, perspective, selectedId } = options;
  const laidOut = nodes.filter((n) => scope.has(n.id) && (!onlyFrontiers || n.frontier !== null || n.id === selectedId));
  return {
    laidOut: new Set(laidOut.map((n) => n.id)),
    visible: new Set(laidOut.filter((n) => n.id === selectedId || matchesPerspective(n.claimAttribution, perspective)).map((n) => n.id)),
  };
}

export interface SearchResults {
  results: ExplorationNode[];
  /** Matches hidden only by the perspective filter. */
  outsideFilter: number;
}

export function searchNodes(
  nodes: ReadonlyArray<ExplorationNode>,
  query: string,
  perspective: PerspectiveFilter,
  limit = 8,
): SearchResults {
  const q = query.trim().toLowerCase();
  if (!q) return { results: [], outsideFilter: 0 };
  const matches = nodes.filter((n) =>
    [n.title, n.body, n.domain, n.stopNote, n.frontier?.nextAction, n.frontier?.blockedBy, n.frontier?.reopenCondition].some((t) =>
      t?.toLowerCase().includes(q),
    ),
  );
  const inside = matches.filter((n) => matchesPerspective(n.claimAttribution, perspective));
  return { results: inside.slice(0, limit), outsideFilter: matches.length - inside.length };
}
