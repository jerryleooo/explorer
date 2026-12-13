import { VERSION } from "./version.ts";
import { DeliverAbort } from "./errors.ts";
import { call, type Clock, type FetchLike, type HttpResult } from "./http.ts";

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface Approved {
  maxUploads: number;
  expiresAt: string;
}

/**
 * The existing #42 device flow over `fetch` (#110 B §5.4). The bearer token is a private field: it is set when the person's
 * approval is collected, sent only in `Authorization`, and dropped by `end()`. It is never returned, logged or put in an error.
 */
export class DeviceGrantTransport {
  readonly origin: string;
  readonly #fetch: FetchLike;
  readonly #clock: Clock;
  #token: string | null = null;

  constructor(origin: string, fetchFn: FetchLike, clock: Clock) {
    this.origin = origin;
    this.#fetch = fetchFn;
    this.#clock = clock;
  }

  /** Step 7: ask for a code. Not accepting tool connections, or not reachable at all, is "unreachable" (rung 2, #110 J5). */
  async start(): Promise<DeviceStart | { unreachable: string }> {
    const r = await call(this.#fetch, `${this.origin}/capture-api/v1/device`, "POST", { contentType: "application/json", body: JSON.stringify({ client: { name: "Explorer capture CLI", kind: "cli", version: VERSION } }) });
    if (r.networkError) return { unreachable: "could not be reached" };
    if (r.code === "CAPTURE_DISABLED" || r.status === 404 || !r.json) return { unreachable: "does not accept connections from tools" };
    const j = r.json as Partial<DeviceStart>;
    if (r.status !== 200 || typeof j.deviceCode !== "string" || typeof j.userCode !== "string" || typeof j.verificationUri !== "string") return { unreachable: r.code ? `refused the request (${r.code})` : "does not accept connections from tools" };
    return { deviceCode: j.deviceCode, userCode: j.userCode, verificationUri: j.verificationUri, expiresIn: Number(j.expiresIn) || 600, interval: Number(j.interval) || 5 };
  }

  /** Step 7, polling: until the person approves, denies, or the code expires. */
  async awaitApproval(start: DeviceStart): Promise<Approved> {
    let interval = Math.max(1, start.interval);
    const deadline = this.#clock.now() + start.expiresIn * 1000 + interval * 1000;
    while (this.#clock.now() < deadline) {
      const r = await call(this.#fetch, `${this.origin}/capture-api/v1/token`, "POST", { contentType: "application/json", body: JSON.stringify({ deviceCode: start.deviceCode }) });
      if (r.status === 200 && r.json && typeof r.json.accessToken === "string") {
        this.#token = r.json.accessToken;
        const limits = (r.json.limits ?? {}) as { maxUploads?: unknown };
        return { maxUploads: Number(limits.maxUploads) || 1, expiresAt: String(r.json.expiresAt ?? "") };
      }
      if (r.code === "access_denied") throw new DeliverAbort("The connection was not approved (denied in Explorer). Nothing was sent.");
      if (r.code === "expired_token") throw new DeliverAbort("The code expired before it was approved. Nothing was sent. Run the command again for a new code.");
      if (r.code === "already_issued") throw new DeliverAbort("This code was already used. Run the command again for a new one. Nothing was sent.");
      if (r.networkError) throw new DeliverAbort("Lost the connection to Explorer while waiting for approval. Nothing was sent.");
      if (r.code === "slow_down") interval += 5;
      else if (r.code !== "authorization_pending") throw new DeliverAbort(`Explorer refused the connection${r.code ? ` (${r.code})` : ""}. Nothing was sent.`);
      await this.#clock.sleep(interval * 1000);
    }
    throw new DeliverAbort("The code expired before it was approved. Nothing was sent. Run the command again for a new code.");
  }

  /** Step 9: one memory, exactly the previewed bytes. */
  upload(json: string): Promise<HttpResult> {
    return call(this.#fetch, `${this.origin}/capture-api/v1/captures`, "POST", { bearer: this.#token ?? "", contentType: "application/json", body: json });
  }

  /** Step 10: where a received capture is. Status calls do not use upload budget. */
  status(captureId: string): Promise<HttpResult> {
    return call(this.#fetch, `${this.origin}/capture-api/v1/captures/${encodeURIComponent(captureId)}`, "GET", { bearer: this.#token ?? "" });
  }

  /** Step 11: end access. Safe to call twice, and when no grant was ever issued. */
  async end(): Promise<void> {
    const token = this.#token;
    this.#token = null;
    if (token) await call(this.#fetch, `${this.origin}/capture-api/v1/grant`, "DELETE", { bearer: token });
  }
}
