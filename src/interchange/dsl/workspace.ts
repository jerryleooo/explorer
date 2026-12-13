/**
 * Server-side glue: the baseline a readable graph document is compiled against (spec-graph-dsl §5.3), read from the
 * workspace. Reads only — except `create`, which may establish the workspace's first revision exactly like any import.
 */
import type { ImportDeps } from "../importer";
import type { ReadableContext } from "./readable";

/**
 * A workspace that was never exported or imported has no namespace yet. A dry run must not mint one (D2), and its output must
 * not change between two runs of the same text, so it compiles against this fixed placeholder; a created import uses the real one.
 */
const UNMINTED_NAMESPACE = "00000000-0000-4000-8000-000000000000";

const storedNamespace = async (deps: ImportDeps): Promise<string | null> =>
  (await deps.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [deps.workspaceId]))?.namespace ?? null;

/**
 * The context a reviewed import first compiles against: it never writes (no baseline, no namespace). A workspace that has
 * neither yet is compiled against an empty stand-in marked `provisional`; the import is recompiled against the real context
 * (`readableContextFor` with `create`) only after this one accepted the document, so a rejected import initializes nothing.
 */
export async function readableProbeFor(deps: ImportDeps, options: { rebaseToCurrentHead?: boolean } = {}): Promise<ReadableContext> {
  const baselined = (await deps.repo.peekHistory()).baselined;
  const stored = await storedNamespace(deps);
  if (baselined) {
    const real = (await readableContextFor(deps, { create: false, rebaseToCurrentHead: options.rebaseToCurrentHead }))!;
    return stored ? real : { ...real, provisional: true };
  }
  // No revision history yet: nothing can be edited from a revision, but the accepted graph is real, so live IDs are still known.
  const live = await deps.repo.getGraph();
  return {
    namespace: stored ?? UNMINTED_NAMESPACE,
    head: { seq: 0, revisionId: "unmaterialized-baseline", createdAt: "1970-01-01T00:00:00.000Z" },
    revisionIdAt: async () => null,
    graphAt: async () => ({ graph: { nodes: [], edges: [] }, anchors: [] }),
    headGraph: { nodes: live.nodes, edges: live.edges },
    localSources: await deps.repo.listSources(),
    changesSince: async () => [],
    options: { rebaseToCurrentHead: options.rebaseToCurrentHead === true },
    provisional: true,
  };
}

export async function readableContextFor(deps: ImportDeps, options: { create: boolean; rebaseToCurrentHead?: boolean }): Promise<ReadableContext | null> {
  const repo = deps.repo;
  if (!options.create && !(await repo.peekHistory()).baselined) return null; // a dry run never creates the baseline
  const namespace = options.create ? await deps.namespaces.getOrCreateNamespace() : ((await storedNamespace(deps)) ?? UNMINTED_NAMESPACE);
  const head = await repo.getHead();
  const atHead = await repo.getGraphAt(head.seq);
  return {
    namespace,
    head: { seq: head.seq, revisionId: head.revision.id, createdAt: head.revision.createdAt },
    revisionIdAt: (seq) => repo.revisionIdAt(seq),
    graphAt: async (seq) => {
      const at = await repo.getGraphAt(seq);
      return { graph: { nodes: at.nodes, edges: at.edges }, anchors: at.anchors };
    },
    headGraph: { nodes: atHead.nodes, edges: atHead.edges },
    localSources: await repo.listSources(),
    changesSince: (seq) => repo.changesBetween(seq, head.seq),
    options: { rebaseToCurrentHead: options.rebaseToCurrentHead === true },
  };
}
