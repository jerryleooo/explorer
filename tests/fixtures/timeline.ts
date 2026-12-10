import type { GraphRepository } from "../../src/domain/repository";
import { decideConfirmed } from "./confirmMerge";

export interface TimelineSeqs {
  r1: number;
  r2: number;
  r3: number;
  r4: number;
  r5: number;
  r6: number;
  r7: number;
  r8: number;
  r9: number;
  r10: number;
  r11: number;
  r12: number;
  r13: number;
  r14: number;
  ids: {
    h: string;
    m1: string;
    m2: string;
    d: string;
    n: string;
    e1: string;
    e2: string;
    p: string;
    q: string;
    k: string;
    s: string;
    x: string;
    y: string;
    link: string;
    m1h: string;
    pk: string;
  };
  /** Evidence anchor ids committed in r1. */
  anchors: { m1: string; n: string; p: string };
}

type Patch = Parameters<GraphRepository["createPatchProposal"]>[0];

async function commit(repo: GraphRepository, key: string, operations: Patch["operations"], source?: Patch["source"]): Promise<number> {
  const created = await repo.createPatchProposal({ operations, source, idempotencyKey: key });
  const decision = await decideConfirmed(repo, created.proposal.id, { accept: "all", includeDependencies: true, idempotencyKey: `${key}-accept` });
  if (!decision.revision) throw new Error(`${key} did not create a revision`);
  return decision.revision.seq;
}

/** Builds the AC8 r1–r14 timeline on top of the migration baseline (seq 0). */
export async function buildTimeline(repo: GraphRepository): Promise<TimelineSeqs> {
  const ids = {
    h: "tl-h",
    m1: "tl-m1",
    m2: "tl-m2",
    d: "tl-d",
    n: "tl-n",
    e1: "tl-e1",
    e2: "tl-e2",
    p: "tl-p",
    q: "tl-q",
    k: "tl-k",
    s: "tl-s",
    x: "tl-x",
    y: "tl-y",
    link: "tl-link",
    m1h: "tl-m1-h",
    pk: "tl-p-k",
  };
  const note = (name: string): Patch["source"] => ({ kind: "markdown", origin: "external", name, content: `${name}: M1 quote\nN quote\nP quote` });
  // A second source, so absorbing P later changes the survivor's references.
  const { proposal: other } = await repo.createPatchProposal({ source: note("p-notes.md"), operations: [] });
  const attach = (opId: string, node: string, quote: string, sourceId?: string): Patch["operations"][number] => ({
    opId,
    kind: "attach_source",
    nodeId: ids[node as keyof typeof ids],
    sourceId,
    anchor: { lineStart: 1, lineEnd: 1, quote },
    claimAttribution: { origin: "external", speaker: "Ada", evidence: null },
    dependsOn: [`op-${node}`],
  });
  const r1 = await commit(repo, "tl-r1", [
    { opId: "op-h", kind: "add_node", node: { id: ids.h, type: "hypothesis", title: "H", domain: "Arbitrage" } },
    { opId: "op-m1", kind: "add_node", node: { id: ids.m1, type: "evidence", title: "M1", domain: "Arbitrage" } },
    { opId: "op-m2", kind: "add_node", node: { id: ids.m2, type: "evidence", title: "M2", domain: "Arbitrage" } },
    { opId: "op-d", kind: "add_node", node: { id: ids.d, type: "question", title: "D", domain: "Arbitrage" } },
    { opId: "op-n", kind: "add_node", node: { id: ids.n, type: "evidence", title: "N", domain: "Arbitrage", anchor: { lineStart: 1, lineEnd: 1, quote: "N quote" }, claimAttribution: { origin: "external", speaker: "Ada", evidence: null } } },
    { opId: "op-p", kind: "add_node", node: { id: ids.p, type: "evidence", title: "P", domain: "Arbitrage", anchor: { lineStart: 2, lineEnd: 2, quote: "P quote" }, claimAttribution: { origin: "external", speaker: "Ada", evidence: null } } },
    { opId: "op-q", kind: "add_node", node: { id: ids.q, type: "hypothesis", title: "Q", domain: "Arbitrage" } },
    { opId: "op-k", kind: "add_node", node: { id: ids.k, type: "question", title: "K", domain: "Arbitrage" } },
    { opId: "op-s", kind: "add_node", node: { id: ids.s, type: "hypothesis", title: "S", domain: "AI" } },
    { opId: "op-e1", kind: "add_edge", edge: { id: ids.e1, sourceId: ids.n, targetId: ids.h, type: "supports" }, dependsOn: ["op-n", "op-h"] },
    { opId: "op-e2", kind: "add_edge", edge: { id: ids.e2, sourceId: ids.h, targetId: ids.d, type: "led_to" }, dependsOn: ["op-h", "op-d"] },
    { opId: "op-pk", kind: "add_edge", edge: { id: ids.pk, sourceId: ids.p, targetId: ids.k, type: "supports" }, dependsOn: ["op-p", "op-k"] },
    { opId: "op-m1h", kind: "add_edge", edge: { id: ids.m1h, sourceId: ids.m1, targetId: ids.h, type: "supports" }, dependsOn: ["op-m1", "op-h"] },
    attach("op-a-m1", "m1", "M1 quote"),
    attach("op-a-n", "n", "N quote"),
    attach("op-a-p", "p", "P quote", other.sourceId),
  ], note("r1-notes.md"));
  const committed = (await repo.getGraphAt(r1)).anchors;
  const anchorOf = (nodeId: string) => committed.find((a) => a.nodeId === nodeId)!.id;
  const anchors = { m1: anchorOf(ids.m1), n: anchorOf(ids.n), p: anchorOf(ids.p) };
  const r2 = await commit(repo, "tl-r2", [{ opId: "op-x", kind: "add_node", node: { id: ids.x, type: "evidence", title: "X", domain: "Arbitrage" } }]);
  const r3 = await commit(repo, "tl-r3", [{ opId: "op-rm-x", kind: "remove_node", nodeId: ids.x }]);
  const r4 = await commit(repo, "tl-r4", [{ opId: "op-h4", kind: "update_node", nodeId: ids.h, set: { title: "H edited" } }]);
  const r5 = await commit(repo, "tl-r5", [{ opId: "op-h5", kind: "update_node", nodeId: ids.h, set: { title: "H" } }]);
  const r6 = await commit(repo, "tl-r6", [{ opId: "op-merge-m", kind: "merge_nodes", fromId: ids.m1, intoId: ids.m2 }]);
  const r7 = await commit(repo, "tl-r7", [{ opId: "op-move-d", kind: "update_node", nodeId: ids.d, set: { domain: "AI" } }]);
  const r8 = await commit(repo, "tl-r8", [
    { opId: "op-rm-e1", kind: "remove_edge", edgeId: ids.e1 },
    { opId: "op-rm-n", kind: "remove_node", nodeId: ids.n, dependsOn: ["op-rm-e1"] },
  ]);
  const r9 = await commit(repo, "tl-r9", [{ opId: "op-link", kind: "add_edge", edge: { id: ids.link, sourceId: ids.h, targetId: ids.m2, type: "supports" } }]);
  const r10 = await commit(repo, "tl-r10", [{ opId: "op-retype", kind: "update_edge", edgeId: ids.e2, set: { type: "derived_from" } }]);
  const r11 = await commit(repo, "tl-r11", [{ opId: "op-merge-p", kind: "merge_nodes", fromId: ids.p, intoId: ids.q }]);
  const r12 = await commit(repo, "tl-r12", [{ opId: "op-y", kind: "add_node", node: { id: ids.y, type: "evidence", title: "Y", domain: "AI" } }]);
  const r13 = await commit(repo, "tl-r13", [
    { opId: "op-merge-q", kind: "merge_nodes", fromId: ids.q, intoId: ids.s },
    { opId: "op-merge-y", kind: "merge_nodes", fromId: ids.y, intoId: ids.s },
  ]);
  const r14 = await commit(repo, "tl-r14", [{ opId: "op-rm-s", kind: "remove_node", nodeId: ids.s }]);
  return { r1, r2, r3, r4, r5, r6, r7, r8, r9, r10, r11, r12, r13, r14, ids, anchors };
}
