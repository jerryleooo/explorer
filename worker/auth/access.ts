import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { MiddlewareHandler } from "hono";

/** Access settings are Worker configuration, never taken from the token itself (§13.4). */
export interface AccessBindings {
  /** `<team>.cloudflareaccess.com` or the full `https://` issuer. */
  ACCESS_TEAM_DOMAIN?: string;
  /** The application audience tag. */
  ACCESS_AUD?: string;
  /** The single identity that may use this Worker. */
  ACCESS_ALLOWED_EMAIL?: string;
  /** Optional pin on the Access `sub` once known. */
  ACCESS_ALLOWED_SUB?: string;
}

export interface Identity {
  email: string;
  sub: string | null;
}

export interface AccessOptions {
  /** Test seam: where the team's signing keys come from. Defaults to the issuer's `/cdn-cgi/access/certs`. */
  keys?: (certsUrl: URL) => JWTVerifyGetKey;
  clockToleranceSeconds?: number;
}

const HEADER = "Cf-Access-Jwt-Assertion";
const remoteKeys = new Map<string, JWTVerifyGetKey>();

function issuerOf(teamDomain: string): string {
  const host = teamDomain.trim().replace(/\/+$/, "");
  return /^https:\/\//i.test(host) ? host : `https://${host.replace(/^http:\/\//i, "")}`;
}

/**
 * Verifies the Access assertion on every request, as defence in depth behind the Access-protected hostname.
 * - missing configuration fails closed with `503 AUTH_NOT_CONFIGURED` (no bypass, no dev flag);
 * - a missing or invalid assertion is `401`; a valid assertion for a different identity is `403`.
 */
export function accessAuth(options: AccessOptions = {}): MiddlewareHandler<{ Bindings: AccessBindings; Variables: { identity: Identity } }> {
  return async (c, next) => {
    const { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience, ACCESS_ALLOWED_EMAIL: allowedEmail, ACCESS_ALLOWED_SUB: allowedSub } = c.env ?? {};
    if (!team?.trim() || !audience?.trim() || !allowedEmail?.trim()) {
      return c.json({ error: "Access verification is not configured for this Worker.", code: "AUTH_NOT_CONFIGURED" }, 503);
    }
    const token = c.req.header(HEADER);
    if (!token) return c.json({ error: "Missing Access assertion.", code: "UNAUTHENTICATED" }, 401);

    const issuer = issuerOf(team);
    const certsUrl = new URL("/cdn-cgi/access/certs", issuer);
    let keys = options.keys?.(certsUrl) ?? remoteKeys.get(issuer);
    if (!keys) {
      keys = createRemoteJWKSet(certsUrl, { cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
      if (!options.keys) remoteKeys.set(issuer, keys);
    }
    let payload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer,
        audience,
        algorithms: ["RS256"],
        clockTolerance: options.clockToleranceSeconds ?? 30,
        requiredClaims: ["exp"],
      }));
    } catch {
      return c.json({ error: "Invalid Access assertion.", code: "UNAUTHENTICATED" }, 401);
    }
    const email = typeof payload.email === "string" ? payload.email : "";
    const sub = typeof payload.sub === "string" ? payload.sub : null;
    const emailOk = email.toLowerCase() === allowedEmail.trim().toLowerCase();
    const subOk = !allowedSub?.trim() || sub === allowedSub.trim();
    if (!emailOk || !subOk) return c.json({ error: "This identity is not allowed.", code: "FORBIDDEN" }, 403);
    c.set("identity", { email, sub });
    await next();
  };
}
