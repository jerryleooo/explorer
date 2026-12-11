/**
 * Browser E2E for the conversation panel (#9 slice 3a): composer, thread, tray, retention and reload, against
 * `vite dev` on a fresh local D1 (playwright.app.config.ts). Review decisions go through the #6 API; in-place review
 * on the canvas is slice 3b and is not claimed here. ARTIFACTS_DIR=<dir> saves the screenshots (S1, S5, S11, S12, S13).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/conversation";

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
test.describe.configure({ mode: "serial" });

/** The app specs share one database, so counts are relative to what was there before the first write. */
const base = { nodes: 0, head: 0, cursor: 0 };

const A = "Question: Why does retention drop after day 7?\nHypothesis: Onboarding is too long";
const A_ZH = "问题：为什么第 7 天之后留存会下降？\n假设：新手引导太长了";

async function openMap(page: Page, lang: "en" | "zh" = "en") {
  await page.addInitScript((l) => {
    if (!localStorage.getItem("explorer.lang")) localStorage.setItem("explorer.lang", l);
  }, lang);
  // #61: the composer lives in the Capture panel, which is closed until asked for; `?intent=capture` is its deep link.
  await page.goto("/map?intent=capture");
  await page.getByTestId("conversation-panel").waitFor();
}

const textbox = (page: Page) => page.locator("#convo-text");
const send = (page: Page) => page.getByTestId("send");
const cards = (page: Page) => page.getByTestId("turn-card");

async function get<T = any>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`/api${path}`);
  expect(res.ok(), `${path} -> ${res.status()}`).toBeTruthy();
  return res.json();
}

async function post<T = any>(request: APIRequestContext, path: string, data: unknown): Promise<T> {
  const res = await request.post(`/api${path}`, { data });
  expect(res.ok(), `${path} -> ${res.status()} ${await res.text()}`).toBeTruthy();
  return res.json();
}

test("S1: empty map with the conversation panel open and the composer in Add to map; reading the thread writes nothing", async ({ page, request }) => {
  await openMap(page);
  await expect(page.getByTestId("thread-empty")).toBeVisible();
  // The dev entry advertises its stand-in AI, so the mode switch is shown; the default is the structural import.
  await expect(page.getByTestId("mode-structural")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("mode-structural")).toContainText("no AI");
  // Ask is available (#9 slice 4b); the composer starts in "Add to map".
  await expect(page.getByTestId("intent-ask")).toBeEnabled();
  await expect(page.getByTestId("intent-organize")).toHaveAttribute("aria-pressed", "true");
  await expect(send(page)).toBeDisabled();
  const thread = await get(request, "/conversation");
  expect(thread).toMatchObject({ persisted: false, turns: [], pendingDrafts: [] });
  // The canvas stays the dominant area at the default width.
  const canvas = await page.locator(".canvas").boundingBox();
  const panel = await page.getByTestId("conversation-panel").boundingBox();
  expect(canvas!.width).toBeGreaterThan(panel!.width);
  await page.screenshot({ path: `${out}/S1-empty-map-composer.png` });
  await page.getByRole("button", { name: "中", exact: true }).click();
  await expect(page.getByTestId("mode-structural")).toContainText("结构化导入");
  await expect(page.getByTestId("thread-empty")).toBeVisible();
  await page.screenshot({ path: `${out}/S1-zh-empty-map-composer.png` });
});

test("send A: a draft card, a tray entry, the accepted map and revision count untouched; Enter during IME composition does not submit", async ({ page, request }) => {
  base.nodes = (await get(request, "/graph")).nodes.length;
  base.head = (await get(request, "/revisions/head")).seq;
  base.cursor = (await get(request, "/cursors/last_seen")).revisionSeq;
  await openMap(page);
  await textbox(page).fill(A);
  await page.getByTestId("text-origin").selectOption("personal");

  // IME safety: Enter while composing must not submit.
  await textbox(page).evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })));
  await page.waitForTimeout(150);
  expect((await get(request, "/conversation")).turns).toHaveLength(0);

  await textbox(page).press("Enter");
  const card = cards(page).first();
  await expect(card).toHaveAttribute("data-status", "completed");
  await expect(card.getByTestId("turn-state")).toContainText("Draft · 3 changes");
  await expect(card.getByTestId("assistant-message")).toContainText("Assistant · not in your map");
  await expect(card.getByTestId("assistant-message")).toContainText("Nothing changes in your map until you accept it");
  await expect(page.getByTestId("tray-count")).toHaveText("1");
  await expect(textbox(page)).toHaveValue("");
  expect(new URL(page.url()).pathname).toBe("/map");

  expect((await get(request, "/graph")).nodes).toHaveLength(base.nodes);
  expect((await get(request, "/revisions/head")).seq).toBe(base.head);
  const thread = await get(request, "/conversation");
  expect(thread.pendingDrafts).toHaveLength(1);
  expect(thread.turns[0].messages.find((m: any) => m.kind === "text").source.origin).toBe("personal");
});

test("decide through the #6 API, reload: statuses, commit marker and messages are identical after reload", async ({ page, request }) => {
  const thread = await get(request, "/conversation");
  const proposalId = thread.turns[0].proposal.id as string;
  await post(request, `/proposals/${proposalId}/decisions`, { accept: "all", idempotencyKey: "e2e-accept-a" });
  await openMap(page);
  const card = cards(page).first();
  await expect(card.getByTestId("turn-state")).toContainText(`Accepted rev ${base.head + 1}`);
  await expect(card.getByTestId("commit-marker")).toContainText(`Committed rev ${base.head + 1} · 3 of 3 changes`);
  await expect(page.getByTestId("tray-count")).toHaveText("0");
  const before = await card.innerText();
  await page.reload();
  await page.getByTestId("conversation-panel").waitFor();
  await expect(cards(page).first()).toHaveAttribute("data-status", "completed");
  expect(await cards(page).first().innerText()).toBe(before);
  expect((await get(request, "/graph")).nodes).toHaveLength(base.nodes + 2);
  expect((await get(request, "/cursors/last_seen")).revisionSeq).toBe(base.cursor);
});

test("S5: transcript + two attachments with per-source origin chips; both proposals are listed", async ({ page, request }) => {
  await openMap(page);
  await textbox(page).fill("user: Hypothesis: churn is driven by price\nassistant: Evidence: the pricing page bounce rate is 60%");
  await page.getByTestId("file-input").setInputFiles([
    { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("Question: What about annual plans?") },
    { name: "analyst.txt", mimeType: "text/plain", buffer: Buffer.from("Finding: Annual plans retain better") },
  ]);
  const attachments = page.getByTestId("attachment");
  await expect(attachments).toHaveCount(2);
  await attachments.nth(0).locator("select").selectOption("personal");
  await attachments.nth(1).locator("select").selectOption("external");
  await send(page).click();
  const card = cards(page).nth(1);
  await expect(card).toHaveAttribute("data-status", "completed");
  const origins = await card.locator(".msg-input .origin-chip").allInnerTexts();
  expect(origins).toEqual(["Unspecified", "My thinking", "External"]);
  await expect(page.getByTestId("tray-count")).toHaveText("1");
  await expect(cards(page)).toHaveCount(2); // both proposals are listed: turn 1 (accepted) and turn 2 (draft)
  const thread = await get(request, "/conversation");
  expect(thread.turns[1].messages.filter((m: any) => m.source).map((m: any) => m.source.origin)).toEqual(["unknown", "personal", "external"]);
  await page.screenshot({ path: `${out}/S5-transcript-attachments-origins.png` });
});

test("S13: unsupported files are 'won't be read' chips before sending and 'Not read' notices after; links are not opened", async ({ page }) => {
  await openMap(page);
  await textbox(page).fill("Question: What does the report say? https://example.com/report");
  await page.getByTestId("file-input").setInputFiles([
    { name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") },
    { name: "extra.md", mimeType: "text/markdown", buffer: Buffer.from("Hypothesis: The report supports churn from price") },
  ]);
  await expect(page.getByTestId("unsupported-attachment")).toContainText("won't be read");
  await send(page).click();
  const card = cards(page).last();
  await expect(card).toHaveAttribute("data-status", "completed");
  await expect(card.getByTestId("unsupported-chip")).toHaveCount(2);
  await expect(card).toContainText("report.pdf");
  await expect(card).toContainText("Links were not opened");
  await page.screenshot({ path: `${out}/S13-unsupported-chips.png` });
});

test("a 413 keeps everything: after reload the composer text, attachments, origins and the error are restored from IndexedDB; nothing was written", async ({ page, request }) => {
  const turnsBefore = (await get(request, "/conversation")).turns.length;
  await openMap(page);
  await textbox(page).fill("Question: this one is too big");
  await page.getByTestId("text-origin").selectOption("external");
  await page.getByTestId("file-input").setInputFiles([{ name: "big.txt", mimeType: "text/plain", buffer: Buffer.from("y".repeat(400_001)) }]);
  await page.getByTestId("attachment").first().locator("select").selectOption("personal");
  await send(page).click();
  await expect(page.getByTestId("composer-error")).toContainText("Nothing was sent");
  await expect(page.getByTestId("composer-error")).toContainText("big.txt");
  expect((await get(request, "/conversation")).turns).toHaveLength(turnsBefore);

  await page.waitForTimeout(500); // IndexedDB writes are debounced
  await page.reload();
  await page.getByTestId("conversation-panel").waitFor();
  await expect(textbox(page)).toHaveValue("Question: this one is too big");
  await expect(page.getByTestId("text-origin")).toHaveValue("external");
  await expect(page.getByTestId("attachment")).toHaveCount(1);
  await expect(page.getByTestId("attachment").first().locator("select")).toHaveValue("personal");
  await expect(page.getByTestId("composer-error")).toContainText("big.txt");
  // Clean up the retained draft for the next test.
  await page.getByTestId("attachment").first().getByRole("button").click();
  await textbox(page).fill("");
});

test("a network error keeps the text, reconciles by clientTurnId, and sending again creates exactly one turn", async ({ page, request }) => {
  const turnsBefore = (await get(request, "/conversation")).turns.length;
  await openMap(page);
  let aborted = false;
  await page.route("**/api/conversation/turns", async (route) => {
    if (route.request().method() === "POST" && !aborted) {
      aborted = true;
      await route.abort("connectionfailed");
    } else await route.continue();
  });
  await textbox(page).fill("Question: Does a flaky network lose my input?");
  await send(page).click();
  await expect(page.getByTestId("composer-error")).toContainText("Couldn't reach the server");
  await expect(textbox(page)).toHaveValue("Question: Does a flaky network lose my input?");
  expect((await get(request, "/conversation")).turns).toHaveLength(turnsBefore);
  await send(page).click();
  await expect(cards(page)).toHaveCount(turnsBefore + 1);
  expect((await get(request, "/conversation")).turns).toHaveLength(turnsBefore + 1);
});

test("an acknowledged send keeps edits typed while waiting, even after reload", async ({ page, request }) => {
  const before = (await get(request, "/conversation")).turns.length;
  await openMap(page);
  let holdFirstResponse = true;
  let notifyAdmitted!: () => void;
  let releaseResponse!: () => void;
  const admitted = new Promise<void>((resolve) => { notifyAdmitted = resolve; });
  const released = new Promise<void>((resolve) => { releaseResponse = resolve; });
  await page.route("**/api/conversation/turns", async (route) => {
    if (route.request().method() !== "POST" || !holdFirstResponse) {
      await route.continue();
      return;
    }
    holdFirstResponse = false;
    const response = await route.fetch();
    notifyAdmitted();
    await released;
    await route.fulfill({ response });
  });

  await textbox(page).fill("Question: Which retention metric should we track first?");
  await send(page).click();
  const nextText = "Hypothesis: Weekly retention is a better signal";
  try {
    await admitted;
    await textbox(page).fill(nextText);
    await page.getByTestId("text-origin").selectOption("personal");
  } finally {
    releaseResponse();
  }
  await expect(cards(page)).toHaveCount(before + 1);
  await expect(send(page)).toBeEnabled();
  await expect(textbox(page)).toHaveValue(nextText);

  await page.reload();
  await expect(textbox(page)).toHaveValue(nextText);
  await expect(page.getByTestId("text-origin")).toHaveValue("personal");
  await send(page).click();
  await expect(cards(page)).toHaveCount(before + 2);
  const thread = await get(request, "/conversation");
  expect(thread.turns.at(-1).messages[0].source.preview).toBe(nextText);
});

test("S11/S12: when AI fails the turn shows the real reason, keeps the input, offers Retry, Edit & resend and a structural option that claims no AI analysis", async ({ page, request }) => {
  await openMap(page);
  await page.getByTestId("mode-ai").click();
  await textbox(page).fill("Hypothesis: Annual plans reduce churn\nEvidence: annual customers renew at 90%");
  await page.getByTestId("text-origin").selectOption("personal");
  await send(page).click();
  const failed = cards(page).last();
  await expect(failed).toHaveAttribute("data-status", "failed");
  const error = failed.getByTestId("turn-error");
  await expect(error).toContainText("runtime_unavailable");
  await expect(error).toContainText("Your input was kept");
  await expect(failed.getByTestId("user-input")).toContainText("Annual plans reduce churn");
  await expect(error.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(error.getByRole("button", { name: "Edit & resend" })).toBeVisible();
  await expect(error.getByRole("button", { name: "Send with structural import instead" })).toBeVisible();
  const turn = (await get(request, "/conversation")).turns.at(-1);
  expect(turn.proposal).toBeNull();
  expect(turn.error).toMatchObject({ code: "runtime_unavailable", retryable: true });
  await page.screenshot({ path: `${out}/S11-ai-unavailable-structural-option.png` });

  await error.getByRole("button", { name: "Retry" }).click();
  await expect(failed.locator(".turn-head")).toContainText("Attempt 2");
  await expect(failed).toHaveAttribute("data-status", "failed");
  await page.screenshot({ path: `${out}/S12-failed-turn-retry-edit.png` });

  await error.getByRole("button", { name: "Edit & resend" }).click();
  await expect(textbox(page)).toHaveValue(/Annual plans reduce churn/);
  await expect(page.getByTestId("text-origin")).toHaveValue("personal");
  await textbox(page).fill("");

  await error.getByRole("button", { name: "Send with structural import instead" }).click();
  const converted = cards(page).last();
  await expect(converted).toHaveAttribute("data-status", "completed");
  await expect(converted.getByTestId("assistant-message")).toContainText("does not rewrite existing claims");
  const after = await get(request, "/conversation");
  expect(after.turns.at(-1).copiedFromTurnId).toBe(turn.id);
  expect(after.turns.at(-1).producer.capabilityId).toBe("structural-import");
});

test("a stale draft shows the banner and a tray flag after another draft is accepted; the drafts stay independently reviewable", async ({ page, request }) => {
  await openMap(page);
  const before = (await get(request, "/conversation")).pendingDrafts.length;
  await textbox(page).fill("Question: Stale draft candidate");
  await send(page).click();
  await expect(page.getByTestId("tray-count")).toHaveText(String(before + 1));
  const thread = await get(request, "/conversation");
  const other = thread.pendingDrafts.find((d: any) => d.turnSeq !== thread.turns.at(-1).seq) ?? thread.pendingDrafts[0];
  await post(request, `/proposals/${other.proposalId}/decisions`, { accept: "all", idempotencyKey: `e2e-stale-${other.proposalId}` });
  await page.reload();
  await page.getByTestId("conversation-panel").waitFor();
  const stale = page.getByTestId("tray-item").filter({ hasText: "Stale" });
  await expect(stale.first()).toBeVisible();
  await expect(page.getByTestId("stale-banner").first()).toContainText("Based on rev");
});

test("Chinese: labels, summary templates and input are shown in Chinese; user content is verbatim; S5 zh variant", async ({ page, request }) => {
  await openMap(page, "zh");
  await expect(page.getByTestId("mode-structural")).toContainText("结构化导入");
  await textbox(page).fill(A_ZH);
  await page.getByTestId("text-origin").selectOption("personal");
  await send(page).click();
  const card = cards(page).last();
  await expect(card).toHaveAttribute("data-status", "completed");
  await expect(card.getByTestId("assistant-message")).toContainText("已提出");
  await expect(card.getByTestId("assistant-message")).toContainText("接受之前，你的地图不会改变");
  await expect(card.getByTestId("user-input")).toContainText("为什么第 7 天之后留存会下降？");
  const turn = (await get(request, "/conversation")).turns.at(-1);
  expect(turn.messages.find((m: any) => m.kind === "text").source.preview).toBe(A_ZH);
  await page.screenshot({ path: `${out}/S5-zh-thread.png` });
});

test("the panel closes without losing the draft, and its width persists across reload", async ({ page }) => {
  // #61: the old collapse-to-a-rail became close-and-reopen; the composer stays mounted, so the draft survives.
  await openMap(page);
  await textbox(page).fill("Question: kept while the panel is closed");
  await page.getByTestId("panel-close").click();
  await expect(page.getByTestId("conversation-panel")).toBeHidden();
  await expect(page).not.toHaveURL(/intent=/);
  await page.getByTestId("intent-capture").click();
  await expect(page.getByTestId("composer")).toBeVisible();
  await expect(textbox(page)).toHaveValue("Question: kept while the panel is closed");
  const handle = page.getByRole("separator", { name: "Resize panel" });
  const before = Number(await handle.getAttribute("aria-valuenow"));
  await handle.focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(handle).toHaveAttribute("aria-valuenow", String(before + 40));
  await page.reload();
  await page.getByTestId("conversation-panel").waitFor();
  await expect(page.getByRole("separator", { name: "Resize panel" })).toHaveAttribute("aria-valuenow", String(before + 40));
});

test("#61: switching Explore, Capture, List, Map and Review while a send is in flight neither drops nor repeats it (one POST per Send)", async ({ page, request }) => {
  const before = (await get(request, "/conversation")).turns.length;
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/conversation/turns") posts.push(r.url());
  });
  await openMap(page);
  let hold = true;
  let notifyAdmitted!: () => void;
  let release!: () => void;
  const admitted = new Promise<void>((resolve) => { notifyAdmitted = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/conversation/turns", async (route) => {
    if (route.request().method() !== "POST" || !hold) return route.continue();
    hold = false;
    const response = await route.fetch();
    notifyAdmitted();
    await released;
    await route.fulfill({ response });
  });
  await textbox(page).fill("Question: Does a send in flight survive intent switches?");
  await send(page).click();
  try {
    await admitted;
    await page.getByTestId("intent-explore").click();
    await page.getByTestId("intent-capture").click();
    await page.getByRole("link", { name: "List", exact: true }).click();
    await expect(page).toHaveURL(/\/list/);
    await page.getByRole("link", { name: "Map", exact: true }).click();
    await page.getByTestId("intent-review").click();
    await page.getByRole("menuitem", { name: "Since last visit" }).click();
    await expect(page).toHaveURL(/view=diff/);
    await page.getByTestId("intent-explore").click();
    await page.getByTestId("intent-capture").click();
  } finally {
    release();
  }
  await expect(cards(page)).toHaveCount(before + 1);
  expect(posts, "exactly one request for the one Send").toHaveLength(1);
  expect((await get(request, "/conversation")).turns).toHaveLength(before + 1);
});
