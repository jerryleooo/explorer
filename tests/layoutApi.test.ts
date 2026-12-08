import { describe, expect, test } from "vitest";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import app from "../worker/index";
import { D1Shim } from "./d1Shim";

function makeEnv(shim: D1Shim): Env {
  return { DB: shim.asD1Database() } as unknown as Env;
}

async function req(env: Env, method: string, path: string, body?: unknown) {
  const res = await app.request(
    `http://local${path}`,
    {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe("AC3 & AC6: PATCH /api/layout batching, pin hard-constraint, validation, and zero knowledge revisions", () => {
  test("AC3: PATCH /api/layout rejects non-finite coordinates with 400 and enforces respectPins SQL guard", async () => {
    const shim = new D1Shim();
    const env = makeEnv(shim);

    const a = await req(env, "POST", "/api/nodes", { type: "question", title: "Pinned anchor", x: 100, y: 200, pinned: true });
    const b = await req(env, "POST", "/api/nodes", { type: "hypothesis", title: "Unpinned child", x: 400, y: 200, pinned: false });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    // Reject invalid / non-finite coordinates
    const bad1 = await req(env, "PATCH", "/api/layout", { updates: [{ id: b.body.node.id, x: "bad", y: 10 }] });
    expect(bad1.status).toBe(400);
    const bad2 = await req(env, "PATCH", "/api/layout", { updates: "not-an-array" });
    expect(bad2.status).toBe(400);

    // With respectPins: true (default), pinned node A is untouched while unpinned node B updates
    const res = await req(env, "PATCH", "/api/layout", {
      updates: [
        { id: a.body.node.id, x: 999, y: 999 },
        { id: b.body.node.id, x: 520, y: 260 },
      ],
      respectPins: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);

    const g = await req(env, "GET", "/api/graph");
    const nodeA = g.body.nodes.find((n: { id: string }) => n.id === a.body.node.id);
    const nodeB = g.body.nodes.find((n: { id: string }) => n.id === b.body.node.id);
    expect(nodeA.x).toBe(100);
    expect(nodeA.y).toBe(200);
    expect(nodeA.pinned).toBe(true);
    expect(nodeB.x).toBe(520);
    expect(nodeB.y).toBe(260);
  });

  test("AC6: PATCH /api/layout handles >100 nodes without exceeding D1 100-bind limit and creates 0 knowledge revisions", async () => {
    const shim = new D1Shim();
    const env = makeEnv(shim);
    const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));

    // Create 125 nodes (exceeds D1's 100-bind-param limit if not chunked)
    const ids: string[] = [];
    for (let i = 0; i < 125; i++) {
      const created = await repo.createNode({ type: "evidence", title: `Node ${i}`, domain: "Scale" });
      ids.push(created.node.id);
    }

    // Set a frontier on node 0 to verify layout writes never bump last_explored_at
    const withFrontier = await repo.setFrontier(ids[0]!, { potential: "high", nextAction: "Check" });
    const frontierTsBefore = withFrontier.frontier!.lastExploredAt;
    const headBefore = await repo.getHead();
    const cursorBefore = await repo.getCursor("last_seen");
    const nodeRevsBefore = await repo.listRevisions(ids[0]!);

    const updates = ids.map((id, idx) => ({ id, x: idx * 24, y: (idx % 10) * 96 }));
    const res = await req(env, "PATCH", "/api/layout", { updates, respectPins: true });
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(125);

    // Pure single-node PATCH { x, y } also creates 0 revisions and 0 frontier touch
    const singleRes = await req(env, "PATCH", `/api/nodes/${ids[0]}`, { x: 888, y: 444 });
    expect(singleRes.status).toBe(200);

    const headAfter = await repo.getHead();
    const cursorAfter = await repo.getCursor("last_seen");
    const nodeRevsAfter = await repo.listRevisions(ids[0]!);
    const node0After = await repo.getNode(ids[0]!);

    expect(headAfter.seq).toBe(headBefore.seq);
    expect(cursorAfter.revisionSeq).toBe(cursorBefore.revisionSeq);
    expect(nodeRevsAfter.length).toBe(nodeRevsBefore.length);
    expect(node0After!.frontier!.lastExploredAt).toBe(frontierTsBefore);
    expect(node0After!.x).toBe(888);
    expect(node0After!.y).toBe(444);
  });

  test("AC6: PATCH /api/layout works on open-proposal draft nodes and coordinates survive acceptance with 0 shift", async () => {
    const shim = new D1Shim();
    const env = makeEnv(shim);

    const patchRes = await req(env, "POST", "/api/patches", {
      domain: "Semiconductors",
      operations: [
        {
          opId: "op-draft-1",
          kind: "add_node",
          node: { id: "draft-n1", type: "hypothesis", title: "Draft positioned before accept" },
        },
      ],
    });
    expect(patchRes.status).toBe(201);
    const propId = patchRes.body.proposal.id;

    // Position the draft node via PATCH /api/layout
    const layoutRes = await req(env, "PATCH", "/api/layout", {
      updates: [{ id: "draft-n1", x: 640, y: 320 }],
      respectPins: true,
    });
    expect(layoutRes.status).toBe(200);
    expect(layoutRes.body.updated).toBe(1);

    // Accept the proposal; committed node retains exact (640, 320)
    const dec = await req(env, "POST", `/api/proposals/${propId}/decisions`, {
      accept: "all",
      idempotencyKey: "accept-draft-n1",
    });
    expect(dec.status).toBe(200);

    const g = await req(env, "GET", "/api/graph");
    const committed = g.body.nodes.find((n: { id: string }) => n.id === "draft-n1");
    expect(committed.x).toBe(640);
    expect(committed.y).toBe(320);
  });
});
