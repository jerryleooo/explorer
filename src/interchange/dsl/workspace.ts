/**
 * Server-side glue: the baseline a readable graph document is compiled against (spec-graph-dsl §5.3), read from the
 * workspace. Reads only: what a first import has to create (namespace, baseline) is planned here, never written; the importer
 * writes it in the same batch as the proposal.
 */
import { STAND_IN_BASELINE_ID } from "../../storage/sqlGraphRepository";
import { UNMINTED_NAMESPACE, planInitialization, type ImportDeps } from "../importer";
import type { ReadableContext } from "./readable";

/**
 * A workspace that was never exported or imported has no namespace yet. A dry run must not mint one (D2), and its output must
 * not change between two runs of the same text, so it compiles against this fixed placeholder; a created import uses the real one.
 */

/**
 * The stamp readable text puts on what it creates (a patch's sources): the epoch while the head is the baseline, the head
 * revision's own time after that. It never reads the baseline's creation time, so the stored artifact is the same before and after
 * the workspace is initialized and a retry of a first import is recognized (keyed replay, unkeyed deduplication).
 */
const EPOCH = "1970-01-01T00:00:00.000Z";
const stampOf = (seq: number, createdAt: string): string => (seq === 0 ? EPOCH : createdAt);

const storedNamespace = async (deps: ImportDeps): Promise<string | null> =>
  (await deps.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [deps.workspaceId]))?.namespace ?? null;

/**
 * The context a reviewed import first compiles against. A workspace that has no baseline or no namespace yet is compiled
 * against a stand-in marked `provisional`; the import is recompiled against `readablePlanFor` only after this one accepted
 * the document. Neither writes.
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
    head: { seq: 0, revisionId: STAND_IN_BASELINE_ID, createdAt: EPOCH },
    revisionIdAt: async () => null,
    graphAt: async () => ({ graph: { nodes: [], edges: [] }, anchors: [] }),
    headGraph: { nodes: live.nodes, edges: live.edges },
    localSources: await deps.repo.listSources(),
    changesSince: async () => [],
    options: { rebaseToCurrentHead: options.rebaseToCurrentHead === true },
    provisional: true,
  };
}

/**
 * The context of the import that will be created: the namespace and baseline it will write in its own batch (planned, not
 * written). `initialization` carries that plan to the importer, which writes exactly it.
 */
export async function readablePlanFor(deps: ImportDeps, options: { rebaseToCurrentHead?: boolean } = {}): Promise<ReadableContext> {
  const plan = await planInitialization(deps);
  if (plan.baseline.statements.length === 0) {
    const real = (await readableContextFor(deps, { create: false, rebaseToCurrentHead: options.rebaseToCurrentHead }))!;
    return { ...real, namespace: plan.namespace, initialization: plan };
  }
  const live = await deps.repo.getGraph();
  return {
    namespace: plan.namespace,
    head: { seq: 0, revisionId: plan.baseline.revision.id, createdAt: EPOCH },
    revisionIdAt: async () => null,
    graphAt: async () => ({ graph: { nodes: [], edges: [] }, anchors: [] }),
    headGraph: { nodes: live.nodes, edges: live.edges },
    localSources: await deps.repo.listSources(),
    changesSince: async () => [],
    options: { rebaseToCurrentHead: options.rebaseToCurrentHead === true },
    initialization: plan,
  };
}

export async function readableContextFor(deps: ImportDeps, options: { create?: false; rebaseToCurrentHead?: boolean }): Promise<ReadableContext | null> {
  const repo = deps.repo;
  if (!(await repo.peekHistory()).baselined) return null; // a read never creates the baseline
  const namespace = (await storedNamespace(deps)) ?? UNMINTED_NAMESPACE;
  const head = await repo.getHead();
  const atHead = await repo.getGraphAt(head.seq);
  return {
    namespace,
    head: { seq: head.seq, revisionId: head.revision.id, createdAt: stampOf(head.seq, head.revision.createdAt) },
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
