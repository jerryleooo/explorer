/**
 * #61 §14.1 F100: a 100+ node bilingual workspace built only through the public API (no mocks, no static HTML), with
 * the states the map-first shell has to survive: sources with anchors, external and AI perspectives, three open inputs
 * (one plain, one partly accepted, one stale) and one `no_change` input.
 */
import { acceptAll, createPatch, type FixtureApi } from "../../scripts/seed-diff-fixture.mjs";
import { extended } from "../../tests/fixtures/bilingualExplorationFixtures";

export interface F100 {
  run: string;
  nodeCount: number;
  headSeq: number;
  /** Titles by role, for the specs. */
  titles: { question: string; staleTarget: string };
  nodeIds: { question: string; staleTarget: string };
  proposals: { plain: string; partlyAccepted: string; stale: string; noChange: string };
  importName: string;
}

const call = async (api: FixtureApi, method: string, path: string, body?: unknown) => {
  const res = await api(method, path, body);
  if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

export async function seedMapFirst100(api: FixtureApi, run = `f${Date.now().toString(36)}`): Promise<F100> {
  const graph = extended();
  const id = (raw: string) => `${run}-${raw}`;
  const domains = [...new Set(graph.nodes.map((n) => n.domain))];
  const externalDomain = domains[1];
  const aiDomain = domains[2];

  // 1. Graph: every node and edge, including `similar_to` cross-links, in batches (dependsOn keeps edges after nodes).
  const nodeOps = graph.nodes.map((n) => ({
    opId: `${run}-op-${n.id}`,
    kind: "add_node" as const,
    node: {
      id: id(n.id),
      type: n.type,
      title: n.title,
      domain: n.domain,
      status: n.status,
      claimAttribution:
        n.domain === externalDomain && n.type === "evidence"
          ? { origin: "external", speaker: "Analyst" }
          : n.domain === aiDomain && n.type === "hypothesis"
            ? { origin: "ai" }
            : { origin: "personal" },
    },
  }));
  const edgeOps = graph.edges.map((e, i) => ({
    opId: `${run}-op-edge-${i}`,
    kind: "add_edge" as const,
    edge: { id: id(e.id), sourceId: id(e.sourceId), targetId: id(e.targetId), type: e.type },
  }));
  const BATCH = 60;
  let batch = 0;
  for (const list of [nodeOps, edgeOps]) {
    for (let start = 0; start < list.length; start += BATCH) {
      const created = await createPatch(api, {
        source: { kind: "text", origin: "personal", name: `${run}-seed-${batch}.md`, content: `seed ${batch}` },
        operations: list.slice(start, start + BATCH),
      });
      await acceptAll(api, created.proposal.id, `${run}-seed-${batch}`);
      batch++;
    }
  }
  // Frontiers, set through the same command the UI uses.
  for (const n of graph.nodes.filter((x) => x.frontier)) {
    await call(api, "PUT", `/nodes/${id(n.id)}/frontier`, { potential: "high", uncertainty: "medium", nextAction: n.frontier!.nextAction });
  }

  // 2. Sources with anchors: a structural markdown import whose headings are three existing question titles.
  const questions = graph.nodes.filter((n) => n.type === "question").slice(0, 3);
  const importName = `${run}-field-notes.md`;
  const importContent = ["# Field notes", "", ...questions.flatMap((q) => [`## Question: ${q.title}`, `- Evidence: note for ${q.id}`, ""])].join("\n");
  const imported = await call(api, "POST", "/imports", { kind: "markdown", origin: "external", name: importName, content: importContent, domain: questions[0]!.domain, extractor: "structural" });
  if (imported.status !== "no_change") await acceptAll(api, imported.id, `${run}-import`);
  await call(api, "POST", "/cursors/last_seen/ack", { revisionSeq: (await call(api, "GET", "/revisions/head")).seq });

  const parents = graph.nodes.filter((n) => n.type === "hypothesis").slice(0, 8);

  // 3. Plain pending input: three add_node ops under existing nodes; left open.
  const plain = await createPatch(api, {
    source: { kind: "markdown", origin: "external", name: `${run}-plain.md`, content: "> plain input" },
    operations: parents.slice(0, 3).flatMap((p, i) => [
      { opId: `${run}-plain-n${i}`, kind: "add_node", node: { id: id(`plain-${i}`), type: "evidence", title: `Plain pending evidence ${i + 1}`, domain: p.domain } },
      { opId: `${run}-plain-e${i}`, kind: "add_edge", edge: { id: id(`plain-edge-${i}`), sourceId: id(p.id), targetId: id(`plain-${i}`), type: "supports" }, dependsOn: [`${run}-plain-n${i}`] },
    ]),
  });

  // 4. Partly accepted: four independent ops, then accept the first one only.
  const partlyOps = parents.slice(3, 7).map((p, i) => ({
    opId: `${run}-part-n${i}`,
    kind: "add_node",
    node: { id: id(`part-${i}`), type: "finding", title: `Partly accepted finding ${i + 1}`, domain: p.domain },
  }));
  const partly = await createPatch(api, { source: { kind: "markdown", origin: "external", name: `${run}-partly.md`, content: "> partly accepted" }, operations: partlyOps });
  await call(api, "POST", `/proposals/${partly.proposal.id}/decisions`, { accept: [partlyOps[0]!.opId], idempotencyKey: `${run}-partly-accept` });

  // 5. Stale: an update_node on X, then a direct edit of X so the input's base is behind.
  const target = graph.nodes.filter((n) => n.type === "evidence")[0]!;
  const stale = await createPatch(api, {
    source: { kind: "markdown", origin: "external", name: `${run}-stale.md`, content: "> stale input" },
    operations: [{ opId: `${run}-stale-op`, kind: "update_node", nodeId: id(target.id), set: { title: `${target.title} (revised by input)` } }],
  });
  await call(api, "PATCH", `/nodes/${id(target.id)}`, { title: `${target.title} (edited directly)` });

  // 6. no_change: the same import again.
  const again = await call(api, "POST", "/imports", { kind: "markdown", origin: "external", name: importName, content: importContent, domain: questions[0]!.domain, extractor: "structural" });

  // 7. Self-check: fail loudly instead of seeding something weaker.
  const proposals = (await call(api, "GET", "/proposals")) as { id: string; status: string }[];
  const open = proposals.filter((p) => ["pending", "open", "partially_accepted"].includes(p.status) || p.id === plain.proposal.id || p.id === partly.proposal.id || p.id === stale.proposal.id);
  if (open.length < 3) throw new Error(`F100: expected ≥ 3 open inputs, got ${open.length}`);
  const partlyDiff = await call(api, "GET", `/proposals/${partly.proposal.id}/diff`);
  if (!JSON.stringify(partlyDiff).includes("accepted")) throw new Error("F100: the partly accepted input shows no accepted decision");
  const staleDiff = await call(api, "GET", `/proposals/${stale.proposal.id}/diff`);
  if (!/stale|conflict|changed/i.test(JSON.stringify(staleDiff))) throw new Error("F100: the stale input is not reported stale");
  if (again.status !== "no_change") throw new Error(`F100: the repeated import resolved to ${again.status}, not no_change`);
  const g = await call(api, "GET", "/graph");
  if (g.nodes.length < 100) throw new Error(`F100: ${g.nodes.length} nodes, expected ≥ 100`);

  return {
    run,
    nodeCount: g.nodes.length,
    headSeq: (await call(api, "GET", "/revisions/head")).seq,
    titles: { question: questions[0]!.title, staleTarget: target.title },
    nodeIds: { question: id(questions[0]!.id), staleTarget: id(target.id) },
    proposals: { plain: plain.proposal.id, partlyAccepted: partly.proposal.id, stale: stale.proposal.id, noChange: again.id },
    importName,
  };
}
