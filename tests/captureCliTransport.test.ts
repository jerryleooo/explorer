/**
 * #110 slice B2 (docs/spec-capture-backfill-cli.md §4 steps 7–12, §5.4): the device-flow transport against a local fake Explorer.
 * Time is fake (sleep advances a clock), so the 90 s / 25-per-minute rules run instantly. Acceptance: AC-B5 (connect legs),
 * AC-B6 (deny/expire), AC-B8 (token hygiene), AC-B9 (budget), AC-B12 (dispatch and the status rate).
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isSameOriginUrl } from "../packages/capture-cli/src/deliver.ts";
import { createFileAccess } from "../packages/capture-cli/src/fsPort.ts";
import { sanitizeErrorCode, type Clock } from "../packages/capture-cli/src/http.ts";
import type { Io } from "../packages/capture-cli/src/io.ts";
import { main } from "../packages/capture-cli/src/main.ts";

const fixtures = resolve(import.meta.dirname, "fixtures/capture-cli");
const home = join(fixtures, "home");
const claudeDir = join(home, ".claude");
const TOKEN = `egt_${"a1b2c3d4e5".repeat(4)}`;

interface Req {
  method: string;
  path: string;
  auth: string | undefined;
  body: string;
  at: number;
}
type Reply = { status: number; json?: unknown; headers?: Record<string, string> };

function fakeClock(): Clock & { t: number } {
  const c = { t: 1_000_000, now: () => c.t, sleep: async (ms: number) => void (c.t += ms) };
  return c;
}

async function explorer(handler: (req: Req, all: Req[]) => Reply) {
  const clock = fakeClock();
  const log: Req[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      const entry: Req = { method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body: Buffer.concat(chunks).toString("utf8"), at: clock.t };
      log.push(entry);
      const out = handler(entry, log);
      res.writeHead(out.status, { "content-type": "application/json", ...out.headers });
      res.end(out.json === undefined ? "" : typeof out.json === "string" ? out.json : JSON.stringify(out.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, log, clock, close: () => void server.close() };
}

const err = (status: number, code: string, extra: Record<string, unknown> = {}): Reply => ({ status, json: { error: { code, message: code, retryable: false, retryAfterSeconds: null, ...extra } } });
const DEVICE: Reply = { status: 200, json: { deviceCode: `edc_${"0".repeat(64)}`, userCode: "ABCD-1234", verificationUri: "http://x.test/?intent=capture", expiresIn: 600, interval: 5 } };
const tokenReply = (maxUploads: number): Reply => ({ status: 200, json: { accessToken: TOKEN, expiresAt: "2026-12-12T12:00:00Z", tools: ["capture_upload"], limits: { maxUploads, bodyBytes: 262144 } } });

/** A well-behaved Explorer: approves on the 2nd poll, accepts every upload, reports `ready` on the 2nd status call. */
function wellBehaved(opts: { maxUploads?: number; statusAfter?: number } = {}) {
  let polls = 0;
  const statusCalls = new Map<string, number>();
  let n = 0;
  return (req: Req): Reply => {
    if (req.path === "/capture-api/v1/device") return DEVICE;
    if (req.path === "/capture-api/v1/token") return ++polls < 2 ? err(400, "authorization_pending") : tokenReply(opts.maxUploads ?? 5);
    if (req.method === "POST" && req.path === "/capture-api/v1/captures") return { status: 202, json: { receiptId: `r${++n}`, captureId: `cap_${n}`, status: "received", inMap: false, duplicate: false, reviewUrl: `/?intent=capture&capture=cap_${n}` } };
    if (req.method === "GET" && req.path.startsWith("/capture-api/v1/captures/")) {
      const id = req.path.split("/").pop()!;
      const c = (statusCalls.get(id) ?? 0) + 1;
      statusCalls.set(id, c);
      return { status: 200, json: { captureId: id, status: c >= (opts.statusAfter ?? 2) ? "ready" : "processing", statusDetail: null, inMap: false } };
    }
    if (req.method === "DELETE" && req.path === "/capture-api/v1/grant") return { status: 200, json: { revoked: true } };
    return err(404, "NOT_FOUND");
  };
}

function scripted(answers: string[]) {
  const out: string[] = [];
  const errs: string[] = [];
  const io: Io = { write: (s) => void out.push(s), error: (s) => void errs.push(s), ask: async (p) => (out.push(p), answers.shift() ?? null) };
  return { io, text: () => out.join(""), errors: () => errs.join("") };
}

async function run(srv: Awaited<ReturnType<typeof explorer>>, answers: string[], extra: string[] = [], extraDeps: Partial<Parameters<typeof main>[2]> = {}) {
  const s = scripted(answers);
  const code = await main(["--origin", srv.origin, "--claude-dir", claudeDir, ...extra], {}, { io: s.io, files: createFileAccess(), homeDir: home, clock: srv.clock, ...extraDeps });
  return { code, text: s.text(), errors: s.errors() };
}

describe("happy path (AC-B7 transport leg, AC-B8)", () => {
  it("connects, uploads the previewed bytes once each, follows to ready, revokes, and never prints the token", async () => {
    const srv = await explorer(wellBehaved());
    try {
      const r = await run(srv, ["1,2,3", "k 1 question", "v 1", "yes"], ["--receipt", join(await mkdtemp(join(tmpdir(), "capture-cli-rcpt-")), "r.json")]);
      expect(r.code, r.errors).toBe(0);
      expect(r.text).toContain("Open http://x.test/?intent=capture and enter ABCD-1234");
      expect(r.text).toContain('choose "Up to 3 uploads"');
      expect(r.text.match(/draft ready · not in your map yet/g)).toHaveLength(3);
      expect(r.text).toContain(`${srv.origin}/?intent=capture&capture=cap_1`);
      expect(r.text).toContain("Nothing is in your map until you accept it in Explorer.");
      const uploads = srv.log.filter((l) => l.method === "POST" && l.path === "/capture-api/v1/captures");
      expect(uploads).toHaveLength(3);
      expect(JSON.parse(uploads[0]!.body).items[0].kind).toBe("question");
      expect(r.text).toContain(uploads[0]!.body);
      expect(uploads.every((u) => u.auth === `Bearer ${TOKEN}`)).toBe(true);
      expect(srv.log.filter((l) => l.path.endsWith("/device") || l.path.endsWith("/token")).every((l) => l.auth === undefined)).toBe(true);
      expect(srv.log.at(-1)).toMatchObject({ method: "DELETE", path: "/capture-api/v1/grant", auth: `Bearer ${TOKEN}` });
      expect(r.text + r.errors).not.toMatch(/egt_|edc_/);
      expect(srv.log.some((l) => l.path.includes("egt_"))).toBe(false);
    } finally {
      srv.close();
    }
  });

  it("the receipt file has titles, statuses and links and no token or memory text", async () => {
    const srv = await explorer(wellBehaved());
    const file = join(await mkdtemp(join(tmpdir(), "capture-cli-rcpt-")), "r.json");
    try {
      await run(srv, ["1", "yes"], ["--receipt", file]);
      const text = await readFile(file, "utf8");
      expect(text).toContain("cap_1");
      expect(text).not.toMatch(/egt_|edc_|real database|Why:/);
    } finally {
      srv.close();
    }
  });
});

describe("AC-B6 — deny, expiry, unreachable", () => {
  it("a denied code ends with exit 1 and no upload", async () => {
    const srv = await explorer((req) => (req.path.endsWith("/device") ? DEVICE : err(403, "access_denied")));
    try {
      const r = await run(srv, ["1", "yes"]);
      expect(r.code).toBe(1);
      expect(r.errors).toMatch(/not approved/);
      expect(srv.log.some((l) => l.path.endsWith("/captures"))).toBe(false);
    } finally {
      srv.close();
    }
  });

  it("an expired code ends with exit 1", async () => {
    const srv = await explorer((req) => (req.path.endsWith("/device") ? DEVICE : err(400, "expired_token")));
    try {
      const r = await run(srv, ["1", "yes"]);
      expect(r.code).toBe(1);
      expect(r.errors).toMatch(/expired/);
    } finally {
      srv.close();
    }
  });

  it("waiting past the code's lifetime gives up instead of polling forever", async () => {
    const srv = await explorer((req) => (req.path.endsWith("/device") ? { ...DEVICE, json: { ...(DEVICE.json as object), expiresIn: 30 } } : err(400, "authorization_pending")));
    try {
      const r = await run(srv, ["1", "yes"]);
      expect(r.code).toBe(1);
      expect(srv.log.filter((l) => l.path.endsWith("/token")).length).toBeLessThan(10);
    } finally {
      srv.close();
    }
  });

  it.each([
    ["503 CAPTURE_DISABLED", err(503, "CAPTURE_DISABLED")],
    ["a 404", err(404, "NOT_FOUND")],
    ["a login page instead of JSON", { status: 200, json: "<html>sign in</html>" } as Reply],
  ])("%s on /device: rung 2 with the ticked files and the allowlist hint", async (_name, reply) => {
    const srv = await explorer(() => reply);
    try {
      const r = await run(srv, ["2", "yes"]);
      expect(r.code).toBe(1);
      expect(r.errors).toContain("Upload a capture file");
      expect(r.errors).toContain("project_launch-plan.md");
      expect(r.errors).toContain("allowlist 127.0.0.1");
      expect(srv.log).toHaveLength(1);
    } finally {
      srv.close();
    }
  });
});

describe("AC-B9 — the approved budget", () => {
  it("approving fewer uploads than memories asks to drop some before anything is sent", async () => {
    const srv = await explorer(wellBehaved({ maxUploads: 3 }));
    try {
      const r = await run(srv, ["1-4", "yes", "x 4"]);
      expect(r.text).toContain("You approved 3 uploads for 4 memories");
      expect(r.code).toBe(2);
      expect(srv.log.filter((l) => l.method === "POST" && l.path.endsWith("/captures"))).toHaveLength(3);
      expect(r.text).toContain("not sent");
    } finally {
      srv.close();
    }
  });

  it("q at the budget prompt sends nothing, and still ends the grant", async () => {
    const srv = await explorer(wellBehaved({ maxUploads: 1 }));
    try {
      const r = await run(srv, ["1,2", "yes", "q"]);
      expect(r.code).toBe(2);
      expect(srv.log.some((l) => l.method === "POST" && l.path.endsWith("/captures"))).toBe(false);
      expect(srv.log.at(-1)).toMatchObject({ method: "DELETE" });
    } finally {
      srv.close();
    }
  });

  it("memories already received earlier report as already received, with a link", async () => {
    const base = wellBehaved();
    const srv = await explorer((req, all) => (req.method === "POST" && req.path.endsWith("/captures") && all.filter((l) => l.path.endsWith("/captures")).length === 1 ? { status: 202, json: { receiptId: "r", captureId: "cap_old", status: "received", inMap: false, duplicate: true, reviewUrl: "/" } } : base(req)));
    try {
      const r = await run(srv, ["1,2", "yes"]);
      expect(r.text).toContain("already received earlier");
      expect(r.text).toContain("draft ready");
    } finally {
      srv.close();
    }
  });
});

describe("AC-B12 — dispatch on error.code, and the status rate", () => {
  const uploadErr = (script: Array<Reply>) => {
    const base = wellBehaved();
    let i = 0;
    return (req: Req): Reply => (req.method === "POST" && req.path.endsWith("/captures") ? (script[i++] ?? script.at(-1)!) : base(req));
  };

  it("GRANT_BUDGET_EXHAUSTED (a 429) stops, and the rest are not sent", async () => {
    const srv = await explorer(uploadErr([{ status: 202, json: { captureId: "cap_1", duplicate: false } }, err(429, "GRANT_BUDGET_EXHAUSTED")]));
    try {
      const r = await run(srv, ["1,2,3", "yes"]);
      expect(r.code).toBe(2);
      expect(r.errors).toContain("GRANT_BUDGET_EXHAUSTED");
      expect(r.text.match(/not sent/g)).toHaveLength(2);
      expect(srv.log.filter((l) => l.method === "POST" && l.path.endsWith("/captures"))).toHaveLength(2);
    } finally {
      srv.close();
    }
  });

  it("GRANT_REVOKED (a 401) stops the run", async () => {
    const srv = await explorer(uploadErr([err(401, "GRANT_REVOKED")]));
    try {
      const r = await run(srv, ["1,2", "yes"]);
      expect(r.errors).toContain("GRANT_REVOKED");
      expect(srv.log.filter((l) => l.method === "POST" && l.path.endsWith("/captures"))).toHaveLength(1);
    } finally {
      srv.close();
    }
  });

  it("POSSIBLE_SECRET from the server excludes that one memory and continues", async () => {
    const srv = await explorer(uploadErr([err(422, "POSSIBLE_SECRET", { details: [{ path: "items[0].body", kind: "github-token" }] }), { status: 202, json: { captureId: "cap_2", duplicate: false } }]));
    try {
      const r = await run(srv, ["1,2", "yes"]);
      expect(r.text).toContain("excluded: possible github-token at items[0].body (server check)");
      expect(r.text).toContain("draft ready");
      expect(r.code).toBe(2);
    } finally {
      srv.close();
    }
  });

  it("RATE_LIMITED waits retryAfterSeconds and retries; PARALLEL_LIMIT retries after a second", async () => {
    const srv = await explorer(uploadErr([err(429, "RATE_LIMITED", { retryAfterSeconds: 30 }), err(429, "PARALLEL_LIMIT"), { status: 202, json: { captureId: "cap_1", duplicate: false } }]));
    try {
      const before = srv.clock.t;
      const r = await run(srv, ["1", "yes"]);
      const uploads = srv.log.filter((l) => l.method === "POST" && l.path.endsWith("/captures"));
      expect(uploads).toHaveLength(3);
      expect(uploads[1]!.at - uploads[0]!.at).toBe(30_000);
      expect(uploads[2]!.at - uploads[1]!.at).toBe(1_000);
      expect(r.code).toBe(0);
      expect(srv.clock.t).toBeGreaterThan(before);
    } finally {
      srv.close();
    }
  });

  it("an unknown 5xx is retried once after 2 s, then marked failed; three failures in a row stop the run", async () => {
    const srv = await explorer(uploadErr([{ status: 500, json: "oops" }]));
    try {
      const r = await run(srv, ["1-5", "yes"]);
      const uploads = srv.log.filter((l) => l.method === "POST" && l.path.endsWith("/captures"));
      expect(uploads).toHaveLength(6);
      expect(uploads[1]!.at - uploads[0]!.at).toBe(2_000);
      expect(r.text.match(/failed: HTTP_500/g)).toHaveLength(3);
      expect(r.text.match(/not sent/g)).toHaveLength(2);
      expect(r.code).toBe(2);
    } finally {
      srv.close();
    }
  });

  it("status polling waits retryAfterSeconds on 429, never exceeds 25 calls per rolling minute, and gives up after 90 s", async () => {
    const base = wellBehaved();
    let limited = false;
    const srv = await explorer((req) => {
      if (req.method === "GET" && req.path.startsWith("/capture-api/v1/captures/")) {
        if (!limited) {
          limited = true;
          return err(429, "RATE_LIMITED", { retryAfterSeconds: 20 });
        }
        return { status: 200, json: { captureId: "x", status: "processing", statusDetail: null, inMap: false } };
      }
      return base(req);
    });
    try {
      const r = await run(srv, ["1-4", "yes"]);
      const calls = srv.log.filter((l) => l.method === "GET").map((l) => l.at);
      expect(calls.length).toBeGreaterThan(10);
      expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(20_000);
      for (const at of calls) expect(calls.filter((x) => x >= at && x < at + 60_000).length).toBeLessThanOrEqual(25);
      expect(calls.at(-1)! - calls[0]!).toBeLessThanOrEqual(90_000 + 20_000);
      expect(r.text.match(/received, still organizing/g)).toHaveLength(4);
      expect(r.code).toBe(0);
    } finally {
      srv.close();
    }
  });
});

describe("#119 B2 hardening — --open same-origin check & bounded error.code", () => {
  it("isSameOriginUrl accepts only http(s) URLs with the exact same origin", () => {
    expect(isSameOriginUrl("https://explorer.test/?intent=capture", "https://explorer.test")).toBe(true);
    expect(isSameOriginUrl("http://127.0.0.1:5173/approve?a=1", "http://127.0.0.1:5173")).toBe(true);
    for (const bad of [
      "https://evil.test/?intent=capture",
      "http://explorer.test/?intent=capture",
      "https://explorer.test:8443/?intent=capture",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(isSameOriginUrl(bad, "https://explorer.test"), bad).toBe(false);
    }
  });

  it("--open launches the browser only when verificationUri is same-origin with --origin", async () => {
    const base = wellBehaved();
    let verificationUri = "";
    const srv = await explorer((req) => (req.path === "/capture-api/v1/device" ? { status: 200, json: { ...(DEVICE.json as object), verificationUri } } : base(req)));
    try {
      const opened: string[] = [];
      verificationUri = `${srv.origin}/?intent=capture`;
      const ok = await run(srv, ["1", "yes"], ["--open"], { open: (u) => void opened.push(u) });
      expect(ok.code, ok.errors).toBe(0);
      expect(opened).toEqual([verificationUri]);
      expect(ok.errors).toBe("");

      opened.length = 0;
      verificationUri = "https://evil.test/?intent=capture";
      const blocked = await run(srv, ["1", "yes"], ["--open"], { open: (u) => void opened.push(u) });
      expect(blocked.code, blocked.errors).toBe(0);
      expect(opened).toEqual([]);
      expect(blocked.errors).toContain("Did not open the browser");
    } finally {
      srv.close();
    }
  });

  it("sanitizeErrorCode bounds length and rejects disallowed characters; receipt detail never echoes untrusted control chars", async () => {
    expect(sanitizeErrorCode("CUSTOM_ERR-1.0")).toBe("CUSTOM_ERR-1.0");
    expect(sanitizeErrorCode("A".repeat(120))).toBe("A".repeat(64));
    for (const bad of ["", "HAS SPACE", "ESC\x1b[31mRED", "LINE1\nLINE2", "BAD!CODE", 123, null]) {
      expect(sanitizeErrorCode(bad), String(bad)).toBeNull();
    }

    const base = wellBehaved();
    let idx = 0;
    const replies: Reply[] = [
      err(400, "E".repeat(100)),
      err(400, "E".repeat(100)),
      err(400, "BAD\x1b[31m\nFAKE"),
      err(400, "BAD\x1b[31m\nFAKE"),
    ];
    const srv = await explorer((req) => (req.method === "POST" && req.path.endsWith("/captures") ? (replies[idx++] ?? err(400, "FALLBACK")) : base(req)));
    try {
      const r = await run(srv, ["1,2", "yes"]);
      expect(r.code).toBe(2);
      expect(r.text).toContain(`failed: ${"E".repeat(64)}`);
      expect(r.text).not.toContain("E".repeat(65));
      expect(r.text).toContain("failed: HTTP_400");
      expect(r.text).not.toContain("\x1b[31m");
      expect(r.text).not.toContain("FAKE");
    } finally {
      srv.close();
    }
  });
});
