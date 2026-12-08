import type { GraphRepository, NewPatchOpInput } from "../../src/domain/repository";

export const LARGE_DOMAINS = ["Arbitrage", "AI", "Energy", "Macro", "Bio", "Climate"] as const;
const BRANCHES = 24;
const DEPTH = 50;

const nodeId = (b: number, d: number) => `lg-${b}-${d}`;
/** The `led_to` edge that leads into node (b, d). */
const chainId = (b: number, d: number) => `lg-e-${b}-${d}`;

/**
 * 1,200 nodes in 6 domains: 24 branches 50 deep, cross-domain links, and 12 branches closed into cycles.
 * Branches 20+ sit far offscreen. Everything is derived from indices, so runs are identical.
 */
function seedOperations(): NewPatchOpInput[] {
  const nodes: NewPatchOpInput[] = [];
  const edges: NewPatchOpInput[] = [];
  const link = (id: string, from: string, to: string, type: "led_to" | "supports") =>
    edges.push({ opId: `op-${id}`, kind: "add_edge", edge: { id, sourceId: from, targetId: to, type }, dependsOn: [`op-${from}`, `op-${to}`] });
  for (let b = 0; b < BRANCHES; b++) {
    for (let d = 0; d < DEPTH; d++) {
      const offscreen = b >= 20;
      nodes.push({
        opId: `op-${nodeId(b, d)}`,
        kind: "add_node",
        node: { id: nodeId(b, d), type: "question", title: `Node ${b}.${d}`, domain: LARGE_DOMAINS[b % 6]!, x: offscreen ? 200_000 + d : d * 10, y: offscreen ? -200_000 : b * 10 },
      });
      if (d > 0) link(chainId(b, d), nodeId(b, d - 1), nodeId(b, d), "led_to");
    }
    if (b < 12) link(`lg-cycle-${b}`, nodeId(b, DEPTH - 1), nodeId(b, 0), "supports");
    for (const d of [5, 15, 25]) link(`lg-cross-${b}-${d}`, nodeId(b, d), nodeId((b + 1) % BRANCHES, d), "supports");
  }
  return [...nodes, ...edges];
}

interface Change {
  ops: NewPatchOpInput[];
  keys: string[];
}

/** The known set of 80 entity changes. */
function plannedChanges(): Change[] {
  const changes: Change[] = [];
  const node = (i: number, op: NewPatchOpInput, id: string) => changes.push({ ops: [{ ...op, opId: `c-${op.kind}-${i}` }], keys: [`node:${id}`] });
  const edge = (i: number, op: NewPatchOpInput, id: string) => changes.push({ ops: [{ ...op, opId: `c-${op.kind}-${i}` }], keys: [`edge:${id}`] });
  for (let i = 0; i < 30; i++) {
    const id = nodeId(i % BRANCHES, 13 + i);
    node(i, { kind: "update_node", nodeId: id, set: { body: `revised ${i}` } }, id);
  }
  for (let i = 0; i < 10; i++) {
    const id = nodeId(i, 45);
    node(100 + i, { kind: "update_node", nodeId: id, set: { domain: LARGE_DOMAINS[(i + 1) % 6]! } }, id);
  }
  for (let i = 0; i < 14; i++) {
    const id = `lg-new-edge-${i}`;
    edge(i, { kind: "add_edge", edge: { id, sourceId: nodeId(i, 8), targetId: nodeId(i + 7, 9), type: "contradicts" } }, id);
  }
  for (let i = 0; i < 8; i++) edge(i, { kind: "remove_edge", edgeId: chainId(i, 30) }, chainId(i, 30));
  for (let i = 0; i < 8; i++) edge(i, { kind: "update_edge", edgeId: chainId(i + 8, 20), set: { type: "derived_from" } }, chainId(i + 8, 20));
  for (let i = 0; i < 6; i++) {
    const id = `lg-new-node-${i}`;
    node(200 + i, { kind: "add_node", node: { id, type: "evidence", title: `New ${i}`, domain: LARGE_DOMAINS[i]!, x: -500_000, y: 500_000 } }, id);
  }
  for (const b of [22, 23]) {
    const leaf = nodeId(b, DEPTH - 1);
    const into = chainId(b, DEPTH - 1);
    changes.push({
      ops: [
        { opId: `c-rm-edge-${b}`, kind: "remove_edge", edgeId: into },
        { opId: `c-rm-node-${b}`, kind: "remove_node", nodeId: leaf, dependsOn: [`c-rm-edge-${b}`] },
      ],
      keys: [`edge:${into}`, `node:${leaf}`],
    });
  }
  return changes;
}

async function commit(repo: GraphRepository, key: string, operations: NewPatchOpInput[]): Promise<number> {
  const created = await repo.createPatchProposal({ operations, idempotencyKey: key });
  const decision = await repo.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: `${key}-accept` });
  return decision.revision!.seq;
}

export const LARGE_SUMMARY = {
  nodesAdded: 6,
  nodesChanged: 40,
  nodesRemoved: 2,
  nodesMerged: 0,
  nodesMovedDomain: 10,
  edgesAdded: 14,
  linksBetweenExisting: 14,
  edgesChanged: 8,
  edgesRemoved: 10,
};

/** Seeds the graph as one accepted patch, then applies the changes over 15 revisions. */
export async function buildLargeGraph(repo: GraphRepository) {
  const base = await commit(repo, "lg-seed", seedOperations());
  const changes = plannedChanges();
  let head = base;
  for (let rev = 0; rev < 15; rev++) {
    head = await commit(repo, `lg-r${rev}`, changes.filter((_, i) => i % 15 === rev).flatMap((c) => c.ops));
  }
  const keys = changes.flatMap((c) => c.keys);
  return { base, head, expectedIds: keys.map((key) => `${key}@r${base}..r${head}`).sort() };
}
