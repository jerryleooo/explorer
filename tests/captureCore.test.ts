import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CaptureError } from "../src/capture/errors";
import { CAPTURE_LIMITS } from "../src/capture/limits";
import { scanText } from "../src/capture/secrets";
import { validateCapture } from "../src/capture/validate";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";

const fixture = (name: string) => readFileSync(join(process.cwd(), "tests/fixtures/capture", name), "utf8");
const json = (name: string) => JSON.parse(fixture(name)) as Record<string, any>;

const app = createApp(async (_c, next) => next());

function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const call = async (method: string, path: string, body?: string | Record<string, unknown>, headers: Record<string, string> = {}) => {
    const isText = typeof body === "string";
    const res = await app.request(
      `http://localhost/api${path}`,
      { method, headers: body === undefined ? headers : { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : isText ? body : JSON.stringify(body) },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const count = (sql: string) => (shim.sqlite.prepare(sql).get() as { n: number }).n;
  /** The oracle of #42 §11.3: accepted state and the cursor are unchanged by receiving and listing a capture. */
  const oracle = () => ({
    revisions: count("SELECT count(*) n FROM graph_revisions"),
    maxSeq: count("SELECT COALESCE(max(seq), 0) n FROM graph_revisions"),
    acceptedNodes: count("SELECT count(*) n FROM nodes WHERE proposal_id IS NULL"),
    acceptedEdges: count("SELECT count(*) n FROM edges WHERE proposal_id IS NULL"),
    lastSeen: count("SELECT COALESCE((SELECT revision_seq FROM graph_cursors WHERE name = 'last_seen'), 0) n"),
  });
  /** The baseline revision row is made lazily by the first graph read; warm it so the oracle compares like with like. */
  const warm = () => call("GET", "/revisions/head");
  return { call, count, oracle, shim, warm };
}

const reject = async (body: string, opts?: Parameters<typeof validateCapture>[1]) => {
  try {
    await validateCapture(body, opts);
  } catch (err) {
    if (err instanceof CaptureError) return err;
    throw err;
  }
  throw new Error("expected a rejection");
};

describe("capture validator (#42 §4.1)", () => {
  it("accepts the fixtures and notes what it changed instead of changing it silently", async () => {
    const v = await validateCapture(fixture("full.json"));
    expect(v.itemCount).toBe(5);
    // i5 claims to be personal with no anchor, and points at a missing item.
    expect(v.envelope.items!.find((i) => i.id === "i5")).toMatchObject({ origin: "ai", relations: [] });
    expect(v.notes.map((n) => n.code).sort()).toEqual(["PERSONAL_DOWNGRADED", "RELATION_DROPPED"]);
    // i1 is supported by a verbatim quote of a user excerpt, so it stays personal.
    expect(v.envelope.items!.find((i) => i.id === "i1")!.origin).toBe("personal");
  });

  it("rejects unknown keys and any way to name a workspace or target (K3)", async () => {
    for (const key of ["workspace", "workspaceId", "target", "graphId", "url"]) {
      const err = await reject(JSON.stringify({ ...json("minimal.json"), [key]: "x" }));
      expect(err.code).toBe("SCHEMA_INVALID");
      expect(err.details).toEqual([{ path: "(body)", reason: "unrecognized_keys" }]);
    }
    const nested = json("minimal.json");
    nested.items[0].nodeId = "existing";
    expect((await reject(JSON.stringify(nested))).code).toBe("SCHEMA_INVALID");
  });

  it("requires origin per item and never defaults to personal", async () => {
    const m = json("minimal.json");
    delete m.items[0].origin;
    const err = await reject(JSON.stringify(m));
    expect(err.details).toEqual([{ path: "items[0].origin", reason: "invalid_value" }]);
  });

  it("drops an anchor whose quote is not in the excerpt and downgrades the unsupported personal claim", async () => {
    const f = json("full.json");
    f.items[0].anchors = [{ excerptId: "x1", quote: "this was never said" }];
    const v = await validateCapture(JSON.stringify(f));
    expect(v.envelope.items![0]).toMatchObject({ origin: "ai", anchors: [] });
    expect(v.notes.map((n) => n.code)).toContain("ANCHOR_DROPPED");
  });

  it("a personal claim anchored in an assistant excerpt is not personal", async () => {
    const f = json("full.json");
    f.items[0].anchors = [{ excerptId: "x2", quote: "CoWoS capacity" }];
    expect((await validateCapture(JSON.stringify(f))).envelope.items![0]!.origin).toBe("ai");
  });

  it("drops self-edges and cycles on led_to/derived_from", async () => {
    const f = json("full.json");
    f.items[0].relations = [{ type: "derived_from", to: "i3" }, { type: "supports", to: "i1" }];
    const v = await validateCapture(JSON.stringify(f));
    expect(v.envelope.items![0]!.relations).toEqual([{ type: "derived_from", to: "i3" }]);
    expect(v.envelope.items![2]!.relations).toEqual([]); // i3 -> i1 would close the cycle i1 -> i3 -> i1
  });

  it("rejects unsupported versions, empty captures, duplicate ids and oversize bodies with reasons only", async () => {
    expect((await reject(JSON.stringify({ ...json("minimal.json"), formatVersion: "2.0" }))).code).toBe("UNSUPPORTED_VERSION");
    expect((await reject(JSON.stringify({ ...json("minimal.json"), items: [] }))).code).toBe("NOTHING_READABLE");
    const dup = json("minimal.json");
    dup.items.push({ ...dup.items[0] });
    expect((await reject(JSON.stringify(dup))).details).toEqual([{ path: "items[1].id", reason: "duplicate_id" }]);
    const big = json("minimal.json");
    big.items[0].body = "x".repeat(CAPTURE_LIMITS.itemBody + 1);
    const err = await reject(JSON.stringify(big));
    expect(err).toMatchObject({ status: 413, code: "INPUT_TOO_LARGE", details: [{ path: "items[0].body", reason: "too_long", limit: CAPTURE_LIMITS.itemBody }] });
    expect((await reject("x".repeat(CAPTURE_LIMITS.bodyBytes + 1))).status).toBe(413);
  });

  it("a possible secret is reported by location and kind only, never echoed (§4.1.9)", async () => {
    const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const f = json("minimal.json");
    f.items[0].body = `use ${secret} to call the API`;
    const err = await reject(JSON.stringify(f));
    expect(err).toMatchObject({ status: 422, code: "POSSIBLE_SECRET", details: [{ path: "items[0].body", kind: "github-token" }] });
    expect(JSON.stringify(err.details) + err.message).not.toContain(secret);
    // The human may override that exact finding after a warning.
    const ok = await validateCapture(JSON.stringify(f), { allowSecretPaths: new Set(["items[0].body|github-token"]) });
    expect(ok.itemCount).toBe(1);
  });

  it("the scanner catches common shapes, a zero-width evasion, and leaves ordinary prose alone", () => {
    expect(scanText("-----BEGIN RSA PRIVATE KEY-----")).toContain("private-key");
    expect(scanText("Authorization: Bearer abcdefghijklmnop1234")).toContain("authorization-header");
    expect(scanText("AKIA" + "IOSFODNN7EXAMPLE")).toContain("aws-access-key");
    expect(scanText("sk​-" + "abcdefghijklmnopqrstuvwx")).toContain("api-key");
    expect(scanText("API_TOKEN = 'k9Zq2Xv8Lm4Pw7Rt1Ys6'")).toContain("secret-assignment");
    // Every credential this server issues, the persistent connection ones included (#110 slice C).
    for (const prefix of ["egt_", "edc_", "ecr_", "ecd_"]) expect(scanText(prefix + "a".repeat(43)), prefix).toContain("explorer-token");
    expect(scanText("password: changeme-please-ok")).toEqual([]);
    expect(scanText("The token bucket algorithm limits request rate.")).toEqual([]);
  });

  it("the content digest ignores who sent it and how, but not the content (§4.1.11)", async () => {
    const a = await validateCapture(fixture("full.json"));
    const f = json("full.json");
    f.clientCaptureId = "33333333-3333-4333-8333-333333333333";
    f.client = { name: "codex", kind: "codex" };
    f.limitations = ["different"];
    f.transfer = { previewedToUser: false };
    f.createdAt = "2027-01-01T00:00:00.000Z";
    const b = await validateCapture(JSON.stringify(f));
    expect(b.digest).toBe(a.digest);
    expect(b.requestHash).not.toBe(a.requestHash);
    f.items[1].title += "!";
    expect((await validateCapture(JSON.stringify(f))).digest).not.toBe(a.digest);
  });

  it("the Markdown fallback has typed no items, and a strict front matter", async () => {
    const v = await validateCapture(fixture("markdown.md"), { contentType: "text/markdown", fillClientCaptureId: () => "manual-0001" });
    expect(v).toMatchObject({ format: "explorer-capture-md", itemCount: 0 });
    expect(v.submitted.items).toEqual([]);
    for (const bad of ["title: &a x", "title: !!str x", "unknown: 1", "title: |"]) {
      const err = await reject(`---\nformat: explorer-capture-md\n${bad}\n---\nbody`, { contentType: "text/markdown", fillClientCaptureId: () => "manual-0001" });
      expect(err.code).toBe("SCHEMA_INVALID");
    }
  });
});

describe("manual capture upload and review (#42 S1)", () => {
  it("receives a capture without touching accepted state, then reviews it through the ordinary proposal endpoints (K1, AC2c)", async () => {
    const { call, oracle, count, warm } = harness();
    await warm();
    const before = oracle();
    const up = await call("POST", "/capture/manual", fixture("full.json"));
    expect(up.status).toBe(202);
    expect(up.body.receipt).toMatchObject({ status: "received", inMap: false, duplicate: false, replayed: false });
    const cap = up.body.capture;
    expect(cap.status).toBe("ready");
    expect(cap.inMap).toBe(false);
    expect(cap.proposal.status).toBe("open");
    expect(cap.receipts[0].client).toMatchObject({ name: "claude-code" });
    expect(cap.receipts[0].transfer).toEqual({ previewedToUser: true, userEdited: false });
    expect(cap.notes.map((n: any) => n.code).sort()).toEqual(["PERSONAL_DOWNGRADED", "RELATION_DROPPED"]);
    expect(oracle()).toEqual(before);
    expect(count("SELECT count(*) n FROM proposals WHERE turn_id IN (SELECT id FROM conversation_turns WHERE capture_id IS NOT NULL)")).toBe(1);

    // The draft compiled the typed items: kinds, attribution, frontier, edges.
    const proposal = await call("GET", `/proposals/${cap.proposal.id}`);
    expect(proposal.status).toBe(200);
    const nodes = (await call("GET", `/proposals/${cap.proposal.id}/diff`)).body;
    expect(JSON.stringify(nodes)).toContain("Packaging capacity limits HBM output");

    // The open-proposal list marks the draft as agent-captured, with the declared client name.
    const open = (await call("GET", "/proposals")).body as Array<{ id: string; capture?: { id: string; clientName: string | null } }>;
    expect(open.find((p) => p.id === cap.proposal.id)?.capture).toEqual({ id: cap.id, clientName: "claude-code" });
    expect((await call("GET", `/proposals/${cap.proposal.id}`)).body.proposal.capture?.clientName).toBe("claude-code");

    const list = await call("GET", "/capture/captures");
    expect(list.body.captures).toHaveLength(1);
    expect(oracle()).toEqual(before);

    // Accept in review: only then does the graph change.
    const accepted = await call("POST", `/proposals/${cap.proposal.id}/decisions`, { accept: "all", idempotencyKey: "accept-capture", includeDependencies: true });
    expect(accepted.status).toBe(200);
    const graph = (await call("GET", "/graph")).body;
    const byTitle = new Map<string, any>(graph.nodes.map((n: any) => [n.title, n]));
    expect(byTitle.get("Packaging capacity limits HBM output")).toMatchObject({ type: "hypothesis", claimAttribution: { origin: "personal" } });
    expect(byTitle.get("CoWoS capacity roughly doubles by 2027")).toMatchObject({ type: "evidence", claimAttribution: { origin: "external", speaker: "Vendor filings" } });
    expect(byTitle.get("Packaging is the real constraint")).toMatchObject({ claimAttribution: { origin: "ai" } });
    expect(byTitle.get("Track packaging, not wafer, capacity")).toMatchObject({ type: "finding" });
    expect(byTitle.get("Track packaging, not wafer, capacity")!.body).toMatch(/^Decision: /);
    expect(byTitle.get("How much of the 2027 packaging capacity is already allocated?")).toMatchObject({ type: "question", frontier: { nextAction: "Find allocation disclosures", uncertainty: "high" } });
    expect(graph.edges.map((e: any) => e.type).sort()).toEqual(["derived_from", "supports"]);
    expect((await call("GET", "/cursors/last_seen")).body.revisionSeq).toBe(0);
  });

  it("an identical body is a replay: one capture, one receipt, no second turn or proposal", async () => {
    const { call, count } = harness();
    const first = await call("POST", "/capture/manual", fixture("minimal.json"));
    const again = await call("POST", "/capture/manual", fixture("minimal.json"));
    expect(again.status).toBe(200);
    expect(again.body.receipt).toMatchObject({ replayed: true, receiptId: first.body.receipt.receiptId });
    expect(count("SELECT count(*) n FROM captures")).toBe(1);
    expect(count("SELECT count(*) n FROM capture_receipts")).toBe(1);
    expect(count("SELECT count(*) n FROM proposals")).toBe(1);
  });

  it("the same key with a different body is a conflict and stores nothing", async () => {
    const { call, count } = harness();
    await call("POST", "/capture/manual", fixture("minimal.json"));
    const other = json("minimal.json");
    other.items[0].title = "A different question entirely";
    const res = await call("POST", "/capture/manual", other);
    // Manual uploads share one grant key, so the key is the envelope's own id.
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(count("SELECT count(*) n FROM captures")).toBe(1);
  });

  it("same content under a new key adds a receipt on the existing capture and no second proposal (§6.2)", async () => {
    const { call, count } = harness();
    const a = await call("POST", "/capture/manual", fixture("full.json"));
    const f = json("full.json");
    f.clientCaptureId = "44444444-4444-4444-8444-444444444444";
    f.client = { name: "codex", kind: "codex" };
    const b = await call("POST", "/capture/manual", f);
    expect(b.status).toBe(202);
    expect(b.body.receipt).toMatchObject({ duplicate: true, captureId: a.body.receipt.captureId });
    expect(b.body.capture.receipts.map((r: any) => r.client.name)).toEqual(["claude-code", "codex"]);
    expect(count("SELECT count(*) n FROM captures")).toBe(1);
    expect(count("SELECT count(*) n FROM proposals")).toBe(1);
    expect(count("SELECT count(*) n FROM conversation_turns WHERE capture_id IS NOT NULL")).toBe(1);
  });

  it("a Markdown capture goes through the structural import with unknown attribution, never personal (#3)", async () => {
    const { call, oracle, warm } = harness();
    await warm();
    const before = oracle();
    const up = await call("POST", "/capture/manual", fixture("markdown.md"), { "content-type": "text/markdown" });
    expect(up.status).toBe(202);
    expect(up.body.capture).toMatchObject({ status: "ready", format: "explorer-capture-md", itemCount: 0 });
    await call("POST", `/proposals/${up.body.capture.proposal.id}/decisions`, { accept: "all", idempotencyKey: "accept-md" });
    const graph = (await call("GET", "/graph")).body;
    expect(graph.nodes.length).toBeGreaterThan(0);
    for (const n of graph.nodes) expect(n.claimAttribution.origin).not.toBe("personal");
    expect(oracle()).not.toEqual(before);
  });

  it("an equivalent claim with new evidence is proposed as evidence, not a duplicate node (#9 §4.5)", async () => {
    const { call, oracle, warm } = harness();
    await warm();
    const first = await call("POST", "/capture/manual", fixture("minimal.json"));
    await call("POST", `/proposals/${first.body.capture.proposal.id}/decisions`, { accept: "all", idempotencyKey: "accept-min" });
    const afterAccept = oracle();
    const f = json("minimal.json");
    f.clientCaptureId = "55555555-5555-4555-8555-555555555555";
    f.title = "HBM supply: second pass"; // new content digest, same claim, new source text
    const second = await call("POST", "/capture/manual", f);
    expect(second.body.receipt.duplicate).toBe(false);
    expect(second.body.capture.status).toBe("ready");
    const draft = (await call("GET", `/proposals/${second.body.capture.proposal.id}`)).body;
    expect(draft.operations.map((o: any) => o.op.kind)).toEqual(["attach_source"]);
    expect(oracle()).toEqual(afterAccept);
  });

  it("claims whose claim and evidence are already in the map become no_change with an explanation, and make no revision (AC2e)", async () => {
    const { call, oracle, warm } = harness();
    await warm();
    const first = await call("POST", "/capture/manual", fixture("markdown.md"), { "content-type": "text/markdown" });
    await call("POST", `/proposals/${first.body.capture.proposal.id}/decisions`, { accept: "all", idempotencyKey: "accept-md" });
    const afterAccept = oracle();
    const again = await call("POST", "/capture/manual", fixture("markdown.md").replace("title: HBM notes", "title: HBM notes, again"), { "content-type": "text/markdown" });
    expect(again.body.receipt.duplicate).toBe(false);
    expect(again.body.capture).toMatchObject({ status: "no_change", proposal: { status: "no_change" } });
    expect(again.body.capture.statusDetail).toMatch(/already in your map/);
    expect(oracle()).toEqual(afterAccept);
  });

  it("rejections store nothing, and a secret can be sent only with the exact per-finding override", async () => {
    const { call, count } = harness();
    const f = json("minimal.json");
    f.items[0].body = "use ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8" + " for the API";
    const rejected = await call("POST", "/capture/manual", f);
    expect(rejected.status).toBe(422);
    expect(rejected.body).toMatchObject({ code: "POSSIBLE_SECRET", details: [{ path: "items[0].body", kind: "github-token" }] });
    expect(JSON.stringify(rejected.body)).not.toContain("ghp_");
    expect(count("SELECT count(*) n FROM captures") + count("SELECT count(*) n FROM sources")).toBe(0);
    const wrong = await call("POST", "/capture/manual", f, { "x-capture-allow-secrets": "items[0].title|github-token" });
    expect(wrong.status).toBe(422);
    const ok = await call("POST", "/capture/manual", f, { "x-capture-allow-secrets": "items[0].body|github-token" });
    expect(ok.status).toBe(202);
    const big = await call("POST", "/capture/manual", "x".repeat(CAPTURE_LIMITS.bodyBytes + 10));
    expect(big.status).toBe(413);
  });

  it("two captures never contend: each owns its thread, and the user's conversation thread stays untouched", async () => {
    const { call, count } = harness();
    const a = json("minimal.json");
    const b = json("full.json");
    const [ra, rb] = await Promise.all([call("POST", "/capture/manual", a), call("POST", "/capture/manual", b)]);
    expect([ra.status, rb.status]).toEqual([202, 202]);
    expect(count("SELECT count(*) n FROM conversation_threads WHERE id LIKE 'thread:capture:%'")).toBe(2);
    expect(count("SELECT count(*) n FROM conversation_thread_locks")).toBe(0);
    const thread = (await call("GET", "/conversation")).body;
    expect(thread.persisted).toBe(false);
    expect(thread.turns).toHaveLength(0);
  });

  it("discard clears the draft and the raw envelope, and the same content can be captured again; an accepted part blocks it", async () => {
    const { call, count, oracle, warm } = harness();
    await warm();
    const before = oracle();
    const up = await call("POST", "/capture/manual", fixture("minimal.json"));
    const id = up.body.capture.id as string;
    const gone = await call("POST", `/capture/captures/${id}/discard`);
    expect(gone.body.capture.status).toBe("discarded");
    expect(count("SELECT count(*) n FROM captures WHERE raw_envelope IS NOT NULL")).toBe(0);
    expect(oracle()).toEqual(before);
    const f = json("minimal.json");
    f.clientCaptureId = "66666666-6666-4666-8666-666666666666";
    const again = await call("POST", "/capture/manual", f);
    expect(again.body.receipt.duplicate).toBe(false);
    expect(again.body.capture.status).toBe("ready");

    await call("POST", `/proposals/${again.body.capture.proposal.id}/decisions`, { accept: "all", idempotencyKey: "keep" });
    const blocked = await call("POST", `/capture/captures/${again.body.capture.id}/discard`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("CAPTURE_PARTLY_ACCEPTED");
  });

  it("processing a finished capture is idempotent and a foreign id is 404", async () => {
    const { call, count } = harness();
    const up = await call("POST", "/capture/manual", fixture("minimal.json"));
    const again = await call("POST", `/capture/captures/${up.body.capture.id}/process`);
    expect(again.body.capture.status).toBe("ready");
    expect(count("SELECT count(*) n FROM proposals")).toBe(1);
    expect((await call("GET", "/capture/captures/nope")).status).toBe(404);
  });
});

describe("migration 0011 (agent capture)", () => {
  it("is purely additive: three new tables and one nullable column, nothing dropped or rewritten", () => {
    const sql = readFileSync(join(process.cwd(), "migrations/0011_agent_capture.sql"), "utf8").replace(/--.*$/gm, "");
    expect(sql).not.toMatch(/\b(DROP|DELETE|UPDATE|INSERT)\b/i);
    expect([...sql.matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1])).toEqual(["capture_device_requests", "captures", "capture_receipts"]);
    expect([...sql.matchAll(/ALTER TABLE (\w+) ADD COLUMN (\w+) (\w+)/g)].map((m) => m.slice(1))).toEqual([["conversation_turns", "capture_id", "TEXT"]]);
  });
});

describe("secret scanner shapes and names (#42 review P2)", () => {
  it("catches more provider shapes and secrets inside embedded JSON", () => {
    expect(scanText("sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2")).toContain("stripe-key");
    expect(scanText("npm_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")).toContain("npm-token");
    expect(scanText("glpat-" + "a1B2c3D4e5F6g7H8i9J0")).toContain("gitlab-token");
    expect(scanText('aws_secret_access_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"')).toContain("secret-assignment");
    expect(scanText('{"api_key": "k9Zq2Xv8Lm4Pw7Rt1Ys6"}')).toContain("secret-assignment");
    expect(scanText("clientSecret: 'k9Zq2Xv8Lm4Pw7Rt1Ys6'")).toContain("secret-assignment");
  });

  it("does not flag words that merely end in key or plain key-value talk", () => {
    expect(scanText("monkey: k9Zq2Xv8Lm4Pw7Rt1Ys6")).toEqual([]);
    expect(scanText("cache_key = k9Zq2Xv8Lm4Pw7Rt1Ys6")).toEqual([]);
    expect(scanText("turkey = a1b2c3d4e5f6g7h8")).toEqual([]);
    expect(scanText("The primary key: idx_users_by_email_20261211")).toEqual([]);
  });
});

describe("secret scanner review round 3 (#83)", () => {
  it("takes a quoted value literally, boundaries apply only to bare values", () => {
    expect(scanText(JSON.stringify({ api_key: "zq9xv8lm4pw7rt1ys6k!" }))).toContain("secret-assignment");
    expect(scanText(JSON.stringify({ api_key: "zq9xv8lm4pw7&mode=demo1" }))).toContain("secret-assignment");
    // Single-case prefixes: only the kept symbol makes these look random, so trimming the value would lose the hit.
    expect(scanText("token: refactor2024plan. Next")).toEqual([]);
    expect(scanText("api_key: zq9xv8lm4pw7rt1ys6k.")).toEqual([]);
  });
});

describe("secret scanner review round 2 (#83)", () => {
  it("takes a password field at its word, even single-case", () => {
    expect(scanText("password: correcthorse2024battery")).toContain("secret-assignment");
    expect(scanText("db_passwd = zq9x2v8lm4pw7rt1ys6k")).toContain("secret-assignment");
  });

  it("keeps acronym and plural names; finds a later assignment in the same string", () => {
    expect(scanText("myAPIKey = 'k9Zq2Xv8Lm4Pw7Rt1Ys6'")).toContain("secret-assignment");
    expect(scanText("access_tokens: k9Zq2Xv8Lm4Pw7Rt1Ys6")).toContain("secret-assignment");
    expect(scanText("https://x.test/cb?note=abcdefghijkl1234&token=k9Zq2Xv8Lm4Pw7Rt1Ys6")).toContain("secret-assignment");
  });
  it("does not flag lowercase prose after a secret-ish name, or hyphenated package names", () => {
    expect(scanText("token: refactor2024plan")).toEqual([]);
    expect(scanText("token: refactor2024plan.")).toEqual([]);
    expect(scanText("see https://x.test/cb?token=refactor2024plan&page=2")).toEqual([]);
    expect(scanText("The api_key: migration2024notes, then rotate")).toEqual([]);
    expect(scanText("npm_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8" + "-utils")).toEqual([]);
    expect(scanText("my-npm_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")).toEqual([]);
    expect(scanText("npm_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")).toContain("npm-token");
  });
});
