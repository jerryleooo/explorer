import type { Context } from "hono";
import type { VerifiedCaller } from "../../src/agentTools/types";
import { ACCESS_HEADER, isServiceAssertion, verifyAssertion, type AccessBindings, type AccessOptions } from "./access";

/** `principalId` of a user caller is the verified Access identity, lowercased. Grants record the same string. */
export const userPrincipalId = (email: string): string => email.trim().toLowerCase();

export const parseClientIds = (raw: string | undefined): ReadonlySet<string> => new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean));

/**
 * Tool-route caller resolution for the deployed entry (§3.2, §3.3). Verified exactly like `accessAuth` (team issuer,
 * team keys, RS256, `aud`, `exp`/`nbf`), plus the service case, which exists only when BOTH `ACCESS_TOOLS_AUD` and
 * `ACCESS_SERVICE_CLIENT_IDS` are set. Production leaves them unset, so every service assertion there is `403`.
 * Headers named `CF-Access-Client-*` are never read: only the signed assertion counts.
 */
export function accessToolCaller(options: AccessOptions = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the app brings its own env type
  return async (c: Context<any>): Promise<VerifiedCaller | Response> => {
    const env = (c.env ?? {}) as AccessBindings;
    const { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud, ACCESS_ALLOWED_EMAIL: allowedEmail, ACCESS_ALLOWED_SUB: allowedSub, ACCESS_TOOLS_AUD: toolsAud } = env;
    if (!team?.trim() || !aud?.trim() || !allowedEmail?.trim()) return c.json({ error: "Access verification is not configured for this Worker.", code: "AUTH_NOT_CONFIGURED" }, 503);
    const token = c.req.header(ACCESS_HEADER);
    if (!token) return c.json({ error: "Missing Access assertion.", code: "UNAUTHENTICATED" }, 401);

    const user = await verifyAssertion(token, team, aud, options);
    if (user) {
      const email = typeof user.email === "string" ? user.email : "";
      const sub = typeof user.sub === "string" ? user.sub : null;
      const ok = email.toLowerCase() === allowedEmail.trim().toLowerCase() && (!allowedSub?.trim() || sub === allowedSub.trim());
      if (!ok) return c.json({ error: "This identity is not allowed.", code: "FORBIDDEN" }, 403);
      return { kind: "user", principalId: userPrincipalId(email) };
    }

    const clients = parseClientIds(env.ACCESS_SERVICE_CLIENT_IDS);
    if (toolsAud?.trim() && clients.size > 0) {
      const service = await verifyAssertion(token, team, toolsAud.trim(), options);
      if (service) {
        const clientId = typeof service.common_name === "string" ? service.common_name : "";
        // A service assertion carries no user email; one that does is a user token for the wrong application.
        if (typeof service.email === "string" || !clientId || !clients.has(clientId)) return c.json({ error: "This caller is not allowed.", code: "FORBIDDEN" }, 403);
        return { kind: "service", principalId: clientId };
      }
    }
    // Production (service caller disabled): a valid service assertion is a caller of a class that is not allowed.
    if (await isServiceAssertion(token, team, options)) return c.json({ error: "This caller class is not allowed.", code: "FORBIDDEN" }, 403);
    return c.json({ error: "Invalid Access assertion.", code: "UNAUTHENTICATED" }, 401);
  };
}
