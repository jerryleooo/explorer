import { describe, expect, it } from "vitest";
import { canonicalize } from "../src/interchange/canonical";
import { compileEgdl } from "../src/interchange/dsl";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphA } from "./fixtures/graphA";
import { seedGraphF } from "./fixtures/graphF";

const app = createApp(async (_c, next) => next());
const EGDL = { "content-type": "text/x-egdl; charset=utf-8" };

function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
  const call = (path: string, init?: RequestInit) => Promise.resolve(app.request(`http://localhost/api${path}`, init, env));
  const json = async (res: Response) => ({ status: res.status, headers: res.headers, body: (await res.json()) as any });
  const post = (path: string, text: string, headers: Record<string, string> = {}) => call(path, { method: "POST", headers: { ...EGDL, ...headers }, body: text }).then(json);
  const table = (name: string) => JSON.stringify(shim.sqlite.prepare(`SELECT * FROM ${name} ORDER BY 1`).all());
  const accepted = () =>
    ["graph_revisions", "graph_revision_changes", "graph_cursors"].map(table).join("|") +
    JSON.stringify(shim.sqlite.prepare(`SELECT * FROM nodes WHERE proposal_id IS NULL ORDER BY id`).all()) +
    JSON.stringify(shim.sqlite.prepare(`SELECT * FROM edges WHERE proposal_id IS NULL ORDER BY id`).all());
  const count = (name: string) => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n;
  return { shim, repo, call, json, post, table, accepted, count };
}

describe("EGDL over HTTP (#17 step 4)", () => {
  it("advertises the text encoding in /interchange/capabilities", async () => {
    const { call, json } = harness();
    const { body } = await json(await call("/interchange/capabilities"));
    expect(body.dsl).toMatchObject({ name: "egdl", contentType: "text/x-egdl", grammarVersions: ["1.0"], profiles: ["full", "readable"] });
  });

  it("exports a snapshot as text that validates, round-trips to the JSON export, and is deterministic (P1)", async () => {
    const { call, repo, post } = harness();
    await seedGraphF(repo);
    const res = await call("/interchange/snapshot?deterministic=1&layout=1&encoding=egdl");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/x-egdl; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/explorer-snapshot-r\d+\.egdl/);
    const text = await res.text();
    expect(await (await call("/interchange/snapshot?deterministic=1&layout=1&encoding=egdl")).text()).toBe(text);
    const jsonText = await (await call("/interchange/snapshot?deterministic=1&layout=1")).text();
    const compiled = await compileEgdl(text);
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(canonicalize(compiled.artifact)).toBe(canonicalize(JSON.parse(jsonText)));
    const check = await post("/interchange/validate", text);
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({ valid: true, kind: "snapshot", unedited: true });
  });

  it("rejects unknown encodings, unknown profiles and a readable profile on a JSON export", async () => {
    const { call, repo } = harness();
    await seedGraphF(repo);
    expect((await call("/interchange/snapshot?encoding=yaml")).status).toBe(400);
    expect((await call("/interchange/snapshot?encoding=egdl&profile=terse")).status).toBe(400);
    expect((await call("/interchange/snapshot?profile=readable")).status).toBe(400);
  });

  it("POST /interchange/validate maps diagnostics onto the text and writes nothing", async () => {
    const { shim, post, accepted, count } = harness();
    void shim;
    const before = accepted();
    const bad = await post("/interchange/validate", 'egdl 1.0 patch profile=full\nnamespace n1\nbase 0 r0\nop a: add node $x question "t"\n  wibble 1\n');
    expect(bad.status).toBe(200);
    expect(bad.body.valid).toBe(false);
    expect(bad.body.diagnostics[0]).toMatchObject({ code: "DSL_SYNTAX", location: { line: 5, column: 3 } });
    expect(accepted()).toBe(before);
    expect(count("proposals")).toBe(0);
  });

  it("imports an edited graph document as ONE draft proposal; nothing is accepted (AC2/AC4, P2)", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const text = await (await source.call("/interchange/snapshot?deterministic=1&encoding=egdl")).text();
    const target = harness();
    await seedGraphA(target.repo);
    const before = target.accepted();
    const proposals = target.count("proposals");
    const first = await target.post("/interchange/imports", text, { "Idempotency-Key": "k-1" });
    expect(first.status).toBe(201);
    expect(first.body.job.status).toBe("proposal_created");
    expect(first.body.proposal).toMatchObject({ inputKind: "interchange", status: "open" });
    expect(target.accepted()).toBe(before);
    expect(target.count("proposals")).toBe(proposals + 1);
    expect(target.count("interchange_jobs")).toBe(1);
  });

  it("imports a Patch document against the current head as a reviewable proposal; repeating it creates nothing new", async () => {
    const { call, repo, post, accepted, count } = harness();
    await seedGraphF(repo);
    const snap = JSON.parse(await (await call("/interchange/snapshot?deterministic=1")).text());
    const target = snap.nodes[0].id as string;
    const patch = `egdl 1.0 patch profile=full
format-version 1.0
namespace ${snap.namespace}
generator explorer "0.1.0" schema-level "0007"
base ${snap.revision.seq} ${snap.revision.revisionId}
features
requires

op add-e2: add node $e2 evidence "CoWoS capacity raised"
  body "Supply-chain report"
  domain chips
  confidence 0.7
  generation ai_extracted
  claim external speaker "Report"

op link: add edge $x $e2 supports ${target} after add-e2
`;
    const before = accepted();
    const proposals = count("proposals");
    const preview = await post("/interchange/validate?preview=1", patch);
    expect(preview.status).toBe(200);
    expect(preview.body.valid).toBe(true);
    expect(accepted()).toBe(before);
    expect(count("proposals")).toBe(proposals);

    const created = await post("/interchange/imports", patch, { "Idempotency-Key": "p-1" });
    expect(created.status).toBe(201);
    expect(created.body.counts.operations).toBe(2);
    expect(created.body.job.status).toBe("proposal_created");
    expect(count("proposals")).toBe(proposals + 1);
    expect(accepted()).toBe(before);

    const operations = count("proposal_operations");
    const again = await post("/interchange/imports", patch);
    expect(again.body.job.status).toBe("no_change");
    expect(again.body.counts.operations).toBe(0);
    expect(count("proposal_operations")).toBe(operations);
    expect(again.body.diagnostics.some((d: { code: string }) => d.code === "ALREADY_PENDING")).toBe(true);
  });

  it("rejects hostile or malformed text with located diagnostics and no write (P3)", async () => {
    const { post, count, accepted } = harness();
    const before = accepted();
    const cases: Array<[string, string, number]> = [
      ["forged approval", "egdl 1.0 patch profile=full\nnamespace n\nbase 0 r\nop a: remove node n\n  accepted\n", 422],
      ["unterminated block", 'egdl 1.0 patch profile=full\nnamespace n\nbase 0 r\nop a: add node $x question """\n    open\n', 422],
      ["include directive", "egdl 1.0 patch profile=full\ninclude other.egdl\n", 422],
      ["wrong version", "egdl 9.0 patch\n", 422],
    ];
    for (const [name, text, status] of cases) {
      const res = await post("/interchange/imports", text);
      expect(res.status, name).toBe(status);
      expect(res.body.errors.length, name).toBeGreaterThan(0);
      expect(res.body.errors.every((e: { location?: unknown }) => e.location !== undefined), name).toBe(true);
    }
    expect(count("proposals")).toBe(0);
    expect(count("interchange_jobs")).toBe(0);
    expect(accepted()).toBe(before);
  });

  it("answers 413 for a document over the EGDL size limit and 422 for non-UTF-8 bytes", async () => {
    const { call, json } = harness();
    const huge = await call("/interchange/imports", { method: "POST", headers: EGDL, body: new Uint8Array(13 * 1024 * 1024).fill(0x20) });
    expect(huge.status).toBe(413);
    const bad = await json(await call("/interchange/imports", { method: "POST", headers: EGDL, body: new Uint8Array([0xff, 0xfe, 0x00]) }));
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe("INVALID_UTF8");
  });
});
