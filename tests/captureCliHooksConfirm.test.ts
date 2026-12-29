/**
 * #110 slice D2 (docs/spec-capture-hooks.md §7): confirming drafts with `explorer-capture --drafts`, against a local fake Explorer.
 * Time is fake. Acceptance: AC-D4 (confirm legs), AC-D6 (body leg), AC-D8 (ii), AC-D9 (the trigger reaches the envelope; the browser
 * half is e2e/hooks-drafts), AC-D11 (confirm leg).
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFileAccess } from "../packages/capture-cli/src/fsPort.ts";
import type { Clock } from "../packages/capture-cli/src/http.ts";
import { loadSent } from "../packages/capture-cli/src/hooks/sent.ts";
import { main } from "../packages/capture-cli/src/main.ts";
import { scanForSecrets } from "../src/capture/secrets.ts";
import { validateCapture } from "../src/capture/validate";
import { drafts, hooks, install, runHookChild, scripted, touch, world, type World } from "./captureCliHooksHelpers.ts";

const TOKEN = `egt_${"a1b2c3d4e5".repeat(4)}`;

interface Req {
  method: string;
  path: string;
  body: string;
}
type Reply = { status: number; json?: unknown };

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
      const entry: Req = { method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") };
      log.push(entry);
      const out = handler(entry, log);
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(out.json === undefined ? "" : JSON.stringify(out.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, log, clock, uploads: () => log.filter((l) => l.method === "POST" && l.path === "/capture-api/v1/captures"), close: () => void server.close() };
}

const err = (status: number, code: string): Reply => ({ status, json: { error: { code, message: code, retryable: false, retryAfterSeconds: null } } });
const DEVICE: Reply = { status: 200, json: { deviceCode: `edc_${"0".repeat(64)}`, userCode: "ABCD-1234", verificationUri: "http://x.test/?intent=capture", expiresIn: 600, interval: 5 } };

/** Approves on the 2nd poll, accepts uploads (a repeated `clientCaptureId` is `duplicate: true`), reports ready; `revokeAt` makes that upload answer 401 GRANT_REVOKED. */
function wellBehaved(opts: { maxUploads?: number; revokeAt?: number } = {}) {
  let polls = 0;
  let n = 0;
  const seen = new Set<string>();
  return (req: Req): Reply => {
    if (req.path === "/capture-api/v1/device") return DEVICE;
    if (req.path === "/capture-api/v1/token") return ++polls < 2 ? err(400, "authorization_pending") : { status: 200, json: { accessToken: TOKEN, expiresAt: "2026-12-12T12:00:00Z", tools: ["capture_upload"], limits: { maxUploads: opts.maxUploads ?? 5, bodyBytes: 262144 } } };
    if (req.method === "POST" && req.path === "/capture-api/v1/captures") {
      n += 1;
      if (opts.revokeAt === n) return err(401, "GRANT_REVOKED");
      const id = (JSON.parse(req.body) as { clientCaptureId: string }).clientCaptureId;
      const duplicate = seen.has(id);
      seen.add(id);
      return { status: 202, json: { receiptId: `r${n}`, captureId: `cap_${n}`, status: "received", inMap: false, duplicate } };
    }
    if (req.method === "GET" && req.path.startsWith("/capture-api/v1/captures/")) return { status: 200, json: { captureId: req.path.split("/").pop(), status: "ready", statusDetail: null, inMap: false } };
    if (req.method === "DELETE" && req.path === "/capture-api/v1/grant") return { status: 200, json: { revoked: true } };
    return err(404, "NOT_FOUND");
  };
}

async function confirm(w: World, srv: Awaited<ReturnType<typeof explorer>>, answers: string[], extra: string[] = []) {
  const s = scripted(answers);
  const code = await main(["--drafts", "--origin", srv.origin, ...extra], w.env, { io: s.io, files: createFileAccess(), homeDir: w.home, cwd: w.tmp, clock: srv.clock });
  return { code, text: s.text(), errors: s.errors() };
}

const draftWorld = async () => {
  const w = await world();
  await install(w);
  return w;
};

describe("AC-D9 (envelope leg) — the trigger is recorded and the queue is emptied", () => {
  it("two drafts from two triggers: both uploads carry their trigger in client; received files leave the queue; ids join sent.json", async () => {
    const w = await draftWorld();
    await touch(join(w.memoryDir, "from_session_end.md"), "---\nname: From end\nmetadata:\n  type: project\n---\nMARKER-BODY-END");
    runHookChild(w, "SessionEnd", { detail: "prompt_input_exit" });
    await touch(join(w.memoryDir, "from_compact.md"), "---\nname: From compact\nmetadata:\n  type: feedback\n---\nMARKER-BODY-COMPACT");
    runHookChild(w, "PreCompact", { detail: "auto" });
    const srv = await explorer(wellBehaved());
    try {
      const r = await confirm(w, srv, ["1,2", "yes"]);
      expect(r.code, r.errors).toBe(0);
      expect(r.text).toContain("session end ·");
      expect(r.text).toContain("pre-compact (auto) ·");
      const bodies = srv.uploads().map((u) => JSON.parse(u.body) as { client: { name: string; sessionRef: string; kind: string }; transfer: unknown; items: { origin: string }[] });
      expect(bodies).toHaveLength(2);
      const byName = Object.fromEntries(bodies.map((b) => [b.client.name, b]));
      expect(Object.keys(byName).sort()).toEqual(["Explorer capture CLI (hook: pre-compact)", "Explorer capture CLI (hook: session end)"]);
      expect(byName["Explorer capture CLI (hook: session end)"]!.client.sessionRef).toMatch(/^hook:SessionEnd:prompt_input_exit:\d{4}-\d\d-\d\dT[\d:.]+Z$/);
      expect(byName["Explorer capture CLI (hook: pre-compact)"]!.client.sessionRef).toMatch(/^hook:PreCompact:auto:/);
      for (const b of bodies) {
        expect(b.transfer).toEqual({ previewedToUser: true });
        expect(b.items[0]!.origin).toBe("unknown");
        await expect(validateCapture(JSON.stringify(b), { contentType: "application/json" })).resolves.toBeTruthy(); // the 1.0 schema accepts it as is
      }
      expect(await drafts(w)).toHaveLength(0);
      expect(await loadSent(createStoreAccessFor(), w.paths)).toHaveLength(2);
      expect(srv.log.at(-1)).toMatchObject({ method: "DELETE", path: "/capture-api/v1/grant" });
      // AC-D11 (confirm leg): no token and no body text under the Explorer folder
      for (const e of await readdir(w.ec, { recursive: true, withFileTypes: true })) {
        if (!e.isFile()) continue;
        const text = await readFile(join(e.parentPath, e.name), "utf8");
        expect(text, e.name).not.toMatch(/egt_|edc_|MARKER-BODY-/);
      }
      expect(r.text + r.errors).not.toMatch(/egt_|edc_/);
    } finally {
      srv.close();
    }
  });

  it("no at the preview (and q at the selection) makes 0 requests and leaves the queue as it was", async () => {
    const w = await draftWorld();
    await touch(join(w.memoryDir, "one.md"), "x");
    runHookChild(w, "SessionEnd");
    const srv = await explorer(wellBehaved());
    try {
      for (const answers of [["1", "no"], ["q"]]) {
        const r = await confirm(w, srv, answers);
        expect(r.code).toBe(0);
      }
      expect(srv.log).toHaveLength(0);
      expect((await drafts(w))[0]!.files.map((f) => f.fileName)).toEqual(["one.md"]);
      expect(await loadSent(createStoreAccessFor(), w.paths)).toEqual([]);
    } finally {
      srv.close();
    }
  });

  it("with nothing pending it says so, needs no --origin and makes no network call", async () => {
    const w = await draftWorld();
    const s = scripted([]);
    expect(await main(["--drafts"], w.env, { io: s.io, homeDir: w.home, cwd: w.tmp, fetch: () => Promise.reject(new Error("no network expected")) })).toBe(0);
    expect(s.text()).toContain("No drafts yet");
  });
});

describe("AC-D8 (ii) — a revoke mid-batch stops the rest and keeps their drafts", () => {
  it("3 memories, upload 2 answers 401 GRANT_REVOKED: 1 received, 2 not sent, 2 stay pending, 1 id in sent.json, the grant is still revoked, exit 2", async () => {
    const w = await draftWorld();
    for (const n of ["a1", "a2", "a3"]) await touch(join(w.memoryDir, `${n}.md`), `---\nname: ${n}\n---\nbody ${n}`);
    runHookChild(w, "SessionEnd");
    const srv = await explorer(wellBehaved({ revokeAt: 2 }));
    try {
      const r = await confirm(w, srv, ["1-3", "yes"]);
      expect(r.code).toBe(2);
      expect(r.errors).toContain("Stopped: GRANT_REVOKED");
      expect(r.text.match(/not sent/g)).toHaveLength(2);
      expect(r.text).toMatch(/draft ready · not in your map yet/);
      expect((await drafts(w))[0]!.files.map((f) => f.fileName)).toHaveLength(2);
      expect(await loadSent(createStoreAccessFor(), w.paths)).toHaveLength(1);
      expect(srv.log.filter((l) => l.method === "DELETE" && l.path === "/capture-api/v1/grant")).toHaveLength(1);
    } finally {
      srv.close();
    }
  });
});

describe("AC-D4 (confirm legs) — dedupe", () => {
  it("two drafts naming one file are one candidate with the newer trigger; after it is received a touched-but-identical file costs no upload", async () => {
    const w = await draftWorld();
    await touch(join(w.memoryDir, "twice.md"), "---\nname: Twice\n---\nsame bytes");
    runHookChild(w, "PreCompact", { detail: "manual" });
    // a second draft naming the same file, as a concurrent run would write
    const [first] = await drafts(w);
    const later = { ...first!, createdAt: new Date(Date.parse(first!.createdAt) + 60_000).toISOString(), trigger: { ...first!.trigger, event: "SessionEnd" as const, detail: "other" } };
    const { writeDraft } = await import("../packages/capture-cli/src/hooks/drafts.ts");
    const { createStoreAccess } = await import("../packages/capture-cli/src/fsPort.ts");
    await writeDraft(createStoreAccess(), w.paths, w.pid, later, "zzzzzz");
    const list = scripted([]);
    await main(["--drafts", "--list"], w.env, { io: list.io, homeDir: w.home, cwd: w.tmp });
    expect(list.text().match(/\btwice\b/g)).toHaveLength(1);
    expect(list.text()).toContain("session end ·"); // the newer trigger

    const srv = await explorer(wellBehaved());
    try {
      expect((await confirm(w, srv, ["1", "yes"])).code).toBe(0);
      expect(srv.uploads()).toHaveLength(1);
      expect(await drafts(w)).toHaveLength(0); // both drafts retired together
      // touch: same bytes, new mtime → drafted again, but the ledger knows it
      await touch(join(w.memoryDir, "twice.md"), "---\nname: Twice\n---\nsame bytes", new Date(Date.now() + 20_000));
      runHookChild(w, "SessionEnd");
      expect(await drafts(w)).toHaveLength(1);
      const r = await confirm(w, srv, ["1", "yes"]);
      expect(r.code).toBe(0);
      expect(r.text).toContain("Already sent from this machine");
      expect(srv.uploads()).toHaveLength(1); // still just the one
      expect(srv.log.filter((l) => l.path.endsWith("/device"))).toHaveLength(1); // no second grant: nothing was left to upload
      expect(await drafts(w)).toHaveLength(0);
    } finally {
      srv.close();
    }
  });

  it("a memory first uploaded by slice B and then drafted has the same clientCaptureId and the same server digest, so the server answers duplicate", async () => {
    const w = await draftWorld();
    // B: upload feedback_testing.md through the normal run (the person picks it from the listing)
    const srv = await explorer(wellBehaved());
    try {
      const listing = scripted([]);
      await main(["--list", "--claude-dir", w.claudeDir], w.env, { io: listing.io, homeDir: w.home, cwd: w.tmp });
      const n = /(\d+)\. feedback testing/.exec(listing.text())![1]!;
      const b = scripted([n, "yes"]);
      expect(await main(["--origin", srv.origin, "--claude-dir", w.claudeDir], w.env, { io: b.io, files: createFileAccess(), homeDir: w.home, cwd: w.tmp, clock: srv.clock })).toBe(0);
      expect(srv.uploads()).toHaveLength(1);
      // D: the same file, touched, drafted, confirmed
      await touch(join(w.memoryDir, "feedback_testing.md"), await readFile(join(w.memoryDir, "feedback_testing.md"), "utf8"), new Date(Date.now() + 30_000));
      runHookChild(w, "SessionEnd");
      const d = await confirm(w, srv, ["1", "yes"]);
      expect(d.code, d.errors).toBe(0);
      expect(srv.uploads()).toHaveLength(2);
      const [fromB, fromD] = srv.uploads().map((u) => JSON.parse(u.body));
      expect(fromD.clientCaptureId).toBe(fromB.clientCaptureId);
      expect(fromB.client.name).toBe("Explorer capture CLI");
      expect(fromD.client.name).toBe("Explorer capture CLI (hook: session end)");
      const [dB, dD] = await Promise.all([fromB, fromD].map((x) => validateCapture(JSON.stringify(x), { contentType: "application/json" })));
      expect(dD!.digest).toBe(dB!.digest);
      expect(d.text).toContain("already received earlier");
    } finally {
      srv.close();
    }
  });

  it("a file gone since the draft cannot be ticked; one changed since the draft says so and the preview shows what will be sent", async () => {
    const w = await draftWorld();
    await touch(join(w.memoryDir, "keep_me.md"), "---\nname: Keep me\n---\nfirst text");
    await touch(join(w.memoryDir, "lose_me.md"), "---\nname: Lose me\n---\nbody");
    runHookChild(w, "SessionEnd");
    await rm(join(w.memoryDir, "lose_me.md"));
    await touch(join(w.memoryDir, "keep_me.md"), "---\nname: Keep me\n---\nSECOND TEXT, longer than before", new Date(Date.now() + 10_000));
    const srv = await explorer(wellBehaved());
    try {
      const r = await confirm(w, srv, ["1-2", "1", "v 1", "no"]);
      expect(r.text).toContain("gone (cannot be sent)");
      expect(r.text).toContain("changed since the draft");
      expect(r.text).toContain("is gone from the memory folder and cannot be sent");
      expect(r.text).toContain("SECOND TEXT, longer than before");
      expect(srv.log).toHaveLength(0);
    } finally {
      srv.close();
    }
  });
});

describe("AC-D6 (body leg) — secrets are screened at confirm, on the exact envelope", () => {
  it("a planted token in the body is drafted by name, excluded at confirm with only path and kind, never previewed or sent, and still pending", async () => {
    const w = await draftWorld();
    const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    await touch(join(w.memoryDir, "has_secret.md"), `---\nname: Has secret\n---\nthe token is ${token}`);
    await touch(join(w.memoryDir, "clean_a.md"), "---\nname: Clean A\n---\nfine");
    await touch(join(w.memoryDir, "clean_b.md"), "---\nname: Clean B\n---\nalso fine");
    runHookChild(w, "SessionEnd");
    const srv = await explorer(wellBehaved());
    try {
      const r = await confirm(w, srv, ["1-3", "yes"]);
      expect(r.code).toBe(2);
      expect(r.text).toContain("Excluded: has secret — possible github-token at items[0].body");
      expect(r.text).not.toContain(token);
      expect(srv.log.some((l) => l.body.includes(token))).toBe(false);
      expect(srv.uploads()).toHaveLength(2);
      const left = (await drafts(w)).flatMap((d) => d.files.map((f) => f.fileName));
      expect(left).toEqual(["has_secret.md"]);
      // the server's own scanner agrees on {path, kind}
      expect(scanForSecrets({ items: [{ body: `the token is ${token}` }] }).map((f) => ({ path: f.path, kind: f.kind }))).toEqual([{ path: "items[0].body", kind: "github-token" }]);
    } finally {
      srv.close();
    }
  });

  it("the trigger fields are screened too: a client name or sessionRef that looked like a secret would be excluded", async () => {
    const { buildPayload } = await import("../packages/capture-cli/src/payload.ts");
    const { screenEnvelope } = await import("../packages/capture-cli/src/screen.ts");
    const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const built = buildPayload(
      { sourceKind: "claude-code", projectKey: "p", projectLabel: "p", fileName: "a.md", title: "A", size: 1, mtimeMs: 1, path: "/x/a.md", draft: { change: "new", event: "SessionEnd", detail: token, createdAt: "2026-12-28T10:00:00.000Z", gone: false, changedSinceDraft: false } },
      { title: "A", body: "body" },
      "finding",
    );
    expect(built.ok).toBe(true);
    if (built.ok) expect(screenEnvelope(built.envelope).map((f) => f.path)).toEqual(["client.sessionRef"]);
  });
});

describe("hooks status after a confirm", () => {
  it("shows nothing pending once everything was received", async () => {
    const w = await draftWorld();
    await touch(join(w.memoryDir, "one.md"), "---\nname: One\n---\nx");
    runHookChild(w, "SessionEnd");
    const srv = await explorer(wellBehaved());
    try {
      await confirm(w, srv, ["1", "yes"]);
    } finally {
      srv.close();
    }
    expect((await hooks(w, ["status"])).run.text()).toContain("pending: 0 drafts, 0 files");
  });
});

import { createStoreAccess } from "../packages/capture-cli/src/fsPort.ts";
function createStoreAccessFor() {
  return createStoreAccess();
}
