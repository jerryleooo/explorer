/** Pure helpers of the approval page (#110 §8.1): no React and no DOM, so tests can import them. */
import { AUTHORIZE_PATH, type AuthorizeParams } from "../../src/capture/connect/types";

const KEYS = ["client_id", "redirect_uri", "response_type", "state", "code_challenge", "code_challenge_method", "resource", "scope"] as const;

export const isAuthorizePath = (pathname: string): boolean => pathname.replace(/\/+$/, "") === AUTHORIZE_PATH;

/** The authorize request as it arrived, or null when a parameter is repeated (RFC 6749 §3.1). Unknown parameters are dropped. */
export function authorizeParams(search: string): AuthorizeParams | null {
  const query = new URLSearchParams(search);
  const params: Record<string, string> = {};
  for (const key of KEYS) {
    const values = query.getAll(key);
    if (values.length > 1) return null;
    if (values.length === 1) params[key] = values[0]!;
  }
  return params;
}

/** The only places this page ever sends the browser: `http` on the person's own machine. */
export function isLoopbackRedirect(target: unknown): target is string {
  if (typeof target !== "string") return false;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !url.username && !url.password;
}
