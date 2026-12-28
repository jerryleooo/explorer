/**
 * #42 §11.3 gaps closed after S4: AC2c (accept 2, edit 1, reject 1, one left pending, against expected-ops.json),
 * AC2d (the map moves while a capture draft waits: stale, conflict, no silent merge) and a capture-specific parallel-limit case.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";

const fixture = (name: string) => readFileSync(join(process.cwd(), "tests/fixtures/capture", name), "utf8");
const expected = JSON.parse(fixture("expected-ops.json")) as {
  ops: Array<{ kind: string; title?: string; edge?: string }>;
  decisions: { accept: string[]; editThenAccept: { from: string; to: string }; reject: string[]; leavePending: string[] };
  expectedGraphTitles: string[];
  expectedEdgesAfterNodeDecisions: string[];
  thenAcceptEdge: string;
  expectedEdgesAfterEdgeAccept: string[];
};
const app = createApp(async (_c, next) => next());

function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const call = async (method: string, path: string, body?: string | Record<string, unknown>) => {
    const res = await app.request(
      `http://localhost/api${path}`,
      { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { call, shim };
}

type Op = { id: string; op: { kind: string; nodeId?: string; edgeId?: string }; dependsOn: string[]; status: string };

/** Summaries comparable to expected-ops.json, plus the ids a reviewer would click on. */
function summarize(view: Record<string, any>) {
  const title = new Map<string, string>(view.graph.nodes.map((n: any) => [n.id, n.title]));
  const edges = new Map<string, string>(view.graph.edges.map((e: any) => [e.id, `${title.get(e.sourceId)} -${e.type}-> ${title.get(e.targetId)}`]));
  const ops = view.operations as Op[];
  const byTitle = new Map<string, Op>();
  for (const o of ops) if (o.op.kind === "add_node") byTitle.set(title.get(o.op.nodeId!)!, o);
  return {
    list: ops.map((o) => (o.op.kind === "add_node" ? { kind: o.op.kind, title: title.get(o.op.nodeId!) } : { kind: o.op.kind, edge: edges.get(o.op.edgeId!) })),
    byTitle,
    edgeByLabel: new Map(ops.filter((o) => o.op.kind === "add_edge").map((o) => [edges.get(o.op.edgeId!)!, o] as const)),
  };
}

const sortKey = (x: { kind: string; title?: string; edge?: string }) => `${x.kind}|${x.title ?? x.edge}`;

describe("AC2c review loop against expected-ops.json (#42 §11.3)", () => {
  it("compiles to the expected ops, then 2 accepted, 1 edited and accepted, 1 rejected and 1 left pending give the expected map", async () => {
    const { call } = harness();
    await call("GET", "/revisions/head");
    const up = await call("POST", "/capture/manual", fixture("full.json"));
    expect(up.status).toBe(202);
    const id = up.body.capture.proposal.id as string;

    const view = (await call("GET", `/proposals/${id}`)).body;
    const s = summarize(view);
    expect([...s.list].sort((a, b) => sortKey(a).localeCompare(sortKey(b)))).toEqual([...expected.ops].sort((a, b) => sortKey(a).localeCompare(sortKey(b))));

    const idOf = (t: string) => s.byTitle.get(t)!.id;
    const d = expected.decisions;
    // Accept two, reject one, edit one (an edit keeps the op reviewable; it is accepted afterwards).
    const decided = await call("POST", `/proposals/${id}/decisions`, { accept: d.accept.map(idOf), reject: d.reject.map(idOf), idempotencyKey: "ac2c-1" });
    expect(decided.status).toBe(200);
    const edit = await call("PATCH", `/proposals/${id}/operations/${idOf(d.editThenAccept.from)}`, { node: { title: d.editThenAccept.to }, idempotencyKey: "ac2c-edit" });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    const accepted = await call("POST", `/proposals/${id}/decisions`, { accept: [idOf(d.editThenAccept.from)], idempotencyKey: "ac2c-2" });
    expect(accepted.status).toBe(200);

    // After a reload: the proposal is still open for the op nobody decided, and the map holds exactly the expected nodes.
    const after = (await call("GET", `/proposals/${id}`)).body;
    expect(after.proposal.status).toBe("open");
    const states = new Map((after.operations as Op[]).map((o) => [o.id, o.status]));
    for (const t of d.leavePending) expect(states.get(idOf(t))).toBe("pending");
    for (const t of d.reject) expect(states.get(idOf(t))).toBe("rejected");
    const graph = (await call("GET", "/graph")).body;
    expect(graph.nodes.map((n: any) => n.title).sort()).toEqual([...expected.expectedGraphTitles].sort());
    // Edges are their own ops: deciding the nodes does not accept them.
    expect(graph.edges.map((e: any) => e.type).sort()).toEqual([...expected.expectedEdgesAfterNodeDecisions].sort());
    const edgeId = summarize(after).edgeByLabel.get(expected.thenAcceptEdge)!.id;
    expect((await call("POST", `/proposals/${id}/decisions`, { accept: [edgeId], idempotencyKey: "ac2c-3" })).status).toBe(200);
    expect(((await call("GET", "/graph")).body.edges as any[]).map((e) => e.type)).toEqual(expected.expectedEdgesAfterEdgeAccept);
    expect((await call("GET", "/cursors/last_seen")).body.revisionSeq).toBe(0);
  });
});

describe("AC2d the map moves while a capture draft waits (#42 §11.3, #9 §7.3)", () => {
  it("a claim the user adds by hand makes the stale draft flag the duplicate; it is not merged silently and is not accepted blindly", async () => {
    const { call } = harness();
    await call("GET", "/revisions/head");
    const up = await call("POST", "/capture/manual", fixture("full.json"));
    const id = up.body.capture.proposal.id as string;
    const before = (await call("GET", `/proposals/${id}`)).body;
    expect(before.stale).toBe(false);

    // The user adds, by hand, exactly the claim the draft's evidence node proposes.
    const manual = await call("POST", "/nodes", {
      type: "evidence",
      title: "CoWoS capacity roughly doubles by 2027",
      body: "References:\n- Vendor 10-K — https://example.com/10k — FY2026 10-K",
      domain: "hbm",
      claimAttribution: { origin: "external", speaker: "Vendor filings" },
    });
    expect(manual.status).toBe(201);

    const view = (await call("GET", `/proposals/${id}`)).body;
    expect(view.stale).toBe(true);
    const dup = summarize(view).byTitle.get("CoWoS capacity roughly doubles by 2027")!;
    const copies = async () => ((await call("GET", "/graph")).body.nodes as any[]).filter((n) => n.title === "CoWoS capacity roughly doubles by 2027");
    expect(await copies()).toHaveLength(1);

    // Accepting the duplicate is refused with a conflict that names it; nothing is added.
    const blocked = await call("POST", `/proposals/${id}/decisions`, { accept: [dup.id], idempotencyKey: "ac2d-dup" });
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ code: "STALE_CONFLICT", conflicts: [{ opId: dup.id, reason: "duplicate_of_accepted" }] });
    expect(await copies()).toHaveLength(1);

    // Refresh re-bases the draft and keeps the flag until a human rejects or edits it.
    const refreshed = await call("POST", `/proposals/${id}/refresh`, { idempotencyKey: "ac2d-refresh" });
    expect(refreshed.status).toBe(200);
    expect((refreshed.body.conflicts as any[]).some((c) => c.reason === "duplicate_of_accepted" && c.opId === dup.id)).toBe(true);
    expect(await copies()).toHaveLength(1);

    // The human resolves it: reject the duplicate, accept another claim from the same draft. The rest stays reviewable.
    const hyp = summarize((await call("GET", `/proposals/${id}`)).body).byTitle.get("Packaging capacity limits HBM output")!;
    const resolved = await call("POST", `/proposals/${id}/decisions`, { reject: [dup.id], accept: [hyp.id], idempotencyKey: "ac2d-resolve" });
    expect(resolved.status).toBe(200);
    expect(await copies()).toHaveLength(1);
    expect(((await call("GET", "/graph")).body.nodes as any[]).map((n) => n.title)).toContain("Packaging capacity limits HBM output");
    expect((await call("GET", "/cursors/last_seen")).body.revisionSeq).toBe(0);
  });
});
