import { base64url } from "../../agentTools/canonical";
import { printable } from "../deviceFlow";
import { CONNECT } from "./types";

/**
 * Stateless public clients (#110 slice C, spec §5.2). Nothing is stored at registration: the `client_id` carries the name
 * and redirect URIs, and every use decodes it and applies the registration rules again, so a hand-made id gains nothing.
 */
export interface ConnectClient {
  clientId: string;
  name: string;
  redirectUris: string[];
}

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 413 = 400,
  ) {
    super(message);
  }
}

/** Loopback `http` only, parsed from the raw text: no user info, fragment, or anything a URL parser would normalize away. */
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?((?:[/?][\x21-\x22\x24-\x5B\x5D-\x7E]*)?)$/;

export function parseLoopback(uri: unknown): { host: string; rest: string } | null {
  if (typeof uri !== "string" || uri.length > CONNECT.redirectUriMax) return null;
  const m = LOOPBACK.exec(uri);
  if (!m || (m[2] !== undefined && Number(m[2]) > 65535)) return null;
  return { host: m[1]!, rest: m[3]! };
}

/** Scheme, host, path and query must equal a registered value; only the port may differ (RFC 8252 §7.3). */
export function redirectMatches(registered: readonly string[], requested: unknown): requested is string {
  const want = parseLoopback(requested);
  if (!want) return false;
  return registered.some((uri) => {
    const have = parseLoopback(uri);
    return have !== null && have.host === want.host && have.rest === want.rest;
  });
}

export const validName = (name: unknown, max: number = CONNECT.labelMax): name is string => typeof name === "string" && name.length > 0 && name.length <= max && name === name.trim() && printable.test(name);

function checkMetadata(name: unknown, redirectUris: unknown): { name: string; redirectUris: string[] } {
  if (!validName(name)) throw new OAuthError("invalid_client_metadata", "client_name must be 1-60 printable characters");
  if (!Array.isArray(redirectUris) || redirectUris.length < 1 || redirectUris.length > CONNECT.redirectUrisMax || !redirectUris.every((u) => parseLoopback(u) !== null)) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be 1-5 http loopback URIs without user info or fragment");
  }
  return { name, redirectUris: redirectUris as string[] };
}

/** Dynamic client registration: validates and encodes. Stores nothing. */
export function registerClient(body: { client_name?: unknown; redirect_uris?: unknown }): ConnectClient {
  const meta = checkMetadata(typeof body.client_name === "string" ? body.client_name.trim() : body.client_name, body.redirect_uris);
  const clientId = "ecl_" + base64url(new TextEncoder().encode(JSON.stringify(meta)));
  if (clientId.length > CONNECT.clientIdMax) throw new OAuthError("invalid_client_metadata", "the client metadata is too large");
  return { clientId, ...meta };
}

/** `null` for anything that is not an id this server would have issued. */
export function decodeClientId(clientId: unknown): ConnectClient | null {
  if (typeof clientId !== "string" || clientId.length > CONNECT.clientIdMax || !/^ecl_[A-Za-z0-9_-]+$/.test(clientId)) return null;
  try {
    const bin = atob(clientId.slice(4).replace(/-/g, "+").replace(/_/g, "/"));
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    const v = JSON.parse(text) as { name?: unknown; redirectUris?: unknown };
    return { clientId, ...checkMetadata(v?.name, v?.redirectUris) };
  } catch {
    return null;
  }
}
