/**
 * #110 slice C3, AC-C10: the approval page and Connected tools, at 1440 and 390 px, in English and Chinese. The test is the
 * public client: it registers, listens on a loopback port and exchanges the code. Local dev entry, fresh D1, synthetic data.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { captureInstruction } from "../../src/capture/prompt";
import { envelope } from "./onboardingClient";

const run = Date.now();
const SIZES = [
  { name: "1440", width: 1440, height: 900 },
  { name: "390", width: 390, height: 844 },
];
const TEXT = {
  en: {
    title: "Connect a tool",
    scope: "Upload memories for your review. It cannot read your map or accept anything. It ends after 30 days without use.",
    warning: "Only continue if you just started this from your own tool.",
    unverified: "unverified",
    label: "Label",
    connect: "Connect",
    cancel: "Cancel",
    connected: "Connected",
    cancelled: "Cancelled",
    closeTab: "You can close this tab.",
    invalid: "This request is not valid",
    tools: "Connected tools",
    revoke: (label: string) => `Revoke ${label}`,
    confirm: "This tool can no longer upload. Memories already received stay in your review list.",
    revoked: (label: string) => `Revoked ${label}.`,
    ended: "Ended: you revoked it.",
  },
  zh: {
    title: "连接工具",
    scope: "上传记忆供你审阅。它不能读取你的地图，也不能接受任何内容。30 天未使用后自动失效。",
    warning: "仅当这是你刚刚在自己的工具里发起的请求时才继续。",
    unverified: "未经验证",
    label: "标签",
    connect: "连接",
    cancel: "取消",
    connected: "已连接",
    cancelled: "已取消",
    closeTab: "你可以关闭这个标签页。",
    invalid: "这个请求无效",
    tools: "已连接的工具",
    revoke: (label: string) => `撤销 ${label}`,
    confirm: "这个工具将无法再上传。已经收到的记忆仍保留在你的审阅列表里。",
    revoked: (label: string) => `已撤销 ${label}。`,
    ended: "已结束：你撤销了它。",
  },
} as const;

/** The tool's side: a real loopback listener that records what the browser brought back. */
async function loopback(): Promise<{ redirectUri: string; origin: string; received: URL[]; html: { body: string }; close: () => Promise<void> }> {
  const received: URL[] = [];
  const html = { body: "<!doctype html><title>tool</title><p>The tool received the answer.</p>" };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/callback") received.push(url);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(html.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { redirectUri: `${origin}/callback`, origin, received, html, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function toolRequest(request: APIRequestContext, baseURL: string, redirectUri: string, name: string, overrides: Record<string, string> = {}) {
  const registered = await request.post("/capture-api/v1/oauth/register", { data: { client_name: name, redirect_uris: [redirectUri] } });
  expect(registered.status()).toBe(201);
  const clientId = (await registered.json()).client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const resource = `${baseURL}/capture-api/v1/mcp`;
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    state: `state-${run}`,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
    scope: "capture:upload",
    ...overrides,
  });
  return { clientId, verifier, resource, path: `/connect/authorize?${query}` };
}

type ToolRequest = Awaited<ReturnType<typeof toolRequest>>;

const exchange = (request: APIRequestContext, tool: ToolRequest, redirectUri: string, code: string) =>
  request.post("/capture-api/v1/oauth/token", { form: { grant_type: "authorization_code", code, client_id: tool.clientId, redirect_uri: redirectUri, code_verifier: tool.verifier, resource: tool.resource } });

const listed = async (request: APIRequestContext) => (await (await request.get("/api/capture/connections")).json()).connections as Array<{ id: string; label: string; state: string }>;

const useLanguage = (page: Page, lang: "en" | "zh") => page.addInitScript((l) => localStorage.setItem("explorer.lang", l), lang);

/** Every call the page makes to decide something; it must only ever follow a click. */
function decisions(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (/\/api\/capture\/connect\/(approve|cancel)$/.test(path)) seen.push(path);
  });
  return seen;
}

const noSidewaysScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

test.afterAll(async ({ playwright }, info) => {
  // The app specs share one database: leave no live connection behind.
  const api = await playwright.request.newContext({ baseURL: info.project.use.baseURL });
  for (const c of await listed(api)) {
    if (c.state === "active") await api.post(`/api/capture/connections/${c.id}/revoke`, { headers: { "x-explorer-intent": "capture-connect", origin: info.project.use.baseURL!, "sec-fetch-site": "same-origin" }, data: {} });
  }
  await api.dispose();
});

for (const size of SIZES) {
  for (const lang of ["en", "zh"] as const) {
    const t = TEXT[lang];
    test.describe(`${size.name}px ${lang}`, () => {
      test.use({ viewport: { width: size.width, height: size.height } });

      test("approve, then list and revoke", async ({ page, request, baseURL }) => {
        const listener = await loopback();
        try {
          const name = `Synthetic tool ${size.name} ${lang} ${run}`;
          const label = `Laptop ${size.name} ${lang} ${run}`;
          const tool = await toolRequest(request, baseURL!, listener.redirectUri, name);
          await useLanguage(page, lang);
          const sent = decisions(page);
          await page.goto(tool.path);

          await expect(page.getByRole("heading", { level: 1, name: t.title })).toBeFocused();
          const card = page.getByTestId("authorize");
          await expect(card).toContainText(name);
          await expect(card).toContainText(t.unverified);
          await expect(card).toContainText(listener.redirectUri);
          await expect(card).toContainText("default");
          await expect(card).toContainText(t.scope);
          await expect(card).toContainText(t.warning);
          await expect(page.getByRole("textbox", { name: t.label })).toHaveValue(name);
          // Without the map shell, and nothing decided by itself.
          await expect(page.locator(".topbar, .shell")).toHaveCount(0);
          expect(sent).toEqual([]);
          await noSidewaysScroll(page);
          expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

          await page.getByRole("textbox", { name: t.label }).fill(label);
          await page.keyboard.press("Enter");
          expect(sent).toEqual([]);
          await page.getByRole("button", { name: t.connect, exact: true }).dblclick();
          await expect.poll(() => listener.received.length).toBe(1);
          await expect(page).toHaveURL(new RegExp(`^${listener.redirectUri}\\?`));
          expect(sent).toEqual(["/api/capture/connect/approve"]);
          const answer = listener.received[0]!.searchParams;
          expect(answer.get("state")).toBe(`state-${run}`);
          expect(answer.get("iss")).toBe(`${baseURL}/capture-api/v1/oauth`);
          const token = await exchange(request, tool, listener.redirectUri, answer.get("code")!);
          expect(token.status()).toBe(200);
          const { access_token: accessToken, refresh_token: refreshToken } = (await token.json()) as { access_token: string; refresh_token: string };
          // One synthetic upload through the MCP endpoint, so there is a capture to name by its connection.
          const uploaded = await request.post("/capture-api/v1/mcp", {
            headers: { authorization: `Bearer ${accessToken}`, accept: "application/json, text/event-stream" },
            data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "capture_upload", arguments: { memory: envelope() } } },
          });
          expect(uploaded.status()).toBe(200);
          const { captureId } = (await uploaded.json()).result.structuredContent as { captureId: string };
          const capture = async () => (await (await request.get(`/api/capture/captures/${captureId}`)).json()).capture;
          await expect.poll(async () => (await capture()).status, { timeout: 30_000 }).toBe("ready");

          // Capture, From an agent.
          await page.goto("/map?intent=capture");
          await page.locator("#capture-tab-agent").click();
          const list = page.getByRole("list", { name: t.tools });
          const row = list.getByRole("listitem").filter({ hasText: label });
          await expect(row).toContainText(name);
          await expect(row).not.toContainText(lang === "zh" ? "从未" : "never");
          // The recent capture names the connection's label as its source.
          await expect(page.locator(".capture-panel ul.cards li").filter({ hasText: label }).first()).toBeVisible();
          expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain("ecd_");
          await row.scrollIntoViewIfNeeded();
          await noSidewaysScroll(page);
          expect((await new AxeBuilder({ page }).include(".connected-tools").analyze()).violations).toEqual([]);

          // Dismissing the one confirmation changes nothing.
          page.once("dialog", (d) => void d.dismiss());
          await row.getByRole("button", { name: t.revoke(label) }).click();
          await expect(row).toHaveAttribute("data-connection-state", "active");
          let asked = "";
          page.once("dialog", (d) => {
            asked = d.message();
            void d.accept();
          });
          await row.getByRole("button", { name: t.revoke(label) }).press("Enter");
          await expect(row).toHaveAttribute("data-connection-state", "revoked");
          expect(asked).toContain(t.confirm);
          await expect(row).toContainText(t.ended);
          await expect(row.getByRole("button")).toHaveCount(0);
          await expect(page.getByRole("status").filter({ hasText: t.revoked(label) })).toBeVisible();
          await expect(page.getByRole("heading", { name: t.tools })).toBeFocused();
          const refreshed = await request.post("/capture-api/v1/oauth/token", { form: { grant_type: "refresh_token", refresh_token: refreshToken, client_id: tool.clientId, resource: tool.resource } });
          expect((await refreshed.json()).error).toBe("invalid_grant");
          // Leave no pending draft behind in the database the app specs share.
          expect((await request.post(`/api/capture/captures/${captureId}/discard`)).status()).toBe(200);
          // Connection grants never show up as one-shot connections.
          expect((await (await request.get("/api/capture/grants")).json()).grants.filter((g: { state: string }) => g.state === "active")).toEqual([]);
        } finally {
          await listener.close();
        }
      });

      test("cancel", async ({ page, request, baseURL }) => {
        const listener = await loopback();
        try {
          const tool = await toolRequest(request, baseURL!, listener.redirectUri, `Cancelled tool ${run}`);
          const before = (await listed(request)).length;
          await useLanguage(page, lang);
          await page.goto(tool.path);
          await page.getByRole("button", { name: t.cancel, exact: true }).click();
          await expect.poll(() => listener.received.length).toBe(1);
          expect(listener.received[0]!.searchParams.get("error")).toBe("access_denied");
          expect(listener.received[0]!.searchParams.has("code")).toBe(false);
          expect((await listed(request)).length).toBe(before);
        } finally {
          await listener.close();
        }
      });

      test("invalid request", async ({ page, request, baseURL }) => {
        const listener = await loopback();
        try {
          const tool = await toolRequest(request, baseURL!, listener.redirectUri, `Broken tool ${run}`);
          await useLanguage(page, lang);
          const sent = decisions(page);
          const wrongClient = tool.path.replace(tool.clientId, "ecl_not-a-client");
          const wrongReturn = tool.path.replace(encodeURIComponent(listener.redirectUri), encodeURIComponent("https://attacker.example/callback"));
          for (const path of [wrongClient, wrongReturn, "/connect/authorize", `${tool.path}&state=again`]) {
            await page.goto(path);
            await expect(page.getByRole("heading", { level: 1, name: t.invalid })).toBeFocused();
            await expect(page.getByRole("button")).toHaveCount(0);
            expect(new URL(page.url()).pathname).toBe("/connect/authorize");
          }
          expect(listener.received).toEqual([]);
          expect(sent).toEqual([]);
          await noSidewaysScroll(page);
          expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

          // A later error is reported to the tool, as OAuth requires.
          const plain = await toolRequest(request, baseURL!, listener.redirectUri, `Plain tool ${run}`, { code_challenge_method: "plain" });
          await page.goto(plain.path);
          await expect.poll(() => listener.received.length).toBeGreaterThan(0);
          expect(listener.received[0]!.searchParams.get("error")).toBe("invalid_request");
        } finally {
          await listener.close();
        }
      });

      test("framed page", async ({ page, request, baseURL }) => {
        const listener = await loopback();
        try {
          const tool = await toolRequest(request, baseURL!, listener.redirectUri, `Framed tool ${run}`);
          await useLanguage(page, lang);
          const document = await request.get(tool.path, { headers: { accept: "text/html", "sec-fetch-mode": "navigate" } });
          expect(document.headers()["content-security-policy"]).toBe("frame-ancestors 'none'");
          expect(document.headers()["x-frame-options"]).toBe("DENY");

          const api: string[] = [];
          page.on("request", (r) => {
            if (new URL(r.url()).pathname.startsWith("/api/")) api.push(r.url());
          });
          listener.html.body = `<!doctype html><title>host</title><iframe src="${baseURL}${tool.path}" style="width:100%;height:600px"></iframe>`;
          // The browser refuses the framed document because of the headers…
          const blocked = page.waitForEvent("requestfailed", (r) => r.url().includes("/connect/authorize"));
          await page.goto(`${listener.origin}/host`);
          await blocked;
          await expect(page.frameLocator("iframe").getByTestId("authorize")).toHaveCount(0);

          // …and if something on the way stripped them, the page itself still refuses.
          await page.route("**/connect/authorize**", async (route) => {
            const response = await route.fetch();
            const headers = { ...response.headers() };
            delete headers["content-security-policy"];
            delete headers["x-frame-options"];
            await route.fulfill({ response, headers });
          });
          await page.goto(`${listener.origin}/host-again`);
          const frame = page.frameLocator("iframe");
          await expect(frame.getByTestId("authorize")).toHaveAttribute("data-state", "framed");
          await expect(frame.getByRole("button")).toHaveCount(0);
          expect(api).toEqual([]);
        } finally {
          await listener.close();
        }
      });

      test("server refusals are explained and nothing is followed off this machine", async ({ page, request, baseURL }) => {
        const tool = await toolRequest(request, baseURL!, "http://127.0.0.1:1/callback", `Refused tool ${run}`);
        await useLanguage(page, lang);
        const preview = "**/api/capture/connect/preview";
        const state = page.getByTestId("authorize");
        const answerWith = async (status: number, body: object, expected: string) => {
          await page.unroute(preview);
          await page.route(preview, (route) => route.fulfill({ status, json: body }));
          await page.goto(tool.path);
          await expect(state).toHaveAttribute("data-state", expected);
          await noSidewaysScroll(page);
          expect(new URL(page.url()).pathname).toBe("/connect/authorize");
        };
        await answerWith(503, { error: "off", code: "CAPTURE_DISABLED" }, "off");
        await answerWith(403, { error: "no", code: "WORKSPACE_FORBIDDEN" }, "forbidden");
        await answerWith(500, { error: "boom" }, "network");
        const ready = { status: "ready", client: { name: "T", verified: false }, redirectUri: "http://127.0.0.1:1/callback", workspaceId: "default", scope: "capture:upload", defaultLabel: "T", liveConnections: 10, maxConnections: 10 };
        await answerWith(200, ready, "tooMany");
        await expect(page.getByRole("link")).toHaveAttribute("href", "/?intent=capture");
        await expect(page.getByRole("button", { name: t.connect, exact: true })).toHaveCount(0);
        await answerWith(200, { status: "error", error: "invalid_request", redirectTo: "https://attacker.example/?error=x" }, "invalid");

        await page.route("**/api/capture/connect/approve", (route) => route.fulfill({ status: 409, json: { error: "full", code: "TOO_MANY_CONNECTIONS" } }));
        await answerWith(200, { ...ready, liveConnections: 0 }, "ready");
        await page.getByRole("button", { name: t.connect, exact: true }).click();
        await expect(state).toHaveAttribute("data-state", "tooMany");

        await page.unroute("**/api/capture/connect/approve");
        await page.route("**/api/capture/connect/approve", (route) => route.fulfill({ json: { status: "approved", redirectTo: "http://attacker.example/?code=x" } }));
        await answerWith(200, { ...ready, liveConnections: 0 }, "ready");
        await page.getByRole("button", { name: t.connect, exact: true }).click();
        await expect(state).toHaveAttribute("data-state", "invalid");
        expect(new URL(page.url()).pathname).toBe("/connect/authorize");
      });

      test("says it is done when the browser stays on the page", async ({ page, request, baseURL }) => {
        // A loopback answer of 204 leaves the page where it is, which is what "You can close this tab" is for.
        const redirectUri = "http://127.0.0.1:1/callback";
        const tool = await toolRequest(request, baseURL!, redirectUri, `Quiet tool ${run}`);
        await useLanguage(page, lang);
        await page.route("http://127.0.0.1:1/**", (route) => route.fulfill({ status: 204 }));
        for (const [button, title] of [
          [t.connect, t.connected],
          [t.cancel, t.cancelled],
        ]) {
          await page.goto(tool.path);
          await page.getByRole("button", { name: button, exact: true }).click();
          await expect(page.getByRole("heading", { level: 1, name: title })).toBeFocused();
          await expect(page.getByTestId("authorize")).toContainText(t.closeTab);
          await expect(page.getByTestId("authorize")).not.toContainText("ecd_");
        }
      });
    });
  }
}

/** #110 §8.3: the instruction that keeps a tool connected, next to the one-shot instruction. */
const KEEP = {
  en: { button: "Copy: keep Claude Code connected", hint: "Approve once, and later sessions can send memories for review. Each upload still asks you.", copied: "Instruction copied. Paste it into your agent." },
  zh: { button: "复制“保持 Claude Code 连接”指令", hint: "批准一次，之后的会话即可发送记忆供你审阅。每次上传仍会先征得你的同意。", copied: "指令已复制，请粘贴到你的智能体里。" },
} as const;

for (const size of SIZES) {
  for (const lang of ["en", "zh"] as const) {
    const t = KEEP[lang];
    test.describe(`keep connected ${size.name}px ${lang}`, () => {
      test.use({ viewport: { width: size.width, height: size.height }, permissions: ["clipboard-read", "clipboard-write"] });
      const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

      test("Capture → From an agent copies the exact Claude Code instruction", async ({ page, baseURL }) => {
        await useLanguage(page, lang);
        await page.goto("/map?intent=capture");
        await page.locator("#capture-tab-agent").click();
        const button = page.getByRole("button", { name: t.button });
        await expect(button).toHaveAccessibleDescription(t.hint);
        await button.press("Enter");
        await expect(page.getByRole("status").filter({ hasText: t.copied })).toBeVisible();
        expect(await clipboard(page)).toBe(captureInstruction({ origin: baseURL!, variant: "connect", harness: "claude-code" }));
        await button.scrollIntoViewIfNeeded();
        await noSidewaysScroll(page);
        expect((await new AxeBuilder({ page }).include(".keep-connected").analyze()).violations).toEqual([]);
      });

      test("the first-memory card offers it for Claude Code only", async ({ page, baseURL }) => {
        await useLanguage(page, lang);
        // The app specs share a database, so show this page an empty map to get the card.
        await page.route("**/api/graph", async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, json: { ...(await response.json()), nodes: [], edges: [] } });
        });
        await page.goto("/");
        const card = page.getByTestId("first-memory-card");
        const button = card.getByRole("button", { name: t.button });
        const tool = (name: RegExp) => card.locator(".first-memory-tools").getByRole("button", { name });
        await tool(/^Claude Code$/).click();
        await button.click();
        expect(await clipboard(page)).toBe(captureInstruction({ origin: baseURL!, variant: "connect", harness: "claude-code" }));
        await tool(/^Codex$/).click();
        await expect(button).toHaveCount(0);
        await tool(/Another agent|其他/).click();
        await expect(button).toHaveCount(0);
      });

      test("absent when the server offers no connections", async ({ page }) => {
        await useLanguage(page, lang);
        await page.route("**/api/capabilities", async (route) => {
          const response = await route.fetch();
          const { captureConnect, ...rest } = await response.json();
          expect(captureConnect).toBe(true);
          await route.fulfill({ response, json: rest });
        });
        await page.goto("/map?intent=capture");
        await page.locator("#capture-tab-agent").click();
        await expect(page.getByTestId("agent-connect").getByRole("textbox").first()).toBeVisible();
        await expect(page.getByRole("button", { name: t.button })).toHaveCount(0);
      });
    });
  }
}
