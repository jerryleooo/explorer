import type { MiddlewareHandler } from "hono";
import type { Identity } from "./access";

/** Local development only: a fixed identity in place of Access. Imported by `worker/dev.ts` and nowhere else. */
export const LOCAL_IDENTITY: Identity = { email: "local-dev@explorer.invalid", sub: "local-dev" };

export function localIdentity(): MiddlewareHandler<{ Variables: { identity: Identity } }> {
  return async (c, next) => {
    c.set("identity", LOCAL_IDENTITY);
    await next();
  };
}
