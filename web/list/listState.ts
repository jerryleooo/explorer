/** The Compact List's own presentation state: expansion and scroll, per workspace, never a knowledge write. */
export interface ListPresentation {
  expandedGroups: string[];
  expandedNodes: string[];
  scrollTop: number;
}

const key = (workspaceId: string) => `explorer.compactList.v1:${workspaceId}`;

export function loadPresentation(workspaceId: string): ListPresentation | null {
  try {
    const raw = JSON.parse(localStorage.getItem(key(workspaceId)) ?? "null") as Partial<ListPresentation> | null;
    if (!raw || !Array.isArray(raw.expandedGroups) || !Array.isArray(raw.expandedNodes)) return null;
    return { expandedGroups: raw.expandedGroups.map(String), expandedNodes: raw.expandedNodes.map(String), scrollTop: Number(raw.scrollTop) || 0 };
  } catch {
    return null;
  }
}

export function savePresentation(workspaceId: string, state: ListPresentation): void {
  try {
    localStorage.setItem(key(workspaceId), JSON.stringify(state));
  } catch {
    // Presentation state is best effort.
  }
}
