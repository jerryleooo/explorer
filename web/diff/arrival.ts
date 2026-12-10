import { parseViewState, serializeViewState } from "../../src/domain/viewState";

export const inputPath = (proposalId: string) => `/map?view=diff&compare=input:${proposalId}&layer=all&mode=diff`;

/** Focus a node while keeping the comparison, layer, mode and lens in the URL. */
export function focusPath(nodeId: string, search: string): string {
  const state = parseViewState(search);
  if (!state.compare) return `/graph/${nodeId}${serializeViewState({ view: "map", perspective: state.perspective })}`;
  return `/graph/${nodeId}${serializeViewState({ ...state, sel: `node:${nodeId}`, change: undefined, op: undefined })}`;
}

/**
 * Watches for the reader navigating or typing while a result is on its way.
 * The returned function stops watching and says whether they did.
 */
export function watchInteraction(): () => boolean {
  let interacted = false;
  const events = ["pointerdown", "keydown", "wheel"] as const;
  const mark = () => {
    interacted = true;
  };
  for (const event of events) window.addEventListener(event, mark, { capture: true, passive: true });
  return () => {
    for (const event of events) window.removeEventListener(event, mark, { capture: true });
    return interacted;
  };
}
