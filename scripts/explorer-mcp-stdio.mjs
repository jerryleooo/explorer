#!/usr/bin/env node
// Local stdio bridge for desktop MCP clients (docs/spec-graph-tool-api-mcp.md §6.3).
// It forwards each JSON-RPC message from stdin to Explorer's POST /mcp and writes the reply to stdout.
// It has no database access and no tool logic. Tokens come from the environment and are never logged or written to disk.
//
//   EXPLORER_MCP_URL      default http://localhost:5173/mcp (HTTPS required except for localhost)
//   EXPLORER_TOOL_TOKEN   the grant token (egt_...), required
//   EXPLORER_ACCESS_TOKEN optional Cloudflare Access user token for a deployed Explorer (`cloudflared access token`)
import { createInterface } from "node:readline";

const url = new URL(process.env.EXPLORER_MCP_URL ?? "http://localhost:5173/mcp");
const token = process.env.EXPLORER_TOOL_TOKEN;
const accessToken = process.env.EXPLORER_ACCESS_TOKEN;
const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
const fail = (message) => {
  process.stderr.write(`explorer-mcp-stdio: ${message}\n`);
  process.exit(1);
};
if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) fail("EXPLORER_MCP_URL must be https (http is only allowed for localhost)");
if (!token) fail("EXPLORER_TOOL_TOKEN is not set");
if (url.search !== "" || url.username !== "" || url.password !== "") fail("EXPLORER_MCP_URL must not carry a query or credentials");

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let protocol;

async function forward(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  const id = message && typeof message === "object" && "id" in message ? message.id : undefined;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...(accessToken ? { "cf-access-token": accessToken } : {}),
        ...(protocol && message?.method !== "initialize" ? { "mcp-protocol-version": protocol } : {}),
      },
      body: line,
    });
  } catch {
    if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Explorer is unreachable", data: { code: "UPSTREAM_UNREACHABLE" } } });
    return;
  }
  if (res.status === 202) return;
  const text = await res.text();
  if (res.ok) {
    // The version the server negotiated is the one every later request names, which may not be the one the client asked for.
    if (message?.method === "initialize") {
      try {
        const negotiated = JSON.parse(text)?.result?.protocolVersion;
        if (typeof negotiated === "string") protocol = negotiated;
      } catch {
        // an unreadable reply: later requests send no version header
      }
    }
    if (text) process.stdout.write(`${text.replace(/\r?\n/g, " ")}\n`);
    return;
  }
  // Non-2xx carries `{ error, code }` (a refused grant, a disabled API, an Access edge page).
  let code = `HTTP_${res.status}`;
  let error = `Explorer answered HTTP ${res.status}`;
  try {
    const body = JSON.parse(text);
    if (typeof body.code === "string") code = body.code;
    if (typeof body.error === "string") error = body.error.slice(0, 300);
  } catch {
    // not JSON: an Access edge response
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32000, message: error, data: { code, httpStatus: res.status } } });
  else process.stderr.write(`explorer-mcp-stdio: ${code} (HTTP ${res.status})\n`);
}

const pending = new Set();
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const p = forward(line).finally(() => pending.delete(p));
  pending.add(p);
});
rl.on("close", () => void Promise.allSettled([...pending]).then(() => process.exit(0)));
