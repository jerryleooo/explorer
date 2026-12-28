/**
 * #3 acceptance C4 (source details and reapply) and C5 (node attribution correction) in the real app on a local D1.
 * ARTIFACTS_DIR=<dir> saves the screenshots there.
 */
import { expect, test } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/attribution";
const domain = "CORR";

const MIXED = [
  "# CXL Supply Research",
  "Me: Q: Will CXL supply remain constrained through 2027?",
  "> Analyst (SemiAnalysis): Evidence: CoWoS and CXL wafer starts are sold out through Q4 2027",
  "Me: Hypothesis: Hyperscaler capex digestion could cause CXL demand to be overestimated",
  "> Assistant: Opportunity: Track quarterly CXL supplier capex guidance vs. GPU shipment revisions",
  "> Evidence: Spot CXL pricing reportedly softened in early channel checks",
  "Next: Compare CXL3e yield ramp across SK Hynix and Micron",
].join("\n");

test.describe.configure({ mode: "serial" });

let sourceId = "";

test.beforeAll(async ({ request }) => {
  expect(await (await request.get("/api/capabilities")).json()).toMatchObject({ aiExtraction: false });
  const proposal = await (await request.post("/api/imports", { data: { kind: "markdown", name: "corr-mixed.md", origin: "mixed", content: MIXED, domain } })).json();
  sourceId = proposal.sourceId;
  expect((await request.post(`/api/proposals/${proposal.id}/accept`)).ok()).toBe(true);
});

test("C5: corrects a perspective, keeping the original extraction visible", async ({ page, request }) => {
  await page.goto(`/map/${domain}`);
  await page.locator(".react-flow__node").filter({ hasText: "CoWoS and CXL wafer starts" }).click();
  const inspector = page.locator(".inspector");
  await expect(inspector).toContainText("External · Analyst (SemiAnalysis)");
  // #61 S3: perspective correction is in the reader's "Provenance & perspective" section.
  await inspector.getByText("Provenance & perspective").click();
  await inspector.getByRole("button", { name: "Correct" }).click();
  const form = inspector.getByRole("form", { name: "Correct perspective" });
  await form.getByRole("combobox").selectOption("personal");
  await form.getByLabel("Speaker").fill("");
  await form.getByLabel("Reason").fill("I hold this view myself");
  await page.screenshot({ path: `${out}/c5-correct-form.png` });
  await form.getByRole("button", { name: "Save" }).click();

  await expect(inspector).toContainText("My thinking");
  await expect(inspector).toContainText("Corrected by you: I hold this view myself");
  await expect(inspector).toContainText("Originally extracted as: External · Analyst (SemiAnalysis)");
  await page.screenshot({ path: `${out}/c5-corrected.png` });

  const nodes = ((await (await request.get("/api/graph")).json()) as { nodes: Array<{ title: string; claimAttribution: Record<string, unknown>; authorship: string }> }).nodes;
  const node = nodes.find((n) => n.title.startsWith("CoWoS and CXL"))!;
  expect(node.claimAttribution).toMatchObject({ origin: "personal", basis: "human" });
  expect(node.authorship).toBe("human");
});

test("C5: an AI-generated node cannot be made personal", async ({ page, request }) => {
  const created = await (
    await request.post("/api/patches", {
      data: {
        idempotencyKey: "corr-ai",
        domain,
        source: { kind: "text", name: "ai-note", content: "AI note" },
        operations: [{ kind: "add_node", node: { type: "hypothesis", title: "AI invented follow-up", domain, generationType: "ai_generated", claimAttribution: { origin: "ai" } } }],
      },
    })
  ).json();
  expect((await request.post(`/api/proposals/${created.proposal.id}/accept`)).ok()).toBe(true);
  await page.goto(`/map/${domain}`);
  await page.locator(".react-flow__node").filter({ hasText: "AI invented follow-up" }).click();
  const inspector = page.locator(".inspector");
  await inspector.getByText("Provenance & perspective").click();
  await inspector.getByRole("button", { name: "Correct" }).click();
  await expect(inspector.getByRole("option", { name: "My thinking" })).toBeDisabled();
  await page.screenshot({ path: `${out}/c5-ai-blocked.png` });
});

test("C4: edits source details and reclassifies the nodes that only inherited the origin", async ({ page, request }) => {
  await page.goto(`/sources/${sourceId}`);
  await page.getByRole("button", { name: "Edit source details" }).click();
  const form = page.getByRole("form", { name: "Edit source details" });
  await form.getByLabel("Source origin").selectOption("personal");
  const reapply = form.getByRole("checkbox");
  await expect(form).toContainText("Also update 1 node whose perspective came only from this source's classification (4 others keep their own attribution)");
  await expect(reapply).not.toBeChecked();
  await reapply.check();
  await form.getByLabel("Author").fill("Jane Analyst");
  await form.getByLabel("Publisher").fill("SemiAnalysis");
  await form.getByLabel(/Original link/).fill("https://example.com/hbm");
  await form.getByLabel(/Published/).fill("2026-11");
  await page.screenshot({ path: `${out}/c4-edit-source.png` });
  await form.getByRole("button", { name: "Save details" }).click();

  await expect(page.locator(".source-details")).toContainText("Jane Analyst");
  const link = page.locator(".source-details a");
  await expect(link).toHaveAttribute("href", "https://example.com/hbm");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await page.screenshot({ path: `${out}/c4-source-saved.png` });

  const nodes = ((await (await request.get("/api/graph")).json()) as { nodes: Array<{ title: string; claimAttribution: { origin: string } }> }).nodes;
  expect(nodes.find((n) => n.title.startsWith("Compare CXL3e"))!.claimAttribution.origin).toBe("personal");
  expect(nodes.find((n) => n.title.startsWith("Spot CXL"))!.claimAttribution.origin).toBe("unknown");
  const history = (await (await request.get(`/api/sources/${sourceId}/history`)).json()) as Array<{ seq: number; graphRevisionSeq: number | null }>;
  expect(history).toHaveLength(1);
  expect(history[0]!.graphRevisionSeq).not.toBeNull();
  const source = (await (await request.get(`/api/sources/${sourceId}`)).json()) as { content: string };
  expect(source.content).toBe(MIXED);
});
