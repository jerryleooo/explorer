export interface DiffViewState {
  view: "map" | "diff";
  compare?: string;
  from?: string;
  to?: string;
  layer?: "all" | "accepted" | "pending";
  mode?: "before" | "diff" | "after";
  lens?: "full" | "context" | "changes";
  sel?: string;
  change?: string;
  op?: string;
  part?: string;
  segment?: string;
  ctx?: string;
  domain?: string;
  perspective?: string;
  /** #61: what the Context panel holds. One value today; it never switches the main view (`view` alone does). Replace-mode. */
  intent?: "capture";
}

const PUSH_KEYS = new Set(["view", "compare", "part", "segment"]);

export function parseViewState(search: string): DiffViewState {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const view = params.get("view") === "diff" ? "diff" : "map";
  const layer = params.get("layer");
  const mode = params.get("mode");
  const lens = params.get("lens");
  return {
    view,
    compare: params.get("compare") ?? undefined,
    from: params.get("from") ?? undefined,
    to: params.get("to") ?? undefined,
    layer: layer === "accepted" || layer === "pending" || layer === "all" ? layer : undefined,
    mode: mode === "before" || mode === "diff" || mode === "after" ? mode : undefined,
    lens: lens === "full" || lens === "context" || lens === "changes" ? lens : undefined,
    sel: params.get("sel") ?? undefined,
    change: params.get("change") ?? undefined,
    op: params.get("op") ?? undefined,
    part: params.get("part") ?? undefined,
    segment: params.get("segment") ?? undefined,
    ctx: params.get("ctx") ?? undefined,
    domain: params.get("domain") ?? undefined,
    perspective: params.get("perspective") ?? undefined,
    intent: params.get("intent") === "capture" ? "capture" : undefined,
  };
}

export function serializeViewState(state: DiffViewState): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(state)) {
    if (value && !(key === "view" && value === "map")) params.set(key, value);
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function historyMode(key: keyof DiffViewState): "push" | "replace" {
  return PUSH_KEYS.has(key) ? "push" : "replace";
}
