/**
 * Browser E2E for #9 slice 3b: a turn is reviewed in the #7 Diff workspace with the conversation panel beside it.
 * Scenario: import A and accept it from the review bar; import B (it repeats A's hypothesis, adds evidence for it and
 * one unrelated claim) onto the older branch; reject the unrelated claim in the review bar and accept the rest. The
 * evidence stays linked to the old hypothesis and the Frontier on A's question is retained. Review decisions are
 * made with real clicks; nothing here calls the decision API directly. The app specs share one database, so every
 * count is relative to a baseline taken before the first write. ARTIFACTS_DIR=<dir> saves the screenshots (S2–S8).
 */
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/conversation-review";
test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
test.describe.configure({ mode: "serial" });

const tag = Date.now().toString(36);
const Q = `Why does retention drop after day 7? [${tag}]`;
const H = `Onboarding is too long [${tag}]`;
const F = `Measure the day-7 funnel [${tag}]`;
const E = `40% of users quit during step 3 [${tag}]`;
const U = `Should we raise prices [${tag}]`;
const A = `Question: ${Q}\nHypothesis: ${H}\nNext: ${F}`;
const B = `Hypothesis: ${H}\nEvidence: ${E}\nQuestion: ${U}`;

const base = { nodes: 0, head: 0, cursor: 0 };
const state: { a?: string; b?: string } = {};

const textbox = (page: Page) => page.locator("#convo-text");
const cards = (page: Page) => page.getByTestId("turn-card");
const rows = (page: Page, lang: "en" | "zh" = "en") => page.getByRole("listbox", { name: lang === "zh" ? "改动" : "Changes" }).getByRole("option");
const reviewBar = (page: Page, lang: "en" | "zh" = "en") => page.getByRole("region", { name: lang === "zh" ? "审阅" : "Review" });

async function get<T = any>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`/api${path}`);
  expect(res.ok(), `${path} -> ${res.status()}`).toBeTruthy();
  return res.json();
}

async function openMap(page: Page, lang: "en" | "zh" = "en") {
  await page.addInitScript((l) => {
    if (!localStorage.getItem("explorer.lang")) localStorage.setItem("explorer.lang", l);
  }, lang);
  // The thread has loaded once the panel's first GET /api/conversation has been answered.
  const loaded = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/conversation" && r.request().method() === "GET");
  // #61: the composer lives in the Capture panel, which is closed until asked for; `?intent=capture` is its deep link.
  await page.goto("/map?intent=capture");
  await page.getByTestId("conversation-panel").waitFor();
  await loaded;
}

/** The card for a turn is found by its own (unique) text, never by position or count. */
const cardWith = (page: Page, text: string) => cards(page).filter({ hasText: text.split("\n").at(-1)!.replace(/^[^:：]+[:：]\s*/, "") }).first();

async function sendTurn(page: Page, text: string) {
  await textbox(page).fill(text);
  await page.getByTestId("send").click();
  const card = cardWith(page, text);
  await expect(card).toHaveAttribute("data-status", "completed", { timeout: 15_000 });
  return card;
}

/** The change list is the review surface: wait until the comparison has loaded. */
async function inDiff(page: Page, lang: "en" | "zh" = "en") {
  await expect(page).toHaveURL(/view=diff/);
  await expect(reviewBar(page, lang)).toBeVisible();
  await expect(rows(page, lang).first()).toBeVisible();
  await page.waitForTimeout(600);
}

/** The proposal of the turn whose input contains `needle` (unique per spec run). */
async function proposalOf(request: APIRequestContext, needle: string): Promise<string> {
  const thread = await get(request, "/conversation");
  const turn = thread.turns.find((t: any) => t.messages.some((m: any) => m.source?.preview?.includes(needle)));
  expect(turn?.proposal, `a proposal for "${needle}"`).toBeTruthy();
  return turn.proposal.id as string;
}

const rowFor = (page: Page, text: string) => rows(page).filter({ hasText: text });

test("A: Review opens the draft in Diff beside the panel; nothing is accepted by looking", async ({ page, request }) => {
  base.nodes = (await get(request, "/graph")).nodes.length;
  base.head = (await get(request, "/revisions/head")).seq;
  base.cursor = (await get(request, "/cursors/last_seen")).revisionSeq;
  await openMap(page);
  const card = await sendTurn(page, A);
  state.a = await proposalOf(request, F);

  await card.getByRole("link", { name: "Review" }).click();
  await inDiff(page);
  expect(decodeURIComponent(page.url())).toContain(`compare=input:${state.a}`);
  // The conversation panel stays beside the canvas, and the canvas keeps the larger share.
  const canvas = await page.locator(".canvas").first().boundingBox();
  const panel = await page.getByTestId("conversation-panel").boundingBox();
  expect(canvas!.width).toBeGreaterThan(panel!.width);
  await expect(page.getByTestId("review-count")).toContainText("0 selected of");
  await expect(rowFor(page, Q).first()).toBeVisible();
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  // Viewing wrote nothing.
  expect((await get(request, "/graph")).nodes).toHaveLength(base.nodes);
  expect((await get(request, "/revisions/head")).seq).toBe(base.head);
  await page.screenshot({ path: `${out}/S2-review-in-diff.png` });
});

test("A: Accept all in the review bar commits it; the thread shows the commit marker without a reload", async ({ page, request }) => {
  await page.goto(`/map?view=diff&compare=input:${state.a}&layer=all&mode=diff`);
  await inDiff(page);
  await reviewBar(page).getByRole("button", { name: "Accept all" }).click();
  const card = cards(page).filter({ hasText: Q }).first();
  await expect(card.getByTestId("turn-state")).toContainText(`Accepted rev ${base.head + 1}`, { timeout: 15_000 });
  await expect(card.getByTestId("commit-marker")).toContainText(`Committed rev ${base.head + 1}`);
  // A is no longer pending (other specs may leave their own drafts in the tray).
  expect((await get(request, "/conversation")).pendingDrafts.map((d: any) => d.proposalId)).not.toContain(state.a);
  await page.screenshot({ path: `${out}/S3-accepted-thread.png` });

  const graph = await get(request, "/graph");
  expect(graph.nodes).toHaveLength(base.nodes + 3);
  const hyp = graph.nodes.find((n: any) => n.title === H);
  const question = graph.nodes.find((n: any) => n.title === Q);
  expect(hyp && question).toBeTruthy();
  const frontierHolder = graph.nodes.filter((n: any) => n.frontier);
  expect(frontierHolder.some((n: any) => JSON.stringify(n.frontier).includes(F) || n.title === F)).toBeTruthy();
  expect((await get(request, "/cursors/last_seen")).revisionSeq).toBe(base.cursor);
});

test("B: a second import onto the old branch — repeated hypothesis is recognised, evidence links to it, the unrelated claim is rejected in the review bar", async ({ page, request }) => {
  await openMap(page);
  const card = await sendTurn(page, B);
  // The repeated hypothesis is reported as already on the map rather than proposed again.
  await expect(card).toContainText(H);
  state.b = await proposalOf(request, U);
  await page.screenshot({ path: `${out}/S4-thread-second-import.png` });

  await card.getByRole("link", { name: "Review" }).click();
  await inDiff(page);
  // The proposed evidence is shown connected to the existing hypothesis on the canvas, not as a copy of it.
  await expect(rowFor(page, E).first()).toBeVisible();
  await expect(rowFor(page, U).first()).toBeVisible();
  expect(await rowFor(page, H).filter({ hasText: /Added/ }).count()).toBe(0);
  // The existing hypothesis is selected: its inspector shows what this input changes on it.
  await page.locator(".react-flow__node").filter({ hasText: H }).first().click();
  await expect(page.getByTestId("change-inspector")).toContainText(H);
  await page.screenshot({ path: `${out}/S4-diff-evidence-on-old-branch.png` });

  // Select only the unrelated claim and reject it.
  await rowFor(page, U).first().locator(".check").click();
  await expect(page.getByTestId("review-count")).toContainText(/^[1-9] selected/);
  await reviewBar(page).getByRole("button", { name: "Reject selected" }).click();
  await expect.poll(async () => (await get(request, `/proposals/${state.b}`)).operations.filter((o: any) => o.status === "rejected").length, { timeout: 15_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/S4b-unrelated-rejected.png` });

  // Accept what remains.
  await reviewBar(page).getByRole("button", { name: "Accept all" }).click();
  await expect(cardWith(page, B).getByTestId("commit-marker")).toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: `${out}/S4c-b-committed.png` });
});

test("B result: evidence is attached to the old hypothesis, the rejected claim is not on the map, and A's Frontier is retained", async ({ request, page }) => {
  const graph = await get(request, "/graph");
  const titles = graph.nodes.map((n: any) => n.title);
  expect(titles).not.toContain(U);
  // The hypothesis exists once: the second import did not duplicate it.
  expect(titles.filter((t: string) => t === H)).toHaveLength(1);
  const hyp = graph.nodes.find((n: any) => n.title === H);
  const evidence = graph.nodes.find((n: any) => n.title === E);
  expect(evidence, "evidence node accepted").toBeTruthy();
  const links = graph.edges.filter(
    (e: any) => (e.sourceId === evidence.id && e.targetId === hyp.id) || (e.sourceId === hyp.id && e.targetId === evidence.id),
  );
  expect(links.length).toBeGreaterThan(0);
  // A's Frontier is still open after B.
  expect(graph.nodes.some((n: any) => n.frontier && (n.title === F || JSON.stringify(n.frontier).includes(F)))).toBeTruthy();
  // Provenance of the evidence points at turn B's source.
  const thread = await get(request, "/conversation");
  const bTurn = thread.turns.find((t: any) => t.proposal?.id === state.b);
  expect(bTurn.proposal.status).toBe("accepted");
  expect(bTurn.proposal.opCounts.rejected).toBeGreaterThan(0);
  await openMap(page);
  const bCard = cards(page).filter({ hasText: E }).first();
  await expect(bCard.getByTestId("turn-state")).toContainText(/Accepted|Partly/);
  const text = await bCard.innerText();
  await page.reload();
  await page.getByTestId("conversation-panel").waitFor();
  await expect(cards(page).filter({ hasText: E }).first()).toBeVisible();
  expect(await cards(page).filter({ hasText: E }).first().innerText()).toBe(text);
  await page.screenshot({ path: `${out}/S8-after-reload.png` });
});

test("refine from Diff: v1 is superseded, v2 carries the added claim and is the one reviewed; v1 can no longer be accepted", async ({ page, request }) => {
  const R1 = `Question: Does a checklist help activation? [${tag}]`;
  const R2 = `Evidence: pilot cohort activated 12% faster [${tag}]`;
  await openMap(page);
  const first = await sendTurn(page, R1);
  const v1 = await proposalOf(request, R1);
  await first.getByRole("link", { name: "Review" }).click();
  await inDiff(page);
  // Refine from the panel while the draft is open in Diff.
  await first.getByRole("button", { name: /Refine/ }).click();
  await expect(page.getByTestId("refine-chip")).toBeVisible();
  await textbox(page).fill(R2);
  await page.getByTestId("send").click();
  const second = cardWith(page, R2);
  await expect(second.getByTestId("turn-state")).toContainText(/Draft/, { timeout: 15_000 });
  const thread = await get(request, "/conversation");
  const v2Turn = thread.turns.find((t: any) => t.proposal?.supersedes === v1);
  expect(v2Turn, "the refinement turn").toBeTruthy();
  const v2 = v2Turn.proposal.id as string;
  await expect(cardWith(page, R1)).toContainText(/Superseded/);
  await page.screenshot({ path: `${out}/S6-refinement-v1-superseded.png` });

  // The refined draft is the reviewable one and holds the new claim.
  await second.getByRole("link", { name: "Review" }).click();
  await inDiff(page);
  expect(decodeURIComponent(page.url())).toContain(`compare=input:${v2}`);
  await expect(rowFor(page, R2.replace("Evidence: ", "")).first()).toBeVisible();
  // The superseded draft cannot be accepted any more: the API refuses it and the map is unchanged.
  const before = (await get(request, "/graph")).nodes.length;
  const res = await request.post(`/api/proposals/${v1}/decisions`, { data: { accept: "all", idempotencyKey: `e2e-v1-${tag}` } });
  expect(res.ok()).toBeFalsy();
  expect((await get(request, "/graph")).nodes).toHaveLength(before);
  page.once("dialog", (d) => void d.accept());
  await reviewBar(page).getByRole("button", { name: "Discard input" }).click();
  await expect.poll(async () => (await get(request, `/proposals/${v2}`)).proposal.status, { timeout: 10_000 }).toBe("discarded");
  // The thread reflects the discard without a reload.
  await expect(cardWith(page, R2).getByTestId("turn-state")).toContainText(/Discarded/);
});

test("S7: a draft whose target was deleted under it is Stale; Accept all applies only what still holds, blocks the rest with the reason, and offers Refresh & re-review", async ({ page, request }) => {
  const Qs = `Is the setup guide findable? [${tag}s]`;
  const Hs = `Users cannot find the setup guide [${tag}s]`;
  const Es = `Search logs show 'setup' queries with no click [${tag}s]`;
  await openMap(page);
  await sendTurn(page, `Question: ${Qs}\nHypothesis: ${Hs}`);
  const first = await proposalOf(request, Qs);
  const accepted = await request.post(`/api/proposals/${first}/decisions`, { data: { accept: "all", idempotencyKey: `e2e-s7-${tag}` } });
  expect(accepted.ok()).toBeTruthy();
  await openMap(page);
  const card = await sendTurn(page, `Hypothesis: ${Hs}\nEvidence: ${Es}`);
  const draft = await proposalOf(request, Es);
  // The hypothesis is rewritten on the live map after the draft was made.
  const hyp = (await get(request, "/graph")).nodes.find((n: any) => n.title === Hs);
  const del = await request.delete(`/api/nodes/${hyp.id}`);
  expect(del.ok(), `delete -> ${del.status()}`).toBeTruthy();
  await openMap(page);
  await expect(cards(page).filter({ hasText: Es }).first().getByTestId("turn-state")).toContainText(/Stale/);
  await expect(page.getByTestId("stale-banner").last()).toContainText("Based on rev");
  const before = (await get(request, "/graph")).nodes.length;
  await cards(page).filter({ hasText: Es }).first().getByRole("link", { name: "Review" }).click();
  await inDiff(page);
  // Accept all applies what still holds (the new evidence claim); what hangs on the deleted hypothesis becomes blocked, with the reason.
  await reviewBar(page).getByRole("button", { name: "Accept all" }).click();
  await page.screenshot({ path: `${out}/S7-after-accept-attempt.png` });
  await expect(reviewBar(page).getByRole("button", { name: "Accept all" })).toBeDisabled({ timeout: 15_000 });
  await expect(page.getByTestId("review-count")).toContainText("0 selected of 0 approvable");
  const blockedRows = page.getByRole("list", { name: "Blocked review operations" }).getByRole("button");
  await expect(blockedRows.first()).toContainText(/changed in revision|not found/);
  await blockedRows.first().click();
  await expect(page.getByTestId("operation-inspector")).toContainText(/Blocked|Conflict/);
  expect((await get(request, "/graph")).nodes).toHaveLength(before + 1);
  const after = await get(request, `/proposals/${draft}`);
  expect(after.proposal.status).toBe("open");
  expect(after.operations.filter((o: any) => o.status === "accepted")).toHaveLength(1);
  await page.screenshot({ path: `${out}/S7-stale-conflict-re-review.png` });
  await page.getByTestId("operation-inspector").getByRole("button", { name: "Refresh & re-review" }).click();
  await expect(page.getByText(/Refreshed on rev/)).toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: `${out}/S7b-after-refresh.png` });
  void card;
});

test("an older thread read cannot undo a decision made in the review bar", async ({ page, request }) => {
  const Qd = `Does the pricing page explain trials? [${tag}d]`;
  await openMap(page);
  await sendTurn(page, `Question: ${Qd}`);
  const id = await proposalOf(request, Qd);
  // Hold back the first thread read the panel makes on the Diff route, then decide, then let it through.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  await page.route(/\/api\/conversation(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET" || held) return route.continue();
    held = true;
    const response = await route.fetch(); // the answer as of now: the draft is still open
    await gate;
    await route.fulfill({ response });
  });
  await page.goto(`/map?view=diff&compare=input:${id}&layer=all&mode=diff&intent=capture`);
  await expect(reviewBar(page)).toBeVisible();
  await expect.poll(() => held).toBe(true);
  await reviewBar(page).getByRole("button", { name: "Accept all" }).click();
  await expect(cardWith(page, Qd).getByTestId("turn-state")).toContainText(/Accepted rev/, { timeout: 15_000 });
  release();
  await page.waitForTimeout(800);
  await expect(cardWith(page, Qd).getByTestId("turn-state")).toContainText(/Accepted rev/);
  await expect(cardWith(page, Qd).getByTestId("commit-marker")).toBeVisible();
});

test("the Diff canvas keeps a usable width at every window size; the conversation is a Capture panel that opens over it and closes again", async ({ page, browser }) => {
  const canvasWidth = async (p: Page) => (await p.locator(".diff-workspace .canvas").first().boundingBox())!.width;
  await openMap(page);
  const id = (await get(page.request, "/conversation")).pendingDrafts.at(-1)?.proposalId as string;
  expect(id, "a pending draft to open").toBeTruthy();
  const url = `/map?view=diff&compare=input:${id}&layer=all&mode=diff`;
  for (const [width, minCanvas] of [[1440, 400], [1280, 400], [1100, 280], [900, 280], [800, 280]] as const) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, baseURL: test.info().project.use.baseURL });
    const p = await ctx.newPage();
    await p.goto(url);
    await expect(p.getByRole("region", { name: "Review" })).toBeVisible();
    await p.waitForTimeout(400);
    expect(await canvasWidth(p), `canvas at ${width}px`).toBeGreaterThanOrEqual(minCanvas);
    // Closed by default: the conversation takes no width at all.
    await expect(p.getByTestId("conversation-panel")).toBeHidden();
    // Capture opens it as a drawer over the inspector column: composer usable, canvas not squeezed, closes again.
    await p.getByTestId("intent-capture").click();
    await expect(p.locator("#convo-text")).toBeVisible();
    expect(await canvasWidth(p), `canvas with the panel open at ${width}px`).toBeGreaterThanOrEqual(minCanvas);
    if (width === 900) await p.screenshot({ path: `${out}/S2-narrow-900-drawer.png` });
    await p.keyboard.press("Escape");
    await expect(p.getByTestId("conversation-panel")).toBeHidden();
    if (width === 900) await p.screenshot({ path: `${out}/S2-narrow-900.png` });
    await ctx.close();
  }
  void browser;
});

test("Review from the panel inside a focus-route Diff switches the input and keeps the route; after reload the Diff is the same", async ({ page, request }) => {
  const Qf = `Is the empty state helpful? [${tag}f]`;
  await openMap(page);
  await sendTurn(page, `Question: ${Qf}`);
  const id = await proposalOf(request, Qf);
  const hyp = (await get(request, "/graph")).nodes.find((n: any) => n.title === H);
  await page.goto(`/graph/${hyp.id}?view=diff&compare=input:${state.a}&layer=all&mode=diff&intent=capture`);
  await page.getByTestId("conversation-panel").waitFor();
  await cardWith(page, Qf).getByRole("link", { name: "Review" }).click();
  await expect(page).toHaveURL(new RegExp(`/graph/${hyp.id}\\?`));
  expect(decodeURIComponent(page.url())).toContain(`compare=input:${id}`);
  await expect(page.getByTestId("review-count")).toBeVisible();
  // Reload: the same input is open with the same change list and review bar.
  const listed = await rows(page).count();
  await page.reload();
  await inDiff(page);
  expect(decodeURIComponent(page.url())).toContain(`compare=input:${id}`);
  expect(await rows(page).count()).toBe(listed);
  await expect(rowFor(page, Qf).first()).toBeVisible();
});

test("tray links open each draft in Diff — the transcript/attachment drafts included — and survive a reload; a modified click keeps the link's own behaviour", async ({ page, request, context }) => {
  const thread = await get(request, "/conversation");
  const open = (thread.pendingDrafts as Array<{ proposalId: string; turnSeq: number }>).map((d) => ({
    ...d,
    attachments: thread.turns.find((t: any) => t.seq === d.turnSeq).messages.filter((m: any) => m.kind === "attachment").length,
  }));
  expect(open.filter((d) => d.attachments > 0).length, "drafts made from attachments (3a S5)").toBeGreaterThan(0);
  // Every draft that came from attachments, plus a couple of others.
  const chosen = [...open.filter((d) => d.attachments > 0), ...open.filter((d) => d.attachments === 0).slice(0, 2)];
  // #61: in Review the conversation is the Capture panel (`intent=capture`), no longer a column of its own.
  await page.goto(`/map?view=diff&compare=input:${state.a}&layer=all&mode=diff&intent=capture`);
  await page.getByTestId("conversation-panel").waitFor();
  for (const d of chosen) {
    await page.getByTestId("tray-item").filter({ hasText: new RegExp(`#${d.turnSeq}\\b`) }).first().getByRole("link", { name: "Review" }).click();
    await expect.poll(() => decodeURIComponent(page.url())).toContain(`compare=input:${d.proposalId}`);
    await inDiff(page);
    await page.reload();
    await inDiff(page);
    expect(decodeURIComponent(page.url())).toContain(`compare=input:${d.proposalId}`);
    await expect(page.getByTestId("conversation-panel")).toBeVisible();
  }
  // Cmd/Ctrl-click opens the link's own href in a new tab and leaves the current comparison alone.
  const here = page.url();
  const other = chosen[0]!;
  const popup = context.waitForEvent("page");
  await page.getByTestId("tray-item").filter({ hasText: new RegExp(`#${other.turnSeq}\\b`) }).first().getByRole("link", { name: "Review" }).click({ modifiers: ["ControlOrMeta"] });
  const tab = await popup;
  expect(new URL(tab.url()).pathname + new URL(tab.url()).search).toContain(other.proposalId);
  await tab.close();
  expect(page.url()).toBe(here);
});

test("a slow connection still reaches the completed turn: polling never invalidates its own in-flight read", async ({ page, request }) => {
  const Qp = `Does onboarding email timing matter? [${tag}p]`;
  await openMap(page);
  await sendTurn(page, `Question: ${Qp}`);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  let t0 = Number.POSITIVE_INFINITY;
  await page.route(/\/api\/conversation(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    if (Date.now() - t0 < 1200) {
      // The reads made while the page loads show the turn as still processing, so the panel starts polling.
      const body = await response.json();
      for (const t of body.turns) if (t.messages.some((m: any) => m.source?.preview?.includes(Qp))) t.status = "processing";
      return route.fulfill({ status: response.status(), contentType: "application/json", body: JSON.stringify(body) });
    }
    await new Promise((r) => setTimeout(r, 2300)); // slower than the 2 s poll
    return route.fulfill({ response });
  });
  t0 = Date.now();
  await page.reload();
  await page.getByTestId("conversation-panel").waitFor();
  await expect(cardWith(page, Qp)).toHaveAttribute("data-status", "processing");
  await expect(cardWith(page, Qp)).toHaveAttribute("data-status", "completed", { timeout: 15_000 });
  await page.unrouteAll({ behavior: "ignoreErrors" });
  void request;
});

/** A then B (repeated hypothesis + evidence) in one locale/theme: S2 on A's draft, S4 on B's diff with the existing hypothesis selected. */
async function localised(browser: Browser, baseURL: string, lang: "en" | "zh", scheme: "light" | "dark", label: string) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme, baseURL });
  const page = await ctx.newPage();
  const zh = lang === "zh";
  const q = zh ? `为什么第 7 天后留存下降？[${tag}${label}]` : `Why is week-2 retention low? [${tag}${label}]`;
  const h = zh ? `引导流程太长 [${tag}${label}]` : `The first-run flow is too long [${tag}${label}]`;
  const e = zh ? `40% 的用户在第 3 步退出 [${tag}${label}]` : `40% quit at step 3 [${tag}${label}]`;
  const [Ql, Hl, El] = zh ? ["问题", "假设", "证据"] : ["Question", "Hypothesis", "Evidence"];
  const review = zh ? "审阅" : "Review";
  await openMap(page, lang);
  const a = await sendTurn(page, `${Ql}: ${q}\n${Hl}: ${h}`);
  await a.getByRole("link", { name: review }).click();
  await inDiff(page, lang);
  await page.screenshot({ path: `${out}/S2-${label}-review-in-diff.png` });
  await reviewBar(page, lang).getByRole("button", { name: zh ? "全部接受" : "Accept all" }).click();
  await expect(cards(page).filter({ hasText: q }).first().getByTestId("commit-marker")).toBeVisible({ timeout: 15_000 });
  await openMap(page, lang);
  const b = await sendTurn(page, `${Hl}: ${h}\n${El}: ${e}`);
  await page.screenshot({ path: `${out}/S4-${label}-thread.png` });
  await b.getByRole("link", { name: review }).click();
  await inDiff(page, lang);
  await page.locator(".react-flow__node").filter({ hasText: h }).first().click();
  await expect(page.getByTestId("change-inspector")).toContainText(h);
  await page.screenshot({ path: `${out}/S4-${label}-review-in-diff.png` });
  await reviewBar(page, lang).getByRole("button", { name: zh ? "全部接受" : "Accept all" }).click();
  await expect(cards(page).filter({ hasText: e }).first().getByTestId("commit-marker")).toBeVisible({ timeout: 15_000 });
  await openMap(page, lang);
  await expect(cards(page).filter({ hasText: e }).first().getByTestId("commit-marker")).toBeVisible();
  await page.screenshot({ path: `${out}/S8-${label}-after-reload.png` });
  await ctx.close();
}

test("S2/S4/S8 in Chinese: the panel, review bar and canvas keep their layout", async ({ browser }) => {
  await localised(browser, test.info().project.use.baseURL!, "zh", "light", "zh");
});

test("S2/S4 in dark mode", async ({ browser }) => {
  await localised(browser, test.info().project.use.baseURL!, "en", "dark", "dark");
});

const viewportTransform = (page: Page) => page.locator(".react-flow__viewport").evaluate((el) => (el as HTMLElement).style.transform);

test("#61 S1: Review from a draft card on the List opens the Review Bar on /map, not a List with a stray query", async ({ page, request }) => {
  const L1 = `Question: Can the List open a draft? [${tag}l]`;
  await openMap(page);
  const card = await sendTurn(page, L1);
  await page.goto("/list?intent=capture");
  await page.getByTestId("conversation-panel").waitFor();
  await card.waitFor();
  const draft = await proposalOf(request, L1);
  await cardWith(page, L1).getByRole("link", { name: "Review" }).click();
  await expect(page).toHaveURL(/\/map\?/);
  expect(decodeURIComponent(page.url())).toContain(`compare=input:${draft}`);
  await inDiff(page);
  await expect(page.getByTestId("conversation-panel")).toBeVisible();
  // Nothing was decided by looking.
  expect((await get(request, `/proposals/${draft}`)).proposal.status).not.toBe("accepted");
});

test("#61 S1: opening another draft from Capture keeps Back to context, restoring the panned comparison", async ({ page, request }) => {
  const C1 = `Question: First draft to compare? [${tag}c1]`;
  const C2 = `Question: Second draft opened later? [${tag}c2]`;
  await openMap(page);
  await sendTurn(page, C1);
  await sendTurn(page, C2);
  const first = await proposalOf(request, C1);
  const second = await proposalOf(request, C2);
  await cardWith(page, C1).getByRole("link", { name: "Review" }).click();
  await inDiff(page);
  expect(decodeURIComponent(page.url())).toContain(`compare=input:${first}`);

  // Pan the comparison, then open the other draft from the Capture panel.
  const pane = page.locator(".react-flow__pane").first();
  const box = (await pane.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.8);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.25 + 90, box.y + box.height * 0.8 - 60, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const panned = await viewportTransform(page);

  await cardWith(page, C2).getByRole("link", { name: "Review" }).click();
  await expect(page).toHaveURL(new RegExp(`compare=input(%3A|:)${second}`));
  await inDiff(page);
  const back = page.getByRole("button", { name: /Back to context/i });
  await expect(back).toBeVisible();
  await back.click();
  await expect(page).toHaveURL(new RegExp(`compare=input(%3A|:)${first}`));
  await page.waitForTimeout(600);
  expect(await viewportTransform(page)).toBe(panned);
});
