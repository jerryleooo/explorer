import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { catalogFileText } from "../src/agentTools/catalogDoc";
import { toolsHarness, type Harness } from "./fixtures/toolsHarness";

let h: Harness;
let server: Server;
let url: string;
let token: string;

/** A real HTTP listener in front of the Worker's `fetch`, so clients speak actual HTTP to `/mcp`. */
beforeAll(async () => {
  h = await toolsHarness();
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const body = chunks.length && req.method !== "GET" ? Buffer.concat(chunks) : undefined;
    const out = await h.app.request(`http://localhost${req.url}`, { method: req.method, headers, body }, h.env);
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  ({ token } = await h.mintLocal(["graph_search", "graph_get_nodes", "graph_get_neighborhood", "graph_get_evidence", "graph_validate_patch"], { limits: { maxCalls: 500 } }));
}, 120_000);
afterAll(() => void server?.close());

const ARGS: Record<string, Record<string, unknown>> = {
  graph_search: { query: "withdrawal delay arbitrage spread", limit: 3 },
  graph_get_nodes: { ids: ["exact-bytes-node"], evidencePerNode: 1 },
  graph_get_neighborhood: { ids: ["t00-root"], depth: 1 },
  graph_validate_patch: { operations: [{ opId: "s", kind: "set_status", nodeId: "hub", status: "parked" }] },
};

async function exercise(client: Client) {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(["graph_get_evidence", "graph_get_neighborhood", "graph_get_nodes", "graph_search", "graph_validate_patch"]);
  const seen: string[] = [];
  const nodes = await client.callTool({ name: "graph_get_nodes", arguments: ARGS.graph_get_nodes! });
  const ref = ((nodes.structuredContent as any).data.nodes[0].evidence[0] as any).ref;
  const args: Record<string, Record<string, unknown>> = { ...ARGS, graph_get_evidence: { refs: [ref] } };
  for (const t of tools) {
    const res = await client.callTool({ name: t.name, arguments: args[t.name] });
    expect(res.isError, `${t.name}: ${JSON.stringify(res.content)}`).toBeFalsy();
    expect(Object.keys((res.structuredContent as any).revision ?? (res.structuredContent as any).baseRevision).sort()).toEqual(["revisionId", "seq"]);
    seen.push(t.name);
  }
  expect(seen).toHaveLength(5);
  // A tool-level error arrives as isError with the same object in both places.
  const bad = await client.callTool({ name: "graph_search", arguments: { query: "x", limit: 101 } });
  expect(bad.isError).toBe(true);
  expect(bad.structuredContent).toMatchObject({ code: "LIMIT_EXCEEDED" });
  expect(JSON.parse((bad.content as any)[0].text)).toEqual(bad.structuredContent);
  await client.ping();
}

describe("AC1 real MCP clients", () => {
  it("@modelcontextprotocol/sdk Client over StreamableHTTPClientTransport", async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    expect(client.getServerVersion()?.name).toBe("explorer-graph-tools");
    await exercise(client);
    await client.close();
  }, 60_000);

  it("the stdio bridge, driven by the SDK StdioClientTransport", async () => {
    const client = new Client({ name: "test", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, "..", "scripts", "explorer-mcp-stdio.mjs")],
      env: { PATH: process.env.PATH ?? "", EXPLORER_MCP_URL: url, EXPLORER_TOOL_TOKEN: token },
    });
    await client.connect(transport);
    await exercise(client);
    await client.close();
  }, 60_000);

  it("the stdio bridge sends the version the server negotiated, so a fallback is followed by working calls", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [join(import.meta.dirname, "..", "scripts", "explorer-mcp-stdio.mjs")], { env: { PATH: process.env.PATH ?? "", EXPLORER_MCP_URL: url, EXPLORER_TOOL_TOKEN: token } });
    const lines: any[] = [];
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const rpc = async (id: number, method: string, params?: unknown) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
      for (let n = 0; n < 200 && !lines.some((l) => l.id === id); n++) await new Promise((r) => setTimeout(r, 25));
      return lines.find((l) => l.id === id);
    };
    try {
      const init = await rpc(1, "initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } });
      expect(init.result.protocolVersion).toBe("2025-11-25");
      const list = await rpc(2, "tools/list");
      expect(list.error).toBeUndefined();
      expect(list.result.tools.length).toBeGreaterThan(0);
    } finally {
      child.kill();
    }
  }, 30_000);

  it("the stdio bridge refuses plain http to a non-local host and a missing token, and never prints the token", async () => {
    const { spawnSync } = await import("node:child_process");
    const script = join(import.meta.dirname, "..", "scripts", "explorer-mcp-stdio.mjs");
    const remote = spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH ?? "", EXPLORER_MCP_URL: "http://example.com/mcp", EXPLORER_TOOL_TOKEN: token }, encoding: "utf8" });
    expect(remote.status).toBe(1);
    expect(remote.stderr).toMatch(/https/);
    expect(remote.stderr + remote.stdout).not.toContain(token);
    const none = spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH ?? "", EXPLORER_MCP_URL: url }, encoding: "utf8" });
    expect(none.status).toBe(1);
  });

  it("a refused grant reaches a client as a JSON-RPC error that names the code", async () => {
    const { token: dead, grant } = await h.mintLocal();
    await h.store.revoke(grant.id);
    const client = new Client({ name: "test", version: "1" });
    await expect(client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${dead}` } } }))).rejects.toThrow(/401|GRANT_REVOKED/);
  }, 30_000);
});

describe("AC5 capability/explorer-graph-tools.v1.json", () => {
  it("matches what the code serves (run `pnpm capability:tools` after a schema change)", () => {
    expect(readFileSync(join(import.meta.dirname, "..", "capability", "explorer-graph-tools.v1.json"), "utf8")).toBe(catalogFileText());
  });
  it("carries no token, ID or revision", () => {
    const text = catalogFileText();
    expect(text).not.toMatch(/egt_|egb_|grt_|revisionId":\s*"g/);
  });
});
