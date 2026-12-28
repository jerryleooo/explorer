/**
 * #17 acceptance, text path end to end on a real persisted graph (Graph F + a few nodes made through the repository):
 * AC2 (a patch over existing nodes is previewed with the real #6 diff and source refs, imported as a draft, a selection is
 * accepted with its dependencies in ONE revision, the rest stays pending, untouched nodes keep their authorship), AC3 (what
 * must not write, does not) and the non-UI half of AC4 (an AI-submitted document is reviewed through the same path and nothing
 * is committed until accepted).
 */
import { describe, expect, it } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphF } from "./fixtures/graphF";

const app = createApp(async (_c, next) => next());
const EGDL = { "content-type": "text/x-egdl; charset=utf-8" };

async function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
  const seed = await seedGraphF(repo);
  // nodes this scenario edits, removes, merges and reopens
  const make = async (title: string, extra: Record<string, unknown> = {}) => (await repo.createNode({ type: "question", title, domain: "chips", ...extra } as never)).node;
  const keep = await make("Untouched question");
  const doomed = await make("Obsolete question");
  const mergeInto = await make("Merge target");
  const mergeFrom = await make("Merge source");
  const parked = await make("Parked question");
  await repo.updateNode(parked.id, { status: "parked", stopNote: "Waiting for data" });
  const call = (path: string, init?: RequestInit) => Promise.resolve(app.request(`http://localhost/api${path}`, init, env));
  const json = async (path: string, init?: RequestInit) => {
    const res = await call(path, init);
    return { status: res.status, body: (await res.json()) as any };
  };
  const text = async (path: string, body: string, headers: Record<string, string> = {}) => json(path, { method: "POST", headers: { ...EGDL, ...headers }, body });
  const post = (path: string, body: unknown) => json(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const snap = async () => JSON.parse(await (await call("/interchange/snapshot?deterministic=1")).text());
  const accepted = async () => {
    const graph = (await json("/graph")).body;
    const head = (await json("/revisions/head")).body;
    const cursor = (await json("/cursors/last_seen")).body;
    return JSON.stringify({ graph, head, cursor });
  };
  const ids: Record<string, string> = { ...seed.ids, keep: keep.id, doomed: doomed.id, mergeInto: mergeInto.id, mergeFrom: mergeFrom.id, parked: parked.id };
  return { shim, repo, seed, ids, call, json, text, post, snap, accepted };
}

describe("#17 AC2 — a patch over existing nodes, real diff, selective commit", () => {
  it("previews, imports as a draft, accepts a selection with its dependencies in one revision, and leaves the rest pending", async () => {
    const h = await harness();
    const snapshot = await h.snap();
    const { ids } = h;
    const before = await h.accepted();
    const authorshipBefore = JSON.stringify(snapshot.nodes.map((n: any) => [n.id, n.attribution, n.claimAttribution]));

    const patch = `egdl 1.0 patch profile=full
format-version 1.0
namespace ${snapshot.namespace}
generator explorer "0.1.0" schema-level "0007"
base ${snapshot.revision.seq} ${snapshot.revision.revisionId}
features
requires

source s_note text external "analyst.txt"
  created "2026-12-01T09:00:01.000Z"
  text """
    Analyst: HBM3E yields improved in Q3.
    second line
    """

op add-e2: add node $e2 evidence "HBM3E yields improved"
  body "Supply-chain report"
  domain chips
  confidence 0.7
  generation ai_extracted
  anchor lines 1-1 quote "Analyst: HBM3E yields improved in Q3."
  claim external speaker "Analyst"

op link: add edge $x $e2 supports ${ids.a} after add-e2

op conf: update node ${ids.b} set confidence 0.3

op gone: remove node ${ids.doomed}

op fold: merge ${ids.mergeFrom} into ${ids.mergeInto}

op reopen: set-status ${ids.parked} open stop null expect status parked

op cite: attach ${ids.e1} source s_note lines 1-1 quote "Analyst: HBM3E yields improved in Q3." claim external speaker "Analyst"

op front: set-frontier ${ids.c} set potential high uncertainty null next "Re-check after Q4" blocked-by null reopen null expect none
`;

    // parse + preview: the real #6 summary and per-op state, with its source, and nothing is written
    const preview = await h.text("/interchange/validate?preview=1", patch);
    expect(preview.status, JSON.stringify(preview.body).slice(0, 600)).toBe(200);
    expect(preview.body.status, JSON.stringify(preview.body.diagnostics ?? preview.body).slice(0, 900)).toBe("valid");
    expect(preview.body.ops.map((o: any) => `${o.opId}:${o.kind}:${o.state}`).sort()).toEqual(
      ["add-e2:add_node:pending", "cite:attach_source:pending", "conf:update_node:pending", "fold:merge_nodes:pending", "front:set_frontier:pending", "gone:remove_node:pending", "link:add_edge:pending", "reopen:set_status:pending"].sort(),
    );
    expect(preview.body.diff).toBeDefined();
    expect(preview.body.counts.sources).toBe(1);
    expect(await h.accepted()).toBe(before);

    // import: ONE draft proposal, nothing accepted
    const created = await h.text("/interchange/imports", patch, { "idempotency-key": "ac2-1" });
    expect(created.status, JSON.stringify(created.body).slice(0, 600)).toBe(201);
    expect(created.body.counts.operations).toBe(8);
    const proposalId = created.body.proposal.id as string;
    expect(await h.accepted()).toBe(before);

    // the draft as the review shows it: operations, source refs and the summary
    const draft = (await h.json(`/proposals/${proposalId}`)).body;
    const ops = (draft.operations ?? draft.proposal?.operations) as Array<any>;
    expect(ops, JSON.stringify(draft).slice(0, 400)).toHaveLength(8);
    const byKind = (kind: string) => ops.find((o) => o.op.kind === kind);
    const link = byKind("add_edge");
    const evidence = byKind("add_node");
    const diff = (await h.json(`/proposals/${proposalId}/diff`)).body;
    expect(JSON.stringify(diff)).toContain("HBM3E yields improved");
    // every verb is in the real diff: added node + edge, changed confidence, removed, merged, reopened, frontier opened
    const entries = diff.proposed.entries as Array<any>;
    expect(entries.map((e) => `${e.entityType}:${e.kind}`).sort()).toEqual(["anchor:added", "edge:added", "frontier:added", "node:added", "node:changed", "node:changed", "node:merged", "node:removed"]);
    // ... and the new evidence carries its source reference: the anchor's source is the one the text declared
    const added = entries.find((e) => e.entityType === "node" && e.kind === "added").after;
    expect(added.anchors).toHaveLength(1);
    expect(added.anchors[0]).toMatchObject({ lineStart: 1, lineEnd: 1, quote: "Analyst: HBM3E yields improved in Q3." });
    // the new evidence quotes the submitted text (the proposal's source), and the attach cites the source the text declared
    expect((await h.repo.getSource(added.anchors[0].sourceId)).content).toContain("Analyst: HBM3E yields improved in Q3.");
    const cited = entries.find((e) => e.entityType === "anchor" && e.kind === "added").after;
    expect(cited).toMatchObject({ nodeId: ids.e1, sourceId: "s_note", lineStart: 1, lineEnd: 1, quote: "Analyst: HBM3E yields improved in Q3." });
    expect((await h.repo.getSource("s_note")).name).toBe("analyst.txt");

    // accept the edge with its dependencies: the new evidence node comes with it, as ONE revision; the other six stay pending
    const headBefore = (await h.json("/revisions/head")).body;
    const decided = await h.post(`/proposals/${proposalId}/decisions`, { accept: [link.id], includeDependencies: true, idempotencyKey: "ac2-accept-1" });
    expect(decided.status, JSON.stringify(decided.body).slice(0, 600)).toBe(200);
    expect(decided.body.includedDependencies).toEqual([evidence.id]);
    expect(decided.body.revision.seq).toBe(headBefore.seq + 1);
    const detail = (await h.json(`/revisions/${decided.body.revision.seq}`)).body;
    const changes = (detail.changes as Array<any>).map((c) => `${c.entityType}:${c.changeKind}`).sort();
    expect(changes, "the revision holds exactly the selected ops and their dependency").toEqual(["edge:created", "node:created"]);
    const graph = (await h.json("/graph")).body;
    const titles = graph.nodes.map((n: any) => n.title);
    expect(titles).toContain("HBM3E yields improved");
    // what was not selected is still as it was
    expect(titles).toContain("Obsolete question");
    expect(titles).toContain("Merge source");
    expect(graph.nodes.find((n: any) => n.id === ids.b).confidence).not.toBe(0.3);
    expect(graph.nodes.find((n: any) => n.id === ids.parked).status).toBe("parked");
    // untouched nodes keep their authorship
    const after = await h.snap();
    const authorshipAfter = JSON.stringify(after.nodes.filter((n: any) => snapshot.nodes.some((o: any) => o.id === n.id)).map((n: any) => [n.id, n.attribution, n.claimAttribution]));
    expect(authorshipAfter).toBe(authorshipBefore);
    // the proposal is still open with the remaining ops
    const remaining = (await h.json(`/proposals/${proposalId}`)).body;
    expect(remaining.proposal?.status ?? remaining.status).toBe("open");

    // reject the removal, accept everything else: a second revision without it
    const removal = byKind("remove_node");
    const rest = await h.post(`/proposals/${proposalId}/decisions`, { reject: [removal.id], accept: "all", idempotencyKey: "ac2-accept-2" });
    expect(rest.status, JSON.stringify(rest.body).slice(0, 600)).toBe(200);
    expect(rest.body.revision.seq).toBe(decided.body.revision.seq + 1);
    const final = (await h.json("/graph")).body;
    expect(final.nodes.map((n: any) => n.title)).toContain("Obsolete question");
    expect(final.nodes.map((n: any) => n.title)).not.toContain("Merge source");
    expect(final.nodes.find((n: any) => n.id === ids.b).confidence).toBe(0.3);
    expect(final.nodes.find((n: any) => n.id === ids.parked).status).toBe("open");
  });
});

describe("#17 AC4 (non-UI) — an AI-submitted document is reviewed through the same path", () => {
  const aiDocument = async (h: Awaited<ReturnType<typeof harness>>) => {
    const exported = await (await h.call("/interchange/snapshot?deterministic=1&encoding=egdl&profile=readable")).text();
    const lines = exported.split("\n");
    // the submitter header, then one new hypothesis supported by an existing node
    const body = [lines[0], 'generator ai "outline-agent"', ...lines.slice(1)].join("\n").trimEnd();
    return `${body}\n\nnode ai-1 hypothesis "AI suggested hypothesis"\n  confidence 0.4\n  claim personal\n\nedge ai-e1 ai-1 supports ${h.ids.a}\n`;
  };

  it("is a draft attributed to the AI (never personal), nothing is committed until a human accepts, and a discard leaves no trace", async () => {
    const h = await harness();
    const text = await aiDocument(h);
    const before = await h.accepted();

    const preview = await h.text("/interchange/validate?preview=1", text);
    expect(preview.status, JSON.stringify(preview.body).slice(0, 700)).toBe(200);
    expect(preview.body.status, JSON.stringify(preview.body.diagnostics).slice(0, 700)).toBe("valid");
    expect(await h.accepted()).toBe(before);

    const created = await h.text("/interchange/imports", text, { "idempotency-key": "ai-1" });
    expect(created.status, JSON.stringify(created.body).slice(0, 700)).toBe(201);
    expect(await h.accepted()).toBe(before);
    expect(created.body.lossReport.map((l: any) => l.code ?? l.kind)).toContain("claim_not_personal");
    const proposalId = created.body.proposal.id as string;
    const diff = (await h.json(`/proposals/${proposalId}/diff`)).body;
    const added = (diff.proposed.entries as Array<any>).find((e) => e.entityType === "node" && e.kind === "added");
    expect(added.after.title).toBe("AI suggested hypothesis");
    expect(added.after.provenance.generationType).not.toBe("human");
    expect(added.after.claimAttribution.origin).toBe("ai"); // the text said `claim personal`; the submitter is an AI

    // a discard leaves the accepted graph exactly as it was
    const discarded = await h.post(`/proposals/${proposalId}/discard`, {});
    expect(discarded.status, JSON.stringify(discarded.body).slice(0, 300)).toBe(200);
    expect(await h.accepted()).toBe(before);

    // submitted again and accepted: the node enters the graph attributed to the AI, approved by a human decision
    const again = await h.text("/interchange/imports", text, { "idempotency-key": "ai-2" });
    expect(again.status, JSON.stringify(again.body).slice(0, 400)).toBe(201);
    const accept = await h.post(`/proposals/${again.body.proposal.id}/decisions`, { accept: "all", idempotencyKey: "ai-accept" });
    expect(accept.status, JSON.stringify(accept.body).slice(0, 500)).toBe(200);
    const node = (await h.json("/graph")).body.nodes.find((n: any) => n.title === "AI suggested hypothesis");
    expect(node).toBeDefined();
    const exported = JSON.parse(await (await h.call("/interchange/snapshot?deterministic=1")).text());
    const stored = exported.nodes.find((n: any) => n.title === "AI suggested hypothesis");
    expect(stored.attribution.authorship).toBe("ai");
    expect(stored.claimAttribution.origin).toBe("ai");
  });
});

describe("#17 pilot P2 — a text edit is reviewed, not applied", () => {
  it("an edited readable export changes nothing until a decision, then one revision holds only the selected op", async () => {
    const h = await harness();
    const exported = await (await h.call("/interchange/snapshot?deterministic=1&encoding=egdl&profile=readable")).text();
    const edit = (title: string, field: string, value: string) =>
      exported.replace(new RegExp(`(node \\S+ \\w+ "${title}"\\n(?:  .*\\n)*?  ${field}) .*\\n`), `$1 ${value}\n`);
    const edited = edit("Obsolete question", "body", '"revised by hand"').replace(
      /(node \S+ question "Merge target"\n(?:  .*\n)*?  confidence) null\n/,
      "$1 0.9\n",
    );
    expect(edited).not.toBe(exported);
    const authorshipBefore = JSON.stringify((await h.snap()).nodes.map((n: any) => [n.id, n.attribution, n.claimAttribution]));
    const before = await h.accepted();

    const created = await h.text("/interchange/imports", edited, { "idempotency-key": "p2-1" });
    expect(created.status, JSON.stringify(created.body).slice(0, 600)).toBe(201);
    expect(created.body.counts.operations).toBe(2);
    expect(await h.accepted()).toBe(before);

    const draft = (await h.json(`/proposals/${created.body.proposal.id}`)).body;
    const ops = (draft.operations ?? draft.proposal?.operations) as Array<any>;
    const confidence = ops.find((o) => o.op.kind === "update_node" && o.op.set?.confidence === 0.9);
    expect(confidence, JSON.stringify(ops).slice(0, 600)).toBeDefined();
    const headSeq = (await h.json("/revisions/head")).body.seq;
    const decided = await h.post(`/proposals/${created.body.proposal.id}/decisions`, { accept: [confidence.id], idempotencyKey: "p2-accept" });
    expect(decided.status, JSON.stringify(decided.body).slice(0, 500)).toBe(200);
    expect(decided.body.revision.seq).toBe(headSeq + 1);
    const detail = (await h.json(`/revisions/${decided.body.revision.seq}`)).body;
    expect((detail.changes as Array<any>).map((c) => `${c.entityType}:${c.changeKind}`)).toEqual(["node:updated"]);
    const nodes = (await h.json("/graph")).body.nodes as Array<any>;
    expect(nodes.find((n) => n.title === "Merge target").confidence).toBe(0.9);
    expect(nodes.find((n) => n.title === "Obsolete question").body).not.toBe("revised by hand");
    // authorship of every other node is as it was
    const after = (await h.snap()).nodes.filter((n: any) => n.title !== "Merge target");
    const sameOthers = JSON.stringify((JSON.parse(authorshipBefore) as Array<any>).filter(([id]) => after.some((n: any) => n.id === id)));
    expect(JSON.stringify(after.map((n: any) => [n.id, n.attribution, n.claimAttribution]))).toBe(sameOthers);
  });
});
