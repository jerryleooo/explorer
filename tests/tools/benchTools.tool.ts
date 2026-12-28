import { it } from "vitest";
import { toolsHarness } from "../fixtures/toolsHarness";

/**
 * `pnpm bench:tools [--runs 30]` — spec §11.4: measured latency, bytes and statements per tool and transport over the
 * #20 fixture on `node:sqlite` behind #6's D1 shim. It reports data and asserts no target.
 */
const RUNS = Number(process.env.BENCH_RUNS ?? "30");
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)]! : 0);
const round = (n: number) => Math.round(n * 100) / 100;

it(`bench:tools (${RUNS} runs per case)`, async () => {
  const h = await toolsHarness({ service: { log: () => {} } });
  const { token } = await h.mintLocal(["graph_search", "graph_get_nodes", "graph_get_neighborhood", "graph_get_evidence", "graph_validate_patch"], { limits: { maxCalls: 500 } });
  const nodes = await (await h.rest(token, "graph_get_nodes", { ids: ["exact-bytes-node"], evidencePerNode: 1 })).json() as any;
  const ref = nodes.data.nodes[0].evidence[0].ref;
  const validate = { operations: [{ opId: "s", kind: "set_status", nodeId: "hub", status: "parked" }, { opId: "n", kind: "add_node", node: { id: "tmp", type: "question", title: "A candidate", claimAttribution: { origin: "ai" }, generationType: "ai_generated" } }] };
  const cases: Array<[string, unknown]> = [
    ["graph_search", { query: "withdrawal delay arbitrage spread", limit: 10 }],
    ["graph_get_nodes", { ids: ["hub", "t00-root", "exact-bytes-node"], evidencePerNode: 2 }],
    ["graph_get_neighborhood", { ids: ["t00-root"], depth: 2 }],
    ["graph_get_evidence", { refs: [ref] }],
    ["graph_validate_patch", validate],
  ];
  const rows: Array<Record<string, unknown>> = [];
  for (const [name, args] of cases) {
    for (const transport of ["rest", "mcp"] as const) {
      const ms: number[] = [];
      let bytes = 0;
      let statements = 0;
      for (let i = 0; i < RUNS; i++) {
        const t0 = performance.now();
        const res = transport === "rest"
          ? await h.rest(token, name, args)
          : await h.request("POST", "/mcp", { headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } } });
        const text = await res.text();
        ms.push(performance.now() - t0);
        if (res.status !== 200) throw new Error(`${name} ${transport}: HTTP ${res.status} ${text.slice(0, 200)}`);
        const out = JSON.parse(text);
        if (out.result?.isError) throw new Error(`${name} ${transport}: ${text.slice(0, 200)}`);
        bytes = new TextEncoder().encode(text).byteLength;
        const body = transport === "rest" ? out : out.result.structuredContent;
        statements = body.trace?.statements ?? 0;
      }
      rows.push({ tool: name, transport, runs: RUNS, p50Ms: round(pct(ms, 50)), p95Ms: round(pct(ms, 95)), maxMs: round(Math.max(...ms)), responseBytes: bytes, statements });
    }
  }
  console.log(JSON.stringify({ driver: "node:sqlite + D1 shim", runs: RUNS, rows }, null, 2));
  console.table(rows);
}, 600_000);
