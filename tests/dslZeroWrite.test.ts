/**
 * #17 §5.5 / §5.3: every rejected request writes nothing. One matrix over the three workspace states an import can meet
 * (no history; history but no namespace; fully initialized) and every entrance that can create a baseline, a namespace, a job
 * or a proposal: text imports (graph and patch, with and without a confirmed preview digest), previews, JSON imports and archives.
 */
import { describe, expect, it } from "vitest";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { writeZip } from "../src/interchange/archive/zip";
import { compileEgdlForImport } from "../src/interchange/dsl";
import { API_LIMITS } from "../src/interchange/limits";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphF } from "./fixtures/graphF";

const app = createApp(async (_c, next) => next());
const TABLES = ["proposals", "proposal_operations", "nodes", "edges", "sources", "node_source_anchors", "interchange_jobs", "workspaces", "graph_revisions", "graph_cursors"];
const NS = "00000000-0000-4000-8000-0000000000aa";
const WRONG_DIGEST = `sha256:${"0".repeat(64)}`;
type State = "no history" | "history, no namespace" | "initialized";

async function workspace(state: State) {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const db = new D1SqlDatabase(shim.asD1Database());
  const repo = new SqlGraphRepository(db);
  if (state !== "no history") await seedGraphF(repo);
  const call = (path: string, init?: RequestInit) => Promise.resolve(app.request(`http://localhost/api${path}`, init, env));
  if (state === "initialized") await call("/interchange/snapshot?deterministic=1"); // an export mints the namespace
  const rows = (table: string) => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const writes = () => TABLES.map(rows).join(",");
  const text = async (path: string, body: string) => {
    const res = await call(path, { method: "POST", headers: { "content-type": "text/x-egdl; charset=utf-8" }, body });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { shim, env, db, repo, call, rows, writes, text };
}

const doc = (kind: string, title: string) =>
  kind === "graph"
    ? `egdl 1.0 graph profile=readable\nnamespace ${NS}\n\nnode n question "${title}"\n`
    : `egdl 1.0 patch profile=readable\nnamespace ${NS}\nbase 0 unknown\n\nop a: add node $x question "${title}"\n`;

describe("zero writes on every rejection, in every workspace state (#17 §5.3, §5.5)", () => {
  for (const state of ["no history", "history, no namespace", "initialized"] as State[]) {
    describe(state, () => {
      for (const kind of ["graph", "patch"]) {
        it(`a ${kind} document #6 refuses (blank title) is 422, with or without a confirmed digest`, async () => {
          const w = await workspace(state);
          const before = w.writes();
          const plain = await w.text("/interchange/imports", doc(kind, "   "));
          expect(plain.status, JSON.stringify(plain.body).slice(0, 300)).toBe(422);
          expect(w.writes()).toBe(before);
          const confirmed = await w.text(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(WRONG_DIGEST)}`, doc(kind, "   "));
          expect([409, 422], JSON.stringify(confirmed.body).slice(0, 300)).toContain(confirmed.status);
          expect(w.writes()).toBe(before);
        });

        it(`a ${kind} document with a stale confirmed digest is 409 PREVIEW_STALE`, async () => {
          const w = await workspace(state);
          const before = w.writes();
          const res = await w.text(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(WRONG_DIGEST)}`, doc(kind, "Fine"));
          expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(409);
          expect(res.body.code).toBe("PREVIEW_STALE");
          expect(w.writes()).toBe(before);
        });

        it(`previewing a ${kind} document, valid or not, writes nothing`, async () => {
          const w = await workspace(state);
          const before = w.writes();
          for (const title of ["Fine", "   "]) {
            const res = await w.text("/interchange/validate?preview=1", doc(kind, title));
            expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBeLessThan(500);
            expect(w.writes()).toBe(before);
          }
        });
      }

      it("a JSON patch on an unknown base is refused and writes nothing", async () => {
        const w = await workspace(state);
        const before = w.writes();
        // a schema-valid EGF patch (compiled from text), so the rejection under test is the importer's, not the schema's
        const text = `egdl 1.0 patch profile=full\nformat-version 1.0\nnamespace ${NS}\ngenerator explorer "0.1.0" schema-level "0007"\nbase 5 nope\nfeatures\nrequires\n\nop a: update node ghost set confidence 0.5\n`;
        const compiled = await compileEgdlForImport(text, { limits: API_LIMITS });
        expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        const res = await w.call("/interchange/imports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(compiled.artifact) });
        const body = await res.text();
        expect(res.status, body).toBe(422);
        expect(body).toContain("BASE_REVISION_UNKNOWN");
        expect(w.writes()).toBe(before);
      });

      it("a tampered archive is refused and writes nothing", async () => {
        const source = await workspace("initialized");
        const { files } = await exportArchiveFiles({ db: source.db, workspaceId: "default", repo: source.repo, namespaces: new SqlNamespaceStore(source.db), limits: API_LIMITS }, { deterministic: true });
        const tampered = new Map(files);
        tampered.set("graph/nodes.jsonl", new TextEncoder().encode(`${new TextDecoder().decode(files.get("graph/nodes.jsonl")!)} `));
        const w = await workspace(state);
        const before = w.writes();
        const res = await w.call("/interchange/imports", { method: "POST", headers: { "content-type": "application/zip" }, body: writeZip(tampered) as unknown as BodyInit });
        expect(res.status, await res.clone().text()).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(w.writes()).toBe(before);
      });
    });
  }
});
