export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

export interface HttpResult {
  status: number;
  /** Parsed JSON body, or null when the answer was not JSON. */
  json: Record<string, unknown> | null;
  /** The server's `error.code`, when there is one. Dispatch is on this, never on the HTTP status. */
  code: string | null;
  retryAfterSeconds: number | null;
  details: Array<{ path?: string; kind?: string }>;
  /** Set when no answer arrived at all. */
  networkError: string | null;
}

const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]+$/;
const MAX_ERROR_CODE_LEN = 64;

/** Bound length and characters of an untrusted server `error.code` before dispatching or echoing it in a receipt. */
export function sanitizeErrorCode(code: unknown): string | null {
  if (typeof code !== "string" || !SAFE_ERROR_CODE.test(code)) return null;
  return code.slice(0, MAX_ERROR_CODE_LEN);
}

/** One request. Never throws and never puts a header or token into an error message. */
export async function call(fetchFn: FetchLike, url: string, method: string, opts: { bearer?: string; body?: string; contentType?: string } = {}): Promise<HttpResult> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (opts.contentType) headers["content-type"] = opts.contentType;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  try {
    const res = await fetchFn(url, { method, headers, ...(opts.body !== undefined ? { body: opts.body } : {}), signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      json = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    const error = (json?.error ?? null) as { code?: unknown; retryAfterSeconds?: unknown; details?: unknown } | null;
    const retry = typeof error?.retryAfterSeconds === "number" ? error.retryAfterSeconds : Number(res.headers.get("retry-after")) || null;
    return {
      status: res.status,
      json,
      code: sanitizeErrorCode(error?.code),
      retryAfterSeconds: retry,
      details: Array.isArray(error?.details) ? (error.details as Array<{ path?: string; kind?: string }>) : [],
      networkError: null,
    };
  } catch (e) {
    return { status: 0, json: null, code: null, retryAfterSeconds: null, details: [], networkError: e instanceof Error ? e.name : "error" };
  }
}
