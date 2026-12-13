import { describe, expect, it } from "vitest";
import { compileEgdl, printEgdl } from "../src/interchange/dsl";
import { DSL_API_LIMITS } from "../src/interchange/dsl/limits";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphF } from "./fixtures/graphF";
import { richSnapshot } from "./fixtures/egdlFixtures";

const app = createApp(async (_c, next) => next());
const EGDL = { "content-type": "text/x-egdl; charset=utf-8" };

function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
  const post = async (path: string, text: string) => {
    const res = await Promise.resolve(app.request(`http://localhost/api${path}`, { method: "POST", headers: EGDL, body: text }, env));
    return { status: res.status, body: (await res.json()) as any };
  };
  const get = async (path: string) => (await Promise.resolve(app.request(`http://localhost/api${path}`, {}, env))).text();
  return { repo, post, get, shim };
}

const HEAD = (base: string) => `egdl 1.0 patch profile=full\nnamespace local\ngenerator explorer "0.1.0" schema-level "0007"\n${base}\n`;

describe("review of #120 — regression tests", () => {
  it("P1-1: a forward / transitive dependency compiles to a draft the repository accepts", async () => {
    const { repo, post, get } = harness();
    await seedGraphF(repo);
    const snap = JSON.parse(await get("/interchange/snapshot?deterministic=1"));
    const base = `base ${snap.revision.seq} ${snap.revision.revisionId}`;
    const ns = snap.namespace;
    const text =
      `egdl 1.0 patch profile=full\nnamespace ${ns}\ngenerator explorer "0.1.0" schema-level "0007"\n${base}\n\n` +
      // the edge is written first, depends on the mid op, which depends on both creators
      `op e: add edge $e $b contradicts $a after mid\n` +
      `op mid: add edge $m $a supports $b after na, nb\n` +
      `op na: add node $a question "A" domain d\n` +
      `op nb: add node $b hypothesis "B" domain d\n`;
    const compiled = await compileEgdl(text);
    expect(compiled.diagnostics.filter((d) => d.severity === "error"), JSON.stringify(compiled.diagnostics)).toEqual([]);
    const created = await post("/interchange/imports", text);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.counts?.operations ?? created.body.operations).toBeGreaterThanOrEqual(3);
  });

  it("P1-2: a node with hundreds of long source refs prints into lines the reader accepts", async () => {
    const snap = (await richSnapshot()) as any;
    const ids = Array.from({ length: 523 }, (_, i) => `s${String(i).padStart(4, "0")}${"x".repeat(123)}`);
    snap.nodes[0].sourceRefs = ids;
    const printed = printEgdl(snap);
    expect(Math.max(...printed.split("\n").map((l) => l.length))).toBeLessThan(DSL_API_LIMITS.lineChars);
    const compiled = await compileEgdl(printed);
    expect(compiled.diagnostics.filter((d) => d.code === "DSL_LIMIT")).toEqual([]);
    expect((compiled.artifact as any).nodes.find((n: any) => n.id === snap.nodes[0].id).sourceRefs).toEqual(ids);
  });

  it("P1-3: /validate, /validate?preview=1 and /imports enforce the same EGF size limit", async () => {
    const { post } = harness();
    const body = "x".repeat(100_000);
    const lines = Array.from({ length: 107 }, (_, i) => `node n${i} question "t${i}" body "${body}" domain d`);
    const text = `egdl 1.0 graph profile=full\nnamespace local\ngenerator explorer "0.1.0" schema-level "0007"\nrevision 1 r1\n\n${lines.join("\n")}\n`;
    const a = await post("/interchange/validate", text);
    const b = await post("/interchange/validate?preview=1", text);
    const c = await post("/interchange/imports", text);
    expect([a.status, b.status, c.status]).toEqual([413, 413, 413]);
  });

  it("P2: verbs and clauses that are inherited property names are syntax errors, not crashes", async () => {
    for (const word of ["constructor", "__proto__", "toString"]) {
      const compiled = await compileEgdl(`${HEAD("base 0 r")}\nop a: update node n1 ${word} 1\n`);
      expect(compiled.diagnostics.some((d) => d.code === "DSL_SYNTAX"), word).toBe(true);
      const verb = await compileEgdl(`${HEAD("base 0 r")}\nop a: ${word} n1\n`);
      expect(verb.diagnostics.some((d) => d.code === "DSL_SYNTAX"), word).toBe(true);
    }
  });

  it("P2: an unsupported grammar version is echoed truncated", async () => {
    const compiled = await compileEgdl(`egdl 9${"9".repeat(300)}.0 graph\n`);
    const msg = compiled.diagnostics.find((d) => d.code === "UNSUPPORTED_VERSION")?.message ?? "";
    expect(msg.length).toBeLessThan(250);
  });
});
