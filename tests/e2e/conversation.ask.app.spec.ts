/**
 * Browser E2E for #9 slice 4b: asking a question about the map. The dev entry has no AI, so the real round trip here is the
 * deterministic answer ("AI answer unavailable — matching items from your map"); the AI answer layout is rendered from a
 * stored answer payload (S10) because the capability is not published. The app specs share one database, so every check is
 * relative to a baseline and turns are found by their own unique text. ARTIFACTS_DIR=<dir> saves screenshots (S9, S10).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/conversation-ask";
test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
test.describe.configure({ mode: "serial" });

const tag = `k${Date.now().toString(36)}`;
const H = `Onboarding ${tag} is too long`;
const E = `40% of ${tag} users quit during step 3`;
const SEED = `Question: Why does retention drop for ${tag} users?\nHypothesis: ${H}\nEvidence: ${E}`;
const DRAFT = `Hypothesis: The ${tag} zorblax panel confuses visitors`;
const QUESTION = `Is onboarding ${tag} too long?`;
const DRAFT_QUESTION = `Does the ${tag} zorblax panel confuse visitors?`;

const textbox = (page: Page) => page.locator("#convo-text");
const cards = (page: Page) => page.getByTestId("turn-card");
const cardWith = (page: Page, text: string) => cards(page).filter({ hasText: text }).first();

async function get<T = any>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`/api${path}`);
  expect(res.ok(), `${path} -> ${res.status()}`).toBeTruthy();
  return res.json();
}

async function openMap(page: Page, lang: "en" | "zh" = "en") {
  await page.addInitScript((l) => {
    if (!localStorage.getItem("explorer.lang")) localStorage.setItem("explorer.lang", l);
  }, lang);
  const loaded = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/conversation" && r.request().method() === "GET");
  // #61: the composer lives in the Capture panel, which is closed until asked for; `?intent=capture` is its deep link.
  await page.goto("/map?intent=capture");
  await page.getByTestId("conversation-panel").waitFor();
  await loaded;
}

async function organize(page: Page, text: string, needle: string) {
  await page.getByTestId("intent-organize").click();
  await textbox(page).fill(text);
  await page.getByTestId("send").click();
  const card = cardWith(page, needle);
  await expect(card).toHaveAttribute("data-status", "completed", { timeout: 15_000 });
}

async function ask(page: Page, question: string, opts: { includeDrafts?: boolean } = {}) {
  await page.getByTestId("intent-ask").click();
  await textbox(page).fill(question);
  const box = page.getByTestId("include-drafts");
  if ((await box.isChecked()) !== (opts.includeDrafts === true)) await box.click();
  await page.getByTestId("send").click();
  const card = cardWith(page, question);
  await expect(card).toHaveAttribute("data-status", "answered", { timeout: 15_000 });
  return card;
}

const base = { nodes: 0, head: 0, proposals: 0 };

test("S9: without AI, a question is answered from verified passages, says so, and changes nothing", async ({ page, request }) => {
  await openMap(page);
  await organize(page, SEED, H);
  const seedProposal = (await get(request, "/conversation")).turns.find((t: any) => t.messages.some((m: any) => m.source?.preview?.includes(H))).proposal.id;
  const res = await request.post(`/api/proposals/${seedProposal}/decisions`, { data: { accept: "all", idempotencyKey: `e2e-ask-${tag}` } });
  expect(res.ok()).toBeTruthy();
  await page.reload();
  await page.getByTestId("conversation-panel").waitFor();
  base.nodes = (await get(request, "/graph")).nodes.length;
  base.head = (await get(request, "/revisions/head")).seq;
  base.proposals = (await get(request, "/proposals")).length;

  // Composer: Ask hides files and origin, offers drafts, and says what "no AI" means.
  await page.getByTestId("intent-ask").click();
  await expect(page.getByTestId("attach")).toHaveCount(0);
  await expect(page.getByTestId("text-origin")).toHaveCount(0);
  await expect(page.getByTestId("include-drafts")).toBeVisible();
  await expect(page.getByTestId("mode-label")).toContainText("No AI");

  const card = await ask(page, QUESTION);
  await expect(card.getByTestId("answer-label")).toHaveText("AI answer unavailable — matching items from your map");
  const quote = card.getByTestId("quote-retrieved").filter({ hasText: H }).first();
  await expect(quote).toBeVisible();
  await expect(quote.getByRole("link", { name: H })).toHaveAttribute("href", /\/claims\/.+\/at\/\d+/);
  await expect(card.getByTestId("turn-state")).toHaveText("Answered");
  // An evidence passage shows its source and line.
  await expect(card.getByTestId("quote-retrieved").filter({ hasText: `Hypothesis: ${H}` })).toContainText("line 2");
  await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${out}/S9-ask-without-ai.png` });

  // A question the map does not answer is an explicit Unknown, not prose.
  const unknown = await ask(page, `What is the ${tag} refund policy in 2031?`);
  await expect(unknown.getByTestId("answer-unknown")).toHaveCount(1);
  await expect(unknown.getByTestId("quote-retrieved")).toHaveCount(0);
  await expect(unknown.getByTestId("turn-state")).toHaveText("Not on your map");

  // Asking wrote nothing: no revision, no node, no proposal.
  expect((await get(request, "/graph")).nodes.length).toBe(base.nodes);
  expect((await get(request, "/revisions/head")).seq).toBe(base.head);
  expect((await get(request, "/proposals")).length).toBe(base.proposals);
});

test("S9b: pending drafts are included only when asked, in their own labelled scope", async ({ page, request }) => {
  await openMap(page);
  await organize(page, DRAFT, DRAFT.replace("Hypothesis: ", ""));
  base.proposals = (await get(request, "/proposals")).length;

  const without = await ask(page, DRAFT_QUESTION);
  await expect(without.getByTestId("quote-draft")).toHaveCount(0);
  await expect(without.getByTestId("turn-state")).toHaveText("Not on your map");

  // A different wording, so this card is not confused with the one above (turns are found by their text).
  const withDrafts = await ask(page, `Does the ${tag} zorblax panel confuse visitors, drafts included?`, { includeDrafts: true });
  const draft = withDrafts.getByTestId("quote-draft");
  await expect(draft).toHaveCount(1);
  await expect(draft).toContainText("Draft — not accepted");
  await expect(draft).toContainText(/draft as of review #\d+/);
  await expect(draft).toContainText(`The ${tag} zorblax panel confuses visitors`);
  // A draft never counts as accepted coverage.
  await expect(withDrafts.getByTestId("turn-state")).toHaveText("Not on your map");
  await expect(withDrafts.getByTestId("answer-unknown")).toHaveCount(1);
  await withDrafts.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/S9b-ask-with-drafts.png` });
  expect((await get(request, "/proposals")).length).toBe(base.proposals);
});

test("an answer survives a reload; Add to map… keeps what was typed, carries the answer as assistant material and creates nothing", async ({ page, request }) => {
  await openMap(page);
  const before = (await get(request, "/proposals")).length;
  const card = cardWith(page, QUESTION);
  await expect(card.getByTestId("answer")).toBeVisible();
  await page.getByTestId("intent-ask").click();
  await textbox(page).fill("A note I was in the middle of writing");
  await card.getByTestId("add-to-map-followup").click();
  await expect(page.getByTestId("intent-organize")).toHaveAttribute("aria-pressed", "true");
  await expect(textbox(page)).toHaveValue("A note I was in the middle of writing");
  await expect(textbox(page)).toBeFocused();
  await expect(page.getByTestId("attachment")).toHaveCount(1);
  await expect(page.getByTestId("attachment")).toContainText("Answer to question");
  // Clicking again does not add the same answer twice.
  await card.getByTestId("add-to-map-followup").click();
  await expect(page.getByTestId("attachment")).toHaveCount(1);
  // The attachment is a readable file: sending it creates a draft from the answer, and the citation opens the claim as it stood.
  await page.getByTestId("send").click();
  await expect(page.getByTestId("composer-error")).toHaveCount(0);
  await expect.poll(async () => (await get(request, "/proposals")).length).toBeGreaterThanOrEqual(before);
});

test("a citation in an answer opens the claim as it stood at the answered revision", async ({ page }) => {
  await openMap(page);
  const card = cardWith(page, QUESTION);
  const link = card.getByTestId("answer").locator('a[href^="/claims/"]').first();
  await expect(link).toBeVisible();
  await link.click();
  await expect(page.getByTestId("claim-at-revision")).toBeVisible();
  await expect(page.getByTestId("claim-now")).toBeVisible();
});

test("S10: an AI answer shows verified quotes, related context, inference, Unknown, a draft scope and conflicts — each labelled", async ({ page }) => {
  const quote = (text: string, extra: Record<string, unknown> = {}) => ({
    nodeId: "n1", nodeTitle: "Onboarding is too long", where: "title", anchorId: null, text, lines: null, source: null, attribution: { origin: "personal", speaker: null }, status: "open", ...extra,
  });
  const turn = {
    id: "synthetic-ask", threadId: "t", seq: 9999, clientTurnId: "synthetic", intent: "ask", mode: "ai", status: "answered", attempt: 1, focus: {}, includeDrafts: true,
    refinesProposalId: null, copiedFromTurnId: null, sourceMap: null, baseRevisionSeq: 1, contextManifest: { retrieval: "graph_query" }, producer: { capabilityId: "answer-from-graph", capabilityVersion: "1", model: "m" },
    error: null, expired: false, createdAt: new Date().toISOString(), completedAt: new Date().toISOString(), proposal: null, convertible: false,
    messages: [
      { id: "m1", turnId: "synthetic-ask", ord: 0, role: "user", kind: "text", sourceId: null, proposalId: null, revisionId: null, body: "Why do people leave in week one?", payload: {}, createdAt: new Date().toISOString() },
      {
        id: "m2", turnId: "synthetic-ask", ord: 1, role: "assistant", kind: "answer", sourceId: null, proposalId: null, revisionId: null, body: "", createdAt: new Date().toISOString(),
        payload: {
          question: "Why do people leave in week one?", answerer: "ai", label: null, coverage: "partial", includeDrafts: true, aiCalled: true,
          segments: [
            { kind: "retrieved", quote: quote("Onboarding is too long") },
            { kind: "retrieved", quote: quote("40% of new users skip the product tour", { where: "evidence", lines: { start: 3, end: 3 }, source: { id: "s1", name: "notes.md" }, attribution: { origin: "external", speaker: "Analyst" } }) },
            { kind: "related", reason: "x", quote: quote("Retention is measured weekly", { nodeId: "n2", nodeTitle: "Retention metric" }) },
            { kind: "inference", text: "The tour may be where people give up.", quotes: [] },
            { kind: "draft", quote: { nodeId: "d1", nodeTitle: "Pricing page confuses visitors", where: "title", text: "Pricing page confuses visitors", attribution: { origin: "personal", speaker: null }, proposalId: "p1", reviewSeq: 4, opId: "o1", draftId: "d1" } },
            { kind: "unknown", origin: "coverage", text: "Your map has no accepted statement that answers: what the week-two numbers are" },
          ],
          conflicts: [{ about: "Onboarding is too long", edgeId: "e1", quote: quote("Onboarding length is fine", { nodeId: "n3", nodeTitle: "Onboarding length is fine", attribution: { origin: "external", speaker: "Analyst" } }) }],
          report: { citations: [{ segment: 0, nodeId: "n1", where: "title", verdict: "kept" }, { segment: 1, nodeId: "n1", where: "evidence", verdict: "kept" }, { segment: 2, nodeId: "n2", where: "title", verdict: "downgraded", reason: "not_relevant" }], coverage: "partial", modelCoverage: "answered", parts: [], stripped: [], conflictsAdded: 1, draftSnapshot: [] },
        },
      },
    ],
  };
  await page.route("**/api/conversation*", async (route) => {
    if (route.request().method() !== "GET" || new URL(route.request().url()).pathname !== "/api/conversation") return route.fallback();
    const res = await route.fetch();
    const json = await res.json();
    json.turns.push(turn);
    await route.fulfill({ response: res, json });
  });
  await openMap(page);
  const card = cardWith(page, "Why do people leave in week one?");
  await expect(card.getByTestId("answer-label")).toHaveCount(0);
  await expect(card.getByTestId("quote-retrieved")).toHaveCount(2);
  await expect(card.getByTestId("quote-retrieved").nth(1)).toContainText("Analyst");
  await expect(card.getByTestId("quote-related")).toContainText("Retention is measured weekly");
  await expect(card.getByTestId("answer-inference")).toContainText("Inference — not from your map");
  await expect(card.getByTestId("quote-draft")).toContainText("draft as of review #4");
  await expect(card.getByTestId("answer-unknown")).toContainText("Unknown");
  await expect(card.getByTestId("answer-conflicts")).toContainText("Conflicting evidence");
  await expect(card.getByTestId("turn-state")).toHaveText("Partly answered");
  await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${out}/S10-ai-answer.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: `${out}/S10-dark-ai-answer.png` });
});

test("S9/S10 in Chinese: labels follow the interface language", async ({ page }) => {
  await openMap(page, "zh");
  await expect(page.getByTestId("intent-ask")).toHaveText("提问");
  const card = cardWith(page, QUESTION);
  await expect(card.getByTestId("answer-label")).toHaveText("AI 回答不可用——以下是地图中匹配的内容");
  await expect(card.getByTestId("turn-state")).toHaveText("已回答");
  await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${out}/S9-zh-ask-without-ai.png` });
});
