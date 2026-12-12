/**
 * A scripted agent for the #95 first-run specs: it does what /agents.md tells a client to do, over HTTP, against the local dev entry
 * only. No model runs; the memory is the synthetic tests/fixtures/capture/full.json. It is NOT counted as a live client (§11.3).
 */
import { readFileSync } from "node:fs";
import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const run = Date.now().toString(36);
let counter = 0;
export const freshId = () => `o2-${run}-${String(++counter).padStart(4, "0")}`;

const full = JSON.parse(readFileSync("tests/fixtures/capture/full.json", "utf8"));
/** Number of nodes the fixture compiles to on an empty map (tests/fixtures/capture/expected-ops.json). */
export const FIXTURE_NODES = (JSON.parse(readFileSync("tests/fixtures/capture/expected-ops.json", "utf8")).ops as Array<{ kind: string }>).filter((o) => o.kind === "add_node").length;

export const envelope = (over: Record<string, unknown> = {}) => ({ ...full, clientCaptureId: freshId(), ...over });

/** The §11.3 oracle in one string: nodes, head revision, captures and grants. Anything the person has not decided leaves it unchanged. */
export async function oracle(request: APIRequestContext) {
  const [graph, head, captures, grants] = await Promise.all([
    request.get("/api/graph").then((r) => r.json()),
    request.get("/api/revisions/head").then((r) => r.json()),
    request.get("/api/capture/captures").then((r) => r.json()),
    request.get("/api/capture/grants").then((r) => r.json()),
  ]);
  return JSON.stringify({ nodes: graph.nodes.length, edges: graph.edges?.length ?? 0, head: head.seq, captures: captures.captures.length, grants: grants.grants.length });
}
export const mapOnly = async (request: APIRequestContext) => {
  const [graph, head] = await Promise.all([request.get("/api/graph").then((r) => r.json()), request.get("/api/revisions/head").then((r) => r.json())]);
  return JSON.stringify({ nodes: graph.nodes.length, head: head.seq });
};

export async function startDevice(request: APIRequestContext, name: string) {
  const res = await request.post("/capture-api/v1/device", { data: { client: { name, kind: "cli", version: "0.0.1" } } });
  expect(res.status()).toBe(200);
  return (await res.json()) as { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number };
}

export const codeBox = (page: Page) => page.getByTestId("first-memory-card").getByLabel("Code from your agent");

/** The person types the code the agent showed and approves one upload (or denies). */
export async function answerRequest(page: Page, userCode: string, decision: "approve" | "deny", uploads = "1") {
  const card = page.getByTestId("first-memory-card");
  await codeBox(page).fill(userCode);
  await card.getByRole("button", { name: "Find request" }).click();
  const approval = card.getByRole("group", { name: "Approve agent upload access" });
  await expect(approval).toBeVisible();
  if (decision === "deny") return void (await approval.getByRole("button", { name: "Deny" }).click());
  await approval.getByLabel("Number of uploads").selectOption(uploads);
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(approval).toHaveCount(0);
}

/** The agent collects its token once the person approved. The device poll interval is 5 s, so this waits like a real client. */
export async function collectToken(request: APIRequestContext, deviceCode: string) {
  for (let i = 0; i < 5; i++) {
    const res = await request.post("/capture-api/v1/token", { data: { deviceCode } });
    if (res.ok()) return (await res.json()).accessToken as string;
    await new Promise((r) => setTimeout(r, 5_200));
  }
  throw new Error("no token");
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
export const upload = (request: APIRequestContext, token: string, data: unknown) => request.post("/capture-api/v1/captures", { data: data as object, headers: bearer(token) });

/**
 * Nothing in the page content may reach past the viewport. The check is on `main`: the app's top bar is wider than a 390 px window on
 * its own (about 428 px, measured on this branch, outside #95's files), so the document itself is not asserted here.
 */
export async function expectNoHorizontalScroll(page: Page) {
  const wide = await page.evaluate(() => [...document.querySelectorAll("main, main *")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 0.5).map((e) => `${e.tagName}.${(e as HTMLElement).className}`));
  expect(wide, "elements wider than the window").toEqual([]);
}
