import { expect, test, type Page, type Request } from "@playwright/test";
import { httpApi, type FixtureApi } from "../scripts/seed-diff-fixture.mjs";
import { isKnowledgeWrite } from "./knowledgeWrites";
import { startApp, type App } from "./server";

export interface Context<T> {
  url: string;
  api: FixtureApi;
  seed: T;
  /** GET that must succeed. */
  get: <R = any>(path: string) => Promise<R>;
}

/** One dev server and database per spec file, seeded through the public API. */
export function useApp<T>(seed: (api: FixtureApi) => Promise<T>): Context<T> {
  let app: App | undefined;
  const context = {} as Context<T>;
  test.beforeAll(async () => {
    app = await startApp();
    context.url = app.url;
    context.api = httpApi(app.url);
    context.get = async (path) => {
      const res = await context.api("GET", path);
      expect(res.status, `GET ${path}`).toBe(200);
      return res.body;
    };
    context.seed = await seed(context.api);
  });
  test.afterAll(async () => {
    await app?.stop();
  });
  return context;
}

/** Waits until the camera and the visible-change totals stop moving. */
export async function settle(page: Page): Promise<void> {
  await expect(page.locator(".react-flow__viewport")).toBeVisible();
  let last = "";
  await expect
    .poll(
      async () => {
        const now = `${await transform(page)}|${await page.locator(".react-flow__node").count()}`;
        const same = now === last;
        last = now;
        return same;
      },
      { intervals: [200, 200, 200, 300] },
    )
    .toBe(true);
}

export async function openInput(page: Page, url: string, proposalId: string, query = ""): Promise<void> {
  await page.goto(`${url}/map?view=diff&compare=input:${proposalId}${query}`);
  await expect(page.getByTestId("comparison-label")).toBeVisible();
  await settle(page);
}

export const transform = (page: Page) => page.locator(".react-flow__viewport").evaluate((el) => (el as HTMLElement).style.transform);

export const nodeIds = (page: Page) =>
  page.locator(".react-flow__node").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-id")!).sort());

/** Screen rectangles of every drawn node. */
export const nodeBoxes = (page: Page) =>
  page.locator(".react-flow__node").evaluateAll((nodes) =>
    Object.fromEntries(
      nodes.map((n) => {
        const r = n.getBoundingClientRect();
        return [n.getAttribute("data-id")!, { x: r.x, y: r.y }];
      }),
    ),
  );

export function expectSamePlaces(before: Record<string, { x: number; y: number }>, after: Record<string, { x: number; y: number }>) {
  for (const [id, box] of Object.entries(after)) {
    const was = before[id];
    if (!was) continue;
    expect(Math.abs(box.x - was.x), `x of ${id}`).toBeLessThanOrEqual(1);
    expect(Math.abs(box.y - was.y), `y of ${id}`).toBeLessThanOrEqual(1);
  }
}

export const node = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);

export const mode = (page: Page, name: "Before" | "Diff" | "After") =>
  page.getByRole("group", { name: "Mode" }).getByRole("button", { name, exact: true }).click();
export const lens = (page: Page, name: "Full Map" | "Changes + Context" | "Changes Only") =>
  page.getByRole("group", { name: "Lens" }).getByRole("button", { name, exact: true }).click();
export const layer = (page: Page, name: "All" | "Accepted" | "Pending") =>
  page.getByRole("group", { name: "Layer" }).getByRole("button", { name, exact: true }).click();

export const rows = (page: Page) => page.getByRole("listbox", { name: "Changes" }).getByRole("option");
export const rowIds = (page: Page) => rows(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-change-id")!).sort());
export const currentChange = (page: Page) => new URL(page.url()).searchParams.get("change");

/**
 * #61: records every knowledge write (any non-GET `/api/` request that is not on the explicit presentation allowlist in
 * `knowledgeWrites.ts`). Fail-closed: a new route counts until it is allowlisted by exact route.
 */
export function watchKnowledgeWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on("request", (request: Request) => {
    const { pathname } = new URL(request.url());
    if (isKnowledgeWrite(request.method(), pathname)) writes.push(`${request.method()} ${pathname}`);
  });
  return writes;
}

/** Records every request that would decide on a proposal or acknowledge the cursor. */
export function watchWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on("request", (request: Request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/") && request.method() !== "GET") writes.push(`${request.method()} ${pathname}`);
  });
  return writes;
}
