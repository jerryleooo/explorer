/**
 * #3 acceptance C6 (perspective-safe merge) and C7 (make my own version) in the real app on a local D1.
 * ARTIFACTS_DIR=<dir> saves the screenshots there.
 */
import { expect, test, type APIRequestContext } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/attribution";
const domain = "MRG";
const ANALYST = "Analyst (SemiAnalysis)";

test.describe.configure({ mode: "serial" });

type GraphNode = { id: string; title: string; claimAttribution: { origin: string; speaker: string | null; basis?: string }; status: string };
type GraphEdge = { sourceId: string; targetId: string; type: string };

const graph = async (request: APIRequestContext) => (await (await request.get("/api/graph")).json()) as { nodes: GraphNode[]; edges: GraphEdge[] };

async function makeNode(request: APIRequestContext, title: string, claimAttribution: Record<string, unknown>, x: number, y: number) {
  const res = await request.post("/api/nodes", { data: { type: "hypothesis", title, domain, claimAttribution, x, y } });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { node: GraphNode }).node;
}

test("C7: make my own version beneath an external claim, leaving the original untouched", async ({ page, request }) => {
  const original = await makeNode(request, "MRG supply will be constrained through 2027", { origin: "external", speaker: ANALYST }, 0, 0);
  const mineTitle = `MRG supply: my own take ${original.id.slice(0, 8)}`;
  await page.goto(`/map/${domain}`);
  await page.locator(`.react-flow__node[data-id="${original.id}"]`).click();
  const inspector = page.locator(".inspector");
  // #61 S3: the duplicate/version commands live in one "More" section of the reader.
  await inspector.getByText("Merge duplicate · My own version · Kept separate").click();
  await inspector.getByRole("button", { name: "Make my own version" }).click();
  await inspector.getByLabel("My version title").fill(mineTitle);
  await page.screenshot({ path: `${out}/c7-make-my-own-version.png` });
  await inspector.getByRole("button", { name: "Save my version" }).click();
  // The hint already says "My thinking" before the write finishes (#86). Wait until this claim is on the map.
  await expect(inspector.getByRole("button", { name: "Save my version" })).toHaveCount(0);
  await expect.poll(async () => (await graph(request)).nodes.some((n) => n.title === mineTitle)).toBe(true);
  const after = await graph(request);
  const mine = after.nodes.find((n) => n.title === mineTitle)!;
  expect(mine.claimAttribution).toMatchObject({ origin: "personal", basis: "human" });
  expect(after.edges).toContainEqual(expect.objectContaining({ sourceId: original.id, targetId: mine.id, type: "derived_from" }));
  const kept = after.nodes.find((n) => n.id === original.id)!;
  expect(kept.claimAttribution).toMatchObject({ origin: "external", speaker: ANALYST });
  expect(kept.status).toBe("open");
  await page.screenshot({ path: `${out}/c7-created.png` });
});

test("C6: merging an external claim into mine asks first, and Mixed is the confirmed result", async ({ page, request }) => {
  const analyst = await makeNode(request, "MRG capex will digest through 2026", { origin: "external", speaker: ANALYST }, 400, 0);
  const mine = await makeNode(request, "MRG capex digestion may be shorter", { origin: "personal" }, 400, 200);
  await page.goto(`/map/${domain}`);
  await page.locator(".react-flow__node").filter({ hasText: "MRG capex will digest" }).click();
  const inspector = page.locator(".inspector");
  await inspector.getByText("Merge duplicate · My own version · Kept separate").click();
  await inspector.getByLabel("Merge into").selectOption(mine.id);
  await inspector.getByRole("button", { name: "Merge", exact: true }).click();
  await expect(inspector).toContainText(`Different perspectives: External · ${ANALYST} vs My thinking`);
  await page.screenshot({ path: `${out}/c6-merge-confirm.png` });
  // Nothing was written until the explicit confirmation.
  expect((await graph(request)).nodes.some((n) => n.id === analyst.id)).toBe(true);

  await inspector.getByRole("button", { name: "Merge anyway (result: Mixed)" }).click();
  await expect.poll(async () => (await graph(request)).nodes.some((x) => x.id === analyst.id)).toBe(false);
  const after = await graph(request);
  expect(after.nodes.find((n) => n.id === mine.id)!.claimAttribution).toMatchObject({ origin: "mixed", basis: "merge" });
  await page.screenshot({ path: `${out}/c6-merged-mixed.png` });
});

test("C6: a conflicting import candidate defaults to Keep separate, then offers Link as", async ({ page, request }) => {
  const mine = await makeNode(request, "MRG interposer demand may be overestimated", { origin: "personal" }, 800, 0);
  const proposal = (await (
    await request.post("/api/imports", {
      data: { kind: "markdown", origin: "external", name: "mrg-analyst.md", content: `> ${ANALYST}: Hypothesis: MRG interposer demand may be overestimated`, domain },
    })
  ).json()) as { id: string; mergeCandidates: Array<{ proposedNodeId: string; existingNodeId: string }> };
  const candidate = proposal.mergeCandidates.find((c) => c.existingNodeId === mine.id)!;
  expect(candidate).toBeDefined();

  await page.goto(`/proposals/${proposal.id}`);
  const card = page.getByTestId("merge-candidate-conflict");
  await expect(card).toContainText(`Different perspectives: External · ${ANALYST} vs My thinking`);
  await expect(card.getByRole("button", { name: "Keep separate" })).toHaveClass(/primary/);
  await expect(card.getByRole("button", { name: "Merge", exact: true })).toHaveCount(0);
  await page.screenshot({ path: `${out}/c6-candidate-default-keep.png` });

  // Attach anyway needs its own explicit confirmation, which is cancelable.
  await card.getByRole("button", { name: "Attach anyway…" }).click();
  await expect(card).toContainText("attached to the existing node as evidence with a different perspective");
  await page.screenshot({ path: `${out}/c6-candidate-attach-confirm.png` });
  await card.getByRole("button", { name: "Cancel" }).click();

  await card.getByRole("button", { name: "Keep separate" }).click();
  await expect(page.getByTestId("merge-candidate-conflict")).toHaveCount(0);
  expect(((await (await request.get(`/api/proposals/${proposal.id}`)).json()) as { proposal: { mergeCandidates: unknown[] } }).proposal.mergeCandidates).toEqual([]);

  // Accept the rest; once the claim is on the map, Inspector offers Link as from the recorded decision.
  expect((await request.post(`/api/proposals/${proposal.id}/accept`)).ok()).toBe(true);
  await page.goto(`/map/${domain}`);
  await page.locator(".react-flow__node").filter({ hasText: "MRG interposer demand may be overestimated" }).first().click();
  const inspector = page.locator(".inspector");
  await inspector.getByText("Merge duplicate · My own version · Kept separate").click();
  await expect(inspector).toContainText("Kept separate from");
  await page.screenshot({ path: `${out}/c6-kept-separate-link-as.png` });
  await inspector.getByRole("button", { name: "contradicts" }).first().click();
  await expect
    .poll(async () => (await graph(request)).edges.filter((e) => e.type === "contradicts").length)
    .toBe(1);
  const finalGraph = await graph(request);
  expect(finalGraph.nodes.some((n) => n.id === mine.id)).toBe(true);
  expect(finalGraph.nodes.some((n) => n.id === candidate.proposedNodeId)).toBe(true);
});

test("C6: a chained selection is confirmed one step at a time and commits as a whole", async ({ page, request }) => {
  const a = await makeNode(request, "MRG chain A analyst view", { origin: "external", speaker: ANALYST }, 1200, 0);
  const b = await makeNode(request, "MRG chain B my view", { origin: "personal" }, 1200, 200);
  const c = await makeNode(request, "MRG chain C my other view", { origin: "personal" }, 1200, 400);
  const created = (await (
    await request.post("/api/patches", {
      data: {
        idempotencyKey: "mrg-chain",
        domain,
        source: { kind: "text", name: "mrg-chain", content: "chain" },
        operations: [
          { opId: "a-b", kind: "merge_nodes", fromId: a.id, intoId: b.id },
          { opId: "b-c", kind: "merge_nodes", fromId: b.id, intoId: c.id, dependsOn: ["a-b"] },
        ],
      },
    })
  ).json()) as { proposal: { id: string } };

  await page.goto(`/proposals/${created.proposal.id}`);
  await page.getByRole("button", { name: "Accept all" }).click();
  const dialog = page.getByTestId("perspective-confirmation");
  await expect(dialog).toContainText("MRG chain A analyst view");
  await page.screenshot({ path: `${out}/c6-chain-step-1.png` });
  await dialog.getByRole("button", { name: "Merge anyway (result: Mixed)" }).click();

  // The first confirmation is kept while the next, chained pair is asked for.
  await expect(dialog).toContainText("MRG chain B my view");
  await expect(dialog).toContainText("An earlier step in this selection changed it.");
  await page.screenshot({ path: `${out}/c6-chain-step-2.png` });
  await dialog.getByRole("button", { name: "Merge anyway (result: Mixed)" }).click();

  await expect.poll(async () => (await graph(request)).nodes.some((n) => n.id === a.id)).toBe(false);
  const after = await graph(request);
  expect(after.nodes.some((n) => n.id === b.id)).toBe(false);
  expect(after.nodes.find((n) => n.id === c.id)!.claimAttribution.origin).toBe("mixed");
});

test("#54: Retry after a network error reopens the next perspective confirmation", async ({ page, request }) => {
  const a = await makeNode(request, "MRG retry A analyst view", { origin: "external", speaker: ANALYST }, 1600, 0);
  const b = await makeNode(request, "MRG retry B my view", { origin: "personal" }, 1600, 200);
  const c = await makeNode(request, "MRG retry C my other view", { origin: "personal" }, 1600, 400);
  const created = (await (
    await request.post("/api/patches", {
      data: {
        idempotencyKey: "mrg-retry-chain",
        domain,
        source: { kind: "text", name: "mrg-retry-chain", content: "retry chain" },
        operations: [
          { opId: "retry-a-b", kind: "merge_nodes", fromId: a.id, intoId: b.id },
          { opId: "retry-b-c", kind: "merge_nodes", fromId: b.id, intoId: c.id, dependsOn: ["retry-a-b"] },
        ],
      },
    })
  ).json()) as { proposal: { id: string } };

  // The confirming request (second POST) never returns. Retry must send it again and reopen the next confirmation.
  let posts = 0;
  await page.route("**/api/proposals/*/decisions", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts += 1;
    if (posts === 2) return route.abort("failed");
    return route.continue();
  });

  await page.goto(`/proposals/${created.proposal.id}`);
  await page.getByRole("button", { name: "Accept all" }).click();
  const dialog = page.getByTestId("perspective-confirmation");
  await expect(dialog).toContainText("MRG retry A analyst view");
  await dialog.getByRole("button", { name: "Merge anyway (result: Mixed)" }).click();

  await expect(page.getByRole("alert")).toContainText("Network error. Nothing is assumed applied.");
  expect((await graph(request)).nodes.some((n) => n.id === a.id)).toBe(true);
  await page.getByRole("button", { name: "Retry", exact: true }).click();

  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("MRG retry B my view");
  await expect(dialog).toContainText("An earlier step in this selection changed it.");
  await dialog.getByRole("button", { name: "Merge anyway (result: Mixed)" }).click();
  await expect.poll(async () => (await graph(request)).nodes.some((n) => n.id === a.id)).toBe(false);
  const after = await graph(request);
  expect(after.nodes.some((n) => n.id === b.id)).toBe(false);
  expect(after.nodes.find((n) => n.id === c.id)!.claimAttribution.origin).toBe("mixed");
});
