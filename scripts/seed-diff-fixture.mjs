#!/usr/bin/env node
/**
 * Graph Diff workspace fixtures (#7). Everything is created through the HTTP API
 * on an isolated local D1; nothing here is read by the application.
 *
 *   node scripts/seed-diff-fixture.mjs --base http://localhost:5173 --profile small
 *   node scripts/seed-diff-fixture.mjs --base http://localhost:5173 --profile large
 *   node scripts/seed-diff-fixture.mjs --print-titles
 */

/* ------------------------------------------------------------------ content */

export const SMALL = {
  domain: "Semiconductors",
  otherDomain: "Cross-chain",
  titles: {
    q: "HBM 供给会一直紧张吗？Will HBM supply stay tight?",
    h: "CoWoS 封装产能限制了 HBM 爬坡",
    hAfter: "CoWoS 与良率共同限制 HBM 爬坡 (packaging and yield)",
    e1: "TSMC CoWoS lines are fully booked",
    e2: "SK hynix 12-high yield 提升慢于预期",
    r: "液冷会成为下一个瓶颈吗？Is liquid cooling next?",
    x: "Packaging capacity is the real constraint",
    y: "过时的 2024 产能预测 (stale forecast)",
    u1: "跨链结算延迟能套利吗？Solver latency arbitrage",
    u2: "Solvers underprice slow-finality chains",
  },
  importName: "meeting-notes.md",
  importContent: [
    "# 供应链周会纪要",
    "",
    "## Question: Does substrate supply gate HBM shipments?",
    "- Evidence: ABF 载板交期仍然是 20 周以上",
  ].join("\n"),
  quotes: {
    e2: "> SupplyChain: SK hynix 12-high 良率爬坡慢于预期",
    attach: "> SupplyChain: CoWoS booked through next year",
  },
};

export const LARGE_DOMAINS = ["Semiconductors 半导体", "Energy 能源", "Cross-chain 跨链", "Biotech 生物", "Robotics 机器人"];

const LARGE_TOPICS = ["供给", "demand", "良率", "pricing", "延迟", "capex", "政策", "latency"];

export function largeTitle(domainIndex, level, index) {
  return `${LARGE_DOMAINS[domainIndex].split(" ")[1]} L${level} · ${LARGE_TOPICS[(level + index) % LARGE_TOPICS.length]} #${domainIndex}-${level}-${index}`;
}

export const LARGE_CHANGE_TITLES = {
  addA: "深层新证据：高温老化失效 (deep branch A)",
  addB: "Deep branch B: 新的反例 relayer outage",
  removed: "Obsolete leaf 已废弃的叶子节点",
  shared: "共享假设 shared multi-parent claim",
  sharedAfter: "共享假设（已修订）shared claim, revised",
  draftA: "待审：分支 A 的追加实验 pending experiment",
  draftB: "待审：分支 B 的追加发现 pending finding",
};

export function fixtureTitles() {
  return [...Object.values(SMALL.titles), ...Object.values(LARGE_CHANGE_TITLES), ...Object.values(SMALL.quotes)];
}

/* ------------------------------------------------------------------ client */

export function httpApi(base) {
  const root = `${base.replace(/\/$/, "")}/api`;
  return async (method, path, body) => {
    const res = await fetch(`${root}${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}

/** Wraps a raw {status, body} client: any non-2xx answer aborts the seed. */
function strict(api) {
  return async (method, path, body) => {
    const res = await api(method, path, body);
    if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
}

const head = async (call) => (await call("GET", "/revisions/head")).seq;

export async function createPatch(api, patch) {
  return strict(api)("POST", "/patches", { idempotencyKey: crypto.randomUUID(), ...patch });
}

/** Accepts everything, confirming each cross-perspective merge or attach exactly as the server reports it. */
export async function acceptAll(api, proposalId, key) {
  const confirmations = [];
  for (let round = 0; round < 10; round++) {
    const path = `/proposals/${proposalId}/decisions`;
    const res = await api("POST", path, { accept: "all", idempotencyKey: key, ...(confirmations.length > 0 ? { confirmMergeConflicts: confirmations } : {}) });
    if (res.status === 409 && res.body?.code === "ATTRIBUTION_CONFLICT") {
      for (const pair of res.body.pairs) {
        const next = { fromId: pair.fromId, intoId: pair.intoId, opId: pair.opId, from: pair.from, into: pair.into };
        const at = confirmations.findIndex((c) => c.opId === next.opId);
        if (at >= 0) confirmations[at] = next;
        else confirmations.push(next);
      }
      continue;
    }
    if (res.status >= 300) throw new Error(`POST ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  }
  throw new Error("confirmations did not converge");
}

/* ------------------------------------------------------------------ small */

export async function seedSmallBase(api, run = "s") {
  const call = strict(api);
  const t = SMALL.titles;
  const make = async (type, title, x, y, domain = SMALL.domain, extra = {}) =>
    (await call("POST", "/nodes", { type, title, domain, x, y, claimAttribution: { origin: "personal" }, ...extra })).node.id;
  const link = async (sourceId, targetId, type) => (await call("POST", "/edges", { sourceId, targetId, type })).id;

  const ids = {};
  ids.q = await make("question", t.q, 0, 0);
  ids.h = await make("hypothesis", t.h, 340, 0, SMALL.domain, { body: "Initial thesis: 封装是唯一瓶颈。" });
  ids.e1 = await make("evidence", t.e1, 340, 170);
  ids.r = await make("question", t.r, 0, 330);
  ids.x = await make("hypothesis", t.x, 680, 0);
  ids.y = await make("finding", t.y, 680, 170);
  ids.u1 = await make("question", t.u1, 0, 620, SMALL.otherDomain);
  ids.u2 = await make("hypothesis", t.u2, 340, 620, SMALL.otherDomain);

  const edges = {};
  edges.qh = await link(ids.q, ids.h, "led_to");
  edges.e1h = await link(ids.e1, ids.h, "supports");
  edges.qr = await link(ids.q, ids.r, "led_to");
  edges.hx = await link(ids.h, ids.x, "led_to");
  edges.xe1 = await link(ids.x, ids.e1, "requires");
  edges.hy = await link(ids.h, ids.y, "led_to");
  edges.u = await link(ids.u1, ids.u2, "led_to");

  await call("PATCH", `/nodes/${ids.r}`, { status: "parked", stopNote: "等 Q2 数据" });
  await call("PUT", `/nodes/${ids.r}/frontier`, { potential: "medium", uncertainty: "high", nextAction: "Wait for Q2" });

  const imported = await call("POST", "/imports", {
    kind: "markdown",
    origin: "external",
    name: SMALL.importName,
    content: SMALL.importContent,
    domain: SMALL.domain,
    extractor: "structural",
  });
  await acceptAll(api, imported.id, `${run}-import`);

  const baseSeq = await head(call);
  await call("POST", "/cursors/last_seen/ack", { revisionSeq: baseSeq });
  return { run, ids, edges, baseSeq, importedProposalId: imported.id };
}

/** B1: one typed patch exercising every kind of change. */
export function smallB1(seed) {
  const { run, ids, edges } = seed;
  const t = SMALL.titles;
  const op = (name) => `${run}-b1-${name}`;
  return {
    source: { kind: "markdown", origin: "external", name: `${run}-supply-chain.md`, content: `${SMALL.quotes.e2}\n${SMALL.quotes.attach}` },
    domain: SMALL.domain,
    operations: [
      {
        opId: op("e2"),
        kind: "add_node",
        node: {
          id: `${run}-e2`,
          type: "evidence",
          title: t.e2,
          domain: SMALL.domain,
          generationType: "ai_extracted",
          claimAttribution: { origin: "external", speaker: "SupplyChain" },
          anchor: { lineStart: 1, lineEnd: 1, quote: SMALL.quotes.e2 },
          x: 340,
          y: -170,
        },
      },
      {
        opId: op("e2h"),
        kind: "add_edge",
        edge: { id: `${run}-edge-e2h`, sourceId: `${run}-e2`, targetId: ids.h, type: "supports", generationType: "ai_extracted" },
        dependsOn: [op("e2")],
      },
      { opId: op("qe1"), kind: "add_edge", edge: { id: `${run}-edge-qe1`, sourceId: ids.q, targetId: ids.e1, type: "led_to" } },
      { opId: op("h"), kind: "update_node", nodeId: ids.h, set: { title: t.hAfter, body: "封装与良率共同限制。", confidence: 0.8 } },
      { opId: op("merge"), kind: "merge_nodes", fromId: ids.x, intoId: ids.h },
      { opId: op("rm-edge"), kind: "remove_edge", edgeId: edges.hy },
      { opId: op("rm-y"), kind: "remove_node", nodeId: ids.y, dependsOn: [op("rm-edge")] },
      { opId: op("r-status"), kind: "set_status", nodeId: ids.r, status: "open", stopNote: null },
      {
        opId: op("r-frontier"),
        kind: "set_frontier",
        nodeId: ids.r,
        set: { potential: "high", uncertainty: "medium", nextAction: "Check Q2 shipments", blockedBy: null, reopenCondition: null },
      },
      {
        opId: op("attach"),
        kind: "attach_source",
        nodeId: ids.e1,
        anchor: { lineStart: 2, lineEnd: 2, quote: SMALL.quotes.attach },
        claimAttribution: { origin: "external", speaker: "SupplyChain" },
      },
    ],
  };
}

/** B2: nothing but a new link between two existing nodes. */
export function smallB2(seed) {
  const { run, ids } = seed;
  return {
    source: { kind: "text", origin: "external", name: `${run}-link-only.md`, content: "液冷与封装相关" },
    domain: SMALL.domain,
    operations: [{ opId: `${run}-b2-link`, kind: "add_edge", edge: { id: `${run}-edge-hr`, sourceId: ids.h, targetId: ids.r, type: "requires" } }],
  };
}

export async function seedSmall(api, run = `s${Date.now().toString(36)}`) {
  const call = strict(api);
  const seed = await seedSmallBase(api, run);
  const b1 = await createPatch(api, smallB1(seed));
  const b2 = await createPatch(api, smallB2(seed));
  const b3 = await call("POST", "/imports", {
    kind: "markdown",
    origin: "external",
    name: SMALL.importName,
    content: SMALL.importContent,
    domain: SMALL.domain,
    extractor: "structural",
  });
  return {
    profile: "small",
    ...seed,
    proposals: { b1: b1.proposal.id, b2: b2.proposal.id, b3: b3.id },
    b3Status: b3.status,
    headSeq: await head(call),
    stats: (await call("GET", "/graph").then((g) => ({ nodes: g.nodes.length, edges: g.edges.length }))),
  };
}

/* ------------------------------------------------------------------ large */

const LEVELS = 12;
/** Nodes per level in each domain's tree; 5 domains x 217 = 1085 nodes. */
const WIDTHS = [1, 3, 6, 12, 20, 25, 25, 25, 25, 25, 25, 25];
const BATCH = 80;

export async function seedLarge(api, run = `l${Date.now().toString(36)}`) {
  const call = strict(api);
  const id = (d, level, i) => `${run}-${d}-${level}-${i}`;
  const operations = [];
  let edgeCount = 0;
  const edge = (sourceId, targetId, type = "led_to", dependsOn = []) => {
    const edgeId = `${run}-edge-${edgeCount++}`;
    operations.push({ opId: `${run}-op-${edgeId}`, kind: "add_edge", edge: { id: edgeId, sourceId, targetId, type }, dependsOn });
    return edgeId;
  };
  const node = (nodeId, title, domain, x, y, type = "hypothesis") =>
    operations.push({ opId: `${run}-op-${nodeId}`, kind: "add_node", node: { id: nodeId, type, title, domain, x, y } });

  for (let d = 0; d < LARGE_DOMAINS.length; d++) {
    for (let level = 0; level < LEVELS; level++) {
      for (let i = 0; i < WIDTHS[level]; i++) {
        node(id(d, level, i), largeTitle(d, level, i), LARGE_DOMAINS[d], level * 320, d * 3400 + i * 130, level === 0 ? "question" : "hypothesis");
        if (level > 0) {
          const parent = Math.floor((i * WIDTHS[level - 1]) / WIDTHS[level]);
          edge(id(d, level - 1, parent), id(d, level, i), "led_to", [`${run}-op-${id(d, level, i)}`]);
        }
      }
    }
    // A cycle and a cross-link inside each domain, plus a disconnected node.
    edge(id(d, 8, 3), id(d, 5, 3), "similar_to");
    edge(id(d, 6, 20), id(d, 6, 2), "supports");
    node(`${run}-lonely-${d}`, `${LARGE_DOMAINS[d].split(" ")[1]} 孤立笔记 island #${d}`, LARGE_DOMAINS[d], -420, d * 3400);
  }
  // Shared multi-parent node under two branches of the first domain.
  const shared = `${run}-shared`;
  node(shared, LARGE_CHANGE_TITLES.shared, LARGE_DOMAINS[0], 12 * 320, 12 * 130);
  edge(id(0, 11, 2), shared);
  edge(id(0, 11, 22), shared);
  // The leaf that will later be removed.
  const doomed = `${run}-doomed`;
  node(doomed, LARGE_CHANGE_TITLES.removed, LARGE_DOMAINS[3], 12 * 320, 3 * 3400 + 24 * 130, "finding");
  const doomedEdge = edge(id(3, 11, 24), doomed);

  // Dependencies always point at ops of the same or an earlier batch: nodes of a batch go first.
  const nodeOps = operations.filter((op) => op.kind === "add_node");
  const edgeOps = operations.filter((op) => op.kind === "add_edge").map((op) => ({ ...op, dependsOn: [] }));
  let batch = 0;
  for (const list of [nodeOps, edgeOps]) {
    for (let start = 0; start < list.length; start += BATCH) {
      const created = await createPatch(api, {
        source: { kind: "text", origin: "external", name: `${run}-bulk-${batch}.md`, content: `bulk ${batch}` },
        operations: list.slice(start, start + BATCH),
      });
      await acceptAll(api, created.proposal.id, `${run}-bulk-${batch}`);
      batch++;
    }
  }

  const ackSeq = await head(call);
  await call("POST", "/cursors/last_seen/ack", { revisionSeq: ackSeq });

  // Accepted changes since the acknowledgement, in two distant deep branches.
  const branchA = id(0, 11, 2);
  const branchB = id(3, 11, 20);
  const accepted = await createPatch(api, {
    source: {
      kind: "markdown",
      origin: "external",
      name: `${run}-field-report.md`,
      content: "> Lab: 高温老化失效\n> Ops: relayer outage\n> Ops: cross-domain settlement note\n> Lab: 旧结论已废弃",
    },
    operations: [
      {
        opId: `${run}-acc-a`,
        kind: "add_node",
        node: {
          id: `${run}-new-a`,
          type: "evidence",
          title: LARGE_CHANGE_TITLES.addA,
          domain: LARGE_DOMAINS[0],
          x: 12 * 320,
          y: 2 * 130,
          anchor: { lineStart: 1, lineEnd: 1, quote: "> Lab: 高温老化失效" },
        },
      },
      { opId: `${run}-acc-a-edge`, kind: "add_edge", edge: { id: `${run}-edge-new-a`, sourceId: branchA, targetId: `${run}-new-a`, type: "led_to" }, dependsOn: [`${run}-acc-a`] },
      {
        opId: `${run}-acc-b`,
        kind: "add_node",
        node: {
          id: `${run}-new-b`,
          type: "finding",
          title: LARGE_CHANGE_TITLES.addB,
          domain: LARGE_DOMAINS[3],
          x: 12 * 320,
          y: 3 * 3400 + 20 * 130,
          anchor: { lineStart: 2, lineEnd: 2, quote: "> Ops: relayer outage" },
        },
      },
      { opId: `${run}-acc-b-edge`, kind: "add_edge", edge: { id: `${run}-edge-new-b`, sourceId: branchB, targetId: `${run}-new-b`, type: "led_to" }, dependsOn: [`${run}-acc-b`] },
      // Edge-only change between two existing nodes.
      { opId: `${run}-acc-link`, kind: "add_edge", edge: { id: `${run}-edge-only`, sourceId: id(3, 10, 20), targetId: id(3, 11, 21), type: "supports" } },
      { opId: `${run}-acc-rm-edge`, kind: "remove_edge", edgeId: doomedEdge },
      { opId: `${run}-acc-rm`, kind: "remove_node", nodeId: doomed, dependsOn: [`${run}-acc-rm-edge`] },
      { opId: `${run}-acc-shared`, kind: "update_node", nodeId: shared, set: { title: LARGE_CHANGE_TITLES.sharedAfter } },
      // Evidence next to the link-only and removal sites, so every region has a quote to read.
      { opId: `${run}-acc-quote-cross`, kind: "attach_source", nodeId: id(3, 10, 22), anchor: { lineStart: 3, lineEnd: 3, quote: "> Ops: cross-domain settlement note" } },
      { opId: `${run}-acc-quote-doomed`, kind: "attach_source", nodeId: id(3, 11, 24), anchor: { lineStart: 4, lineEnd: 4, quote: "> Lab: 旧结论已废弃" } },
      // Cross-domain edge.
      { opId: `${run}-acc-cross`, kind: "add_edge", edge: { id: `${run}-edge-cross`, sourceId: id(0, 10, 2), targetId: id(3, 10, 22), type: "similar_to" } },
    ],
  });
  await acceptAll(api, accepted.proposal.id, `${run}-accepted-changes`);

  const draft = await createPatch(api, {
    source: { kind: "markdown", origin: "external", name: `${run}-pending.md`, content: "> Lab: 追加实验\n> Ops: 追加发现" },
    operations: [
      {
        opId: `${run}-draft-a`,
        kind: "add_node",
        node: {
          id: `${run}-draft-a`,
          type: "experiment",
          title: LARGE_CHANGE_TITLES.draftA,
          domain: LARGE_DOMAINS[0],
          x: 12 * 320,
          y: 4 * 130,
          anchor: { lineStart: 1, lineEnd: 1, quote: "> Lab: 追加实验" },
        },
      },
      { opId: `${run}-draft-a-edge`, kind: "add_edge", edge: { id: `${run}-edge-draft-a`, sourceId: id(0, 11, 3), targetId: `${run}-draft-a`, type: "led_to" }, dependsOn: [`${run}-draft-a`] },
      {
        opId: `${run}-draft-b`,
        kind: "add_node",
        node: {
          id: `${run}-draft-b`,
          type: "finding",
          title: LARGE_CHANGE_TITLES.draftB,
          domain: LARGE_DOMAINS[3],
          x: 12 * 320,
          y: 3 * 3400 + 18 * 130,
          anchor: { lineStart: 2, lineEnd: 2, quote: "> Ops: 追加发现" },
        },
      },
      { opId: `${run}-draft-b-edge`, kind: "add_edge", edge: { id: `${run}-edge-draft-b`, sourceId: id(3, 11, 18), targetId: `${run}-draft-b`, type: "led_to" }, dependsOn: [`${run}-draft-b`] },
    ],
  });

  const graph = await call("GET", "/graph");
  return {
    profile: "large",
    run,
    ackSeq,
    headSeq: await head(call),
    proposals: { accepted: accepted.proposal.id, draft: draft.proposal.id },
    ids: { unrelated: id(1, 3, 4), branchA, branchB, shared, doomed },
    stats: { nodes: graph.nodes.length, edges: graph.edges.length, domains: LARGE_DOMAINS.length, levels: LEVELS },
  };
}

/* ------------------------------------------------------------------ CLI */

async function main(argv) {
  if (argv.includes("--print-titles")) {
    console.log(fixtureTitles().join("\n"));
    return;
  }
  const flag = (name, fallback) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : fallback;
  };
  const profile = flag("--profile", "small");
  if (profile !== "small" && profile !== "large") throw new Error(`unknown profile ${profile}`);
  const api = httpApi(flag("--base", "http://localhost:5173"));
  const result = profile === "small" ? await seedSmall(api) : await seedLarge(api);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
