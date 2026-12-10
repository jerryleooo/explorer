// Seeds the #29 sample workspace through the public HTTP API (ordinary manual edits, no AI), and only into an instance
// that reports `demo: true`. Used by scripts/demo.mjs; the seed itself is evals/product-demo/agent-harness-trail/demo-seed.json.
import { readFileSync } from "node:fs";

const SEED_PATH = "evals/product-demo/agent-harness-trail/demo-seed.json";

export async function waitForDemo(base, { timeoutMs = 120_000 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`${base}/api/capabilities`);
      if (res.ok) return res.json();
    } catch {
      /* not up yet */
    }
    if (Date.now() > until) throw new Error(`demo server did not come up at ${base}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function call(base, method, path, body) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

/** Returns "seeded", or "kept" when the workspace already has nodes (never touches existing data). */
export async function seedDemo(base) {
  const caps = await waitForDemo(base);
  if (caps.demo !== true) throw new Error("refusing to seed: this server is not the sample-workspace entry (capabilities.demo is not true)");
  const existing = await call(base, "GET", "/graph");
  if (existing.nodes.length > 0) return "kept";
  const seed = JSON.parse(readFileSync(SEED_PATH, "utf8"));
  const session = await call(base, "POST", "/sessions", { title: seed.label });
  const ids = new Map();
  for (const n of seed.nodes) {
    const { node } = await call(base, "POST", "/nodes", { type: n.type, title: n.title, domain: seed.domain, claimAttribution: seed.attribution });
    ids.set(n.key, node.id);
    if (n.frontier) await call(base, "PUT", `/nodes/${node.id}/frontier`, n.frontier);
  }
  for (const e of seed.edges) await call(base, "POST", "/edges", { sourceId: ids.get(e.from), targetId: ids.get(e.to), type: e.type });
  await call(base, "POST", `/sessions/${session.id}/end`);
  // Start the sample at "seen": the first-visit banner should not announce the seed itself as news.
  const head = await call(base, "GET", "/revisions/head");
  await call(base, "POST", "/cursors/last_seen/ack", { revisionSeq: head.seq });
  return "seeded";
}
