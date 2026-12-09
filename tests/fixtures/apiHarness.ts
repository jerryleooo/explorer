import { createApp } from "../../worker/app";
import type { FixtureApi } from "../../scripts/seed-diff-fixture.mjs";
import { D1Shim } from "../d1Shim";
import type { ComparisonView } from "../../src/domain/comparisonView";

// Auth is exercised in access.test.ts; these harnesses test the API behind it.
const app = createApp(async (_c, next) => next());

/** Draft previews mint fresh change-row ids per request; only changeIds are stable. */
export const stable = (entries: unknown): unknown =>
  JSON.parse(JSON.stringify(entries, (key, value) => (key === "revisionChangeIds" || key === "revisionChangeId" ? undefined : value)));

/** The real worker app over an in-memory D1 shim. */
export function apiHarness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const api: FixtureApi = async (method, path, body) => {
    const res = await app.request(
      `http://localhost/api${path}`,
      {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const get = async <T = any>(path: string): Promise<T> => {
    const res = await api("GET", path);
    if (res.status !== 200) throw new Error(`GET ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  const view = (compare: string, extra = "") => get<ComparisonView>(`/comparisons/view?compare=${encodeURIComponent(compare)}${extra}`);
  const rowCounts = () =>
    Object.fromEntries(
      (shim.sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map(({ name }) => [
        name,
        (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n,
      ]),
    );
  return { api, get, view, shim, rowCounts };
}
