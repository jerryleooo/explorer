/**
 * Server-side glue: the baseline a readable graph document is compiled against (spec-graph-dsl §5.3), read from the
 * workspace. Reads only — except `create`, which may establish the workspace's first revision exactly like any import.
 */
import type { ImportDeps } from "../importer";
import type { ReadableContext } from "./readable";

export async function readableContextFor(deps: ImportDeps, options: { create: boolean; rebaseToCurrentHead?: boolean }): Promise<ReadableContext | null> {
  const repo = deps.repo;
  if (!options.create && !(await repo.peekHistory()).baselined) return null; // a dry run never creates the baseline
  const namespace = options.create
    ? await deps.namespaces.getOrCreateNamespace()
    : ((await deps.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [deps.workspaceId]))?.namespace ?? crypto.randomUUID());
  const head = await repo.getHead();
  const atHead = await repo.getGraphAt(head.seq);
  return {
    namespace,
    head: { seq: head.seq, revisionId: head.revision.id },
    revisionIdAt: (seq) => repo.revisionIdAt(seq),
    graphAt: async (seq) => {
      const at = await repo.getGraphAt(seq);
      return { graph: { nodes: at.nodes, edges: at.edges }, anchors: at.anchors };
    },
    headGraph: { nodes: atHead.nodes, edges: atHead.edges },
    localSources: await repo.listSources(),
    changesSince: (seq) => repo.changesBetween(seq, head.seq),
    now: deps.now ?? (() => new Date()),
    options: { rebaseToCurrentHead: options.rebaseToCurrentHead === true },
  };
}
