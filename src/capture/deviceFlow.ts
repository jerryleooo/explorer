import { CAPTURE_GRANT, CAPTURE_TOOL } from "../agentTools/catalog";
import { sha256Hex } from "../agentTools/canonical";
import { GrantStore } from "../agentTools/grantStore";
import type { SqlDatabase } from "../storage/sql";
import { CaptureError } from "./errors";
import type { DeviceRequestView, GrantSummary } from "./deviceTypes";

export type { DeviceRequestView, GrantSummary };

/**
 * The human-approved device flow (#42 §5.3). The grant is minted at exchange and nowhere else; approval only records the
 * parameters the human chose. The agent never picks scope, workspace, TTL or budget (K3, #21 D4).
 */
export const DEVICE = {
  ttlS: 600,
  intervalS: 5,
  liveMax: 20,
  perMinuteMax: 10,
  clientNameMax: 60,
} as const;

/** 31 unambiguous symbols: no I, L, O, 0 or 1. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const normalizeUserCode = (raw: string): string => raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
const formatUserCode = (plain: string) => `${plain.slice(0, 4)}-${plain.slice(4)}`;

interface DeviceRow {
  id: string;
  device_code_hash: string;
  user_code: string;
  client_name: string;
  client_kind: string;
  client_version: string | null;
  status: string;
  workspace_id: string | null;
  principal_id: string | null;
  approved_ttl_s: number | null;
  approved_max_uploads: number | null;
  grant_id: string | null;
  last_poll_at: string | null;
  cf_country: string | null;
  created_at: string;
  expires_at: string;
}

/**
 * Text shown on an approval page beside facts the person must be able to trust. No controls, direction overrides, invisible
 * characters, line separators or lone surrogates: any of them could hide or reorder that text. Joiners (U+200C, U+200D) stay.
 */
export const printable = /^(?:[\x20-\x7E\u200C\u200D]|(?![\p{Cf}\p{Zl}\p{Zp}\p{Cs}])[\xA0-\uFFFF])*$/u;
const KINDS = new Set(["cli", "ide", "chat", "service", "other"]);

export class DeviceFlowService {
  private readonly now: () => Date;
  private readonly random: (n: number) => Uint8Array;
  private readonly store: GrantStore;
  private readonly ttlS: number;

  constructor(
    private readonly db: SqlDatabase,
    /** `ttlS` is a test seam (#95 §16.7): the dev entry may shorten the request lifetime; the deployed entry never passes it. */
    opts: { now?: () => Date; random?: (n: number) => Uint8Array; store?: GrantStore; ttlS?: number } = {},
  ) {
    this.ttlS = opts.ttlS !== undefined && Number.isFinite(opts.ttlS) && opts.ttlS > 0 ? Math.floor(opts.ttlS) : DEVICE.ttlS;
    this.now = opts.now ?? (() => new Date());
    this.random = opts.random ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
    this.store = opts.store ?? new GrantStore(db, { now: this.now, random: this.random });
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private hex(bytes: Uint8Array): string {
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  private newUserCode(): string {
    // Rejection sampling keeps the 31-symbol alphabet unbiased.
    let out = "";
    while (out.length < 8) for (const b of this.random(16)) if (b < 248 && out.length < 8) out += ALPHABET[b % 31]!;
    return out;
  }

  // ------------------------------------------------------------------ agent side (no credentials)

  async start(input: { client?: { name?: unknown; kind?: unknown; version?: unknown } }, country: string | null): Promise<{ deviceCode: string; userCode: string; verificationPath: string; expiresIn: number; interval: number }> {
    const name = typeof input.client?.name === "string" ? input.client.name.trim() : "";
    if (!name || name.length > DEVICE.clientNameMax || !printable.test(name)) throw new CaptureError("client.name must be 1–60 printable characters.", 422, "SCHEMA_INVALID", [{ path: "client.name", reason: "invalid" }]);
    const kind = typeof input.client?.kind === "string" && KINDS.has(input.client.kind) ? input.client.kind : "other";
    const version = typeof input.client?.version === "string" && input.client.version.length <= 40 && printable.test(input.client.version) ? input.client.version : null;

    const now = this.iso();
    const minuteAgo = new Date(this.now().getTime() - 60_000).toISOString();
    const counts = await this.db.first<{ live: number; recent: number }>(
      `SELECT (SELECT COUNT(*) FROM capture_device_requests WHERE status IN ('pending','approved') AND expires_at > ?) AS live,
              (SELECT COUNT(*) FROM capture_device_requests WHERE created_at > ?) AS recent`,
      [now, minuteAgo],
    );
    if ((counts?.recent ?? 0) >= DEVICE.perMinuteMax || (counts?.live ?? 0) >= DEVICE.liveMax) {
      throw new CaptureError("Too many device requests. Try again shortly.", 429, "RATE_LIMITED", undefined, true);
    }
    const deviceCode = "edc_" + this.hex(this.random(32));
    const id = `dev_${this.hex(this.random(12))}`;
    const expires = new Date(this.now().getTime() + this.ttlS * 1000).toISOString();
    for (let attempt = 0; attempt < 5; attempt++) {
      const plain = this.newUserCode();
      const userCode = formatUserCode(plain);
      // The code must be unique among live requests; the guard and the insert are one statement.
      await this.db.batch([
        {
          sql: `INSERT INTO capture_device_requests (id, device_code_hash, user_code, client_name, client_kind, client_version, status, cf_country, created_at, expires_at)
                SELECT ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM capture_device_requests WHERE user_code = ? AND status IN ('pending','approved') AND expires_at > ?)`,
          params: [id, await sha256Hex(deviceCode), userCode, name, kind, version, country, now, expires, userCode, now],
        },
      ]);
      const row = await this.db.first<{ id: string }>(`SELECT id FROM capture_device_requests WHERE id = ?`, [id]);
      if (row) return { deviceCode, userCode, verificationPath: "/?intent=capture", expiresIn: this.ttlS, interval: DEVICE.intervalS };
    }
    throw new CaptureError("Could not allocate a code. Try again.", 503, "RATE_LIMITED", undefined, true);
  }

  /** Exchanges an approved request, once. The only place a capture grant is minted (§5.3 step 4). */
  async exchange(deviceCode: string): Promise<{ accessToken: string; expiresAt: string; tools: string[]; limits: { maxUploads: number; bodyBytes: number } }> {
    if (typeof deviceCode !== "string" || !/^edc_[0-9a-f]{64}$/.test(deviceCode)) throw new CaptureError("invalid device code", 400, "invalid_request");
    const hash = await sha256Hex(deviceCode);
    const row = await this.db.first<DeviceRow>(`SELECT * FROM capture_device_requests WHERE device_code_hash = ?`, [hash]);
    if (!row) throw new CaptureError("invalid device code", 400, "expired_token");
    const now = this.iso();
    if (row.status === "consumed") throw new CaptureError("This device request was already exchanged. Start a new one.", 409, "already_issued");
    if (row.status === "denied") throw new CaptureError("The request was denied.", 403, "access_denied");
    if (row.expires_at <= now || row.status === "expired") throw new CaptureError("The device request expired. Start a new one.", 400, "expired_token");

    // Polling faster than the interval is refused without touching anything else.
    const sinceLast = row.last_poll_at ? this.now().getTime() - Date.parse(row.last_poll_at) : Infinity;
    await this.db.batch([{ sql: `UPDATE capture_device_requests SET last_poll_at = ? WHERE id = ?`, params: [now, row.id] }]);
    if (sinceLast < DEVICE.intervalS * 1000) throw new CaptureError("Poll no faster than the interval.", 400, "slow_down", undefined, true, DEVICE.intervalS);
    if (row.status === "pending") throw new CaptureError("Waiting for the user to approve.", 400, "authorization_pending", undefined, true, DEVICE.intervalS);
    if (!row.workspace_id || !row.principal_id) throw new CaptureError("invalid device request", 400, "expired_token");

    const minted = await this.store.mintIf(
      {
        workspaceId: row.workspace_id,
        principalId: row.principal_id,
        tools: [CAPTURE_TOOL],
        ttlSeconds: row.approved_ttl_s ?? CAPTURE_GRANT.ttlDefaultS,
        limits: { maxCalls: row.approved_max_uploads ?? CAPTURE_GRANT.maxCallsDefault },
        runRef: { issuer: "capture" },
      },
      {
        before: (grantId) => [
          { sql: `UPDATE capture_device_requests SET status = 'consumed', grant_id = ? WHERE id = ? AND status = 'approved' AND expires_at > ?`, params: [grantId, row.id, now] },
        ],
        guard: (grantId) => ({ sql: `EXISTS (SELECT 1 FROM capture_device_requests WHERE id = ? AND status = 'consumed' AND grant_id = ?)`, params: [row.id, grantId] }),
      },
    );
    if (!minted) throw new CaptureError("This device request was already exchanged. Start a new one.", 409, "already_issued");
    return {
      accessToken: minted.token,
      expiresAt: minted.grant.expiresAt,
      tools: [...minted.grant.tools],
      limits: { maxUploads: minted.grant.limits.maxCalls, bodyBytes: 256 * 1024 },
    };
  }

  // ------------------------------------------------------------------ human side (Access session; the workspace is the trusted context)

  private view(row: DeviceRow): DeviceRequestView {
    const expired = row.expires_at <= this.iso();
    return {
      id: row.id,
      userCode: row.user_code,
      client: { name: row.client_name, kind: row.client_kind, ...(row.client_version ? { version: row.client_version } : {}), verified: false },
      country: row.cf_country,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      status: expired && (row.status === "pending" || row.status === "approved") ? "expired" : (row.status as DeviceRequestView["status"]),
      defaults: { ttlSeconds: CAPTURE_GRANT.ttlDefaultS, maxUploads: CAPTURE_GRANT.maxCallsDefault, ttlMaxSeconds: CAPTURE_GRANT.ttlMaxS, maxUploadsMax: CAPTURE_GRANT.maxCallsHard },
    };
  }

  /** The typed code finds the live pending request; an unknown code says nothing else. */
  async lookup(rawCode: string): Promise<DeviceRequestView> {
    const plain = normalizeUserCode(String(rawCode ?? ""));
    if (plain.length !== 8) throw new CaptureError("That code is not valid.", 404, "NOT_FOUND");
    const row = await this.db.first<DeviceRow>(
      `SELECT * FROM capture_device_requests WHERE user_code = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
      [formatUserCode(plain), this.iso()],
    );
    if (!row) throw new CaptureError("That code is not valid, or it has expired.", 404, "NOT_FOUND");
    return this.view(row);
  }

  async approve(id: string, input: { userCode: string; ttlSeconds?: number; maxUploads?: number }, who: { workspaceId: string; principalId: string }): Promise<DeviceRequestView> {
    const row = await this.db.first<DeviceRow>(`SELECT * FROM capture_device_requests WHERE id = ?`, [id]);
    // The typed code must be the request's own: approving by id alone would let a link approve (§5.3).
    if (!row || normalizeUserCode(input.userCode ?? "") !== normalizeUserCode(row.user_code)) throw new CaptureError("That code does not match this request.", 404, "NOT_FOUND");
    const ttl = input.ttlSeconds ?? CAPTURE_GRANT.ttlDefaultS;
    const uploads = input.maxUploads ?? CAPTURE_GRANT.maxCallsDefault;
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > CAPTURE_GRANT.ttlMaxS) throw new CaptureError("ttlSeconds must be 60..3600.", 422, "SCHEMA_INVALID", [{ path: "ttlSeconds", reason: "out_of_range" }]);
    if (!Number.isInteger(uploads) || uploads < 1 || uploads > CAPTURE_GRANT.maxCallsHard) throw new CaptureError("maxUploads must be 1..20.", 422, "SCHEMA_INVALID", [{ path: "maxUploads", reason: "out_of_range" }]);
    const now = this.iso();
    await this.db.batch([
      {
        sql: `UPDATE capture_device_requests SET status = 'approved', workspace_id = ?, principal_id = ?, approved_ttl_s = ?, approved_max_uploads = ?
               WHERE id = ? AND status = 'pending' AND expires_at > ?`,
        params: [who.workspaceId, who.principalId, ttl, uploads, id, now],
      },
    ]);
    const after = await this.db.first<DeviceRow>(`SELECT * FROM capture_device_requests WHERE id = ?`, [id]);
    if (!after || after.status !== "approved" || after.principal_id !== who.principalId) throw new CaptureError("This request can no longer be approved.", 409, "NOT_PENDING");
    return this.view(after);
  }

  async deny(id: string): Promise<DeviceRequestView> {
    await this.db.batch([{ sql: `UPDATE capture_device_requests SET status = 'denied' WHERE id = ? AND status IN ('pending','approved')`, params: [id] }]);
    const row = await this.db.first<DeviceRow>(`SELECT * FROM capture_device_requests WHERE id = ?`, [id]);
    if (!row) throw new CaptureError("not found", 404, "NOT_FOUND");
    return this.view(row);
  }

  async listGrants(workspaceId: string): Promise<GrantSummary[]> {
    const now = this.iso();
    const rows = await this.db.all<{ id: string; created_at: string; expires_at: string; revoked_at: string | null; calls_used: number; max_calls: number }>(
      `SELECT id, created_at, expires_at, revoked_at, calls_used, max_calls FROM agent_tool_grants WHERE workspace_id = ? AND run_issuer = 'capture' AND connection_id IS NULL ORDER BY created_at DESC LIMIT 20`,
      [workspaceId],
    );
    return rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      uploadsUsed: r.calls_used,
      uploadsMax: r.max_calls,
      state: r.revoked_at ? "revoked" : r.expires_at <= now ? "expired" : r.calls_used >= r.max_calls ? "exhausted" : "active",
    }));
  }

  /** Owner-side revoke of a capture grant of this workspace. Idempotent; a foreign or read grant is "not found". */
  async revokeGrant(workspaceId: string, grantId: string): Promise<GrantSummary> {
    const grant = await this.store.getById(grantId);
    if (!grant || grant.workspaceId !== workspaceId || grant.runIssuer !== "capture" || grant.connectionId) throw new CaptureError("not found", 404, "NOT_FOUND");
    await this.store.revoke(grantId);
    return (await this.listGrants(workspaceId)).find((g) => g.id === grantId)!;
  }
}
