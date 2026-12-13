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
type State = "no history" | "baseline only, no namespace" | "history, no namespace" | "initialized";

async function workspace(state: State) {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const db = new D1SqlDatabase(shim.asD1Database());
  const repo = new SqlGraphRepository(db);
  if (state === "baseline only, no namespace") await repo.getHead(); // the baseline exists, nothing else does
  else if (state !== "no history") await seedGraphF(repo);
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

describe("review of #122: one first-import identity, one write boundary", () => {
  const readableGraph = (title = "Fine") => `egdl 1.0 graph profile=readable\nnamespace ${NS}\n\nnode n question "${title}"\n`;

  for (const state of ["no history", "history, no namespace"] as State[]) {
    it(`${state}: a first import can be previewed and confirmed, and what was previewed is what was created`, async () => {
      const w = await workspace(state);
      const before = w.writes();
      const one = await w.text("/interchange/validate?preview=1", readableGraph());
      const two = await w.text("/interchange/validate?preview=1", readableGraph());
      expect(one.status, JSON.stringify(one.body).slice(0, 400)).toBe(200);
      expect(w.writes()).toBe(before);
      expect(one.body.status).toBe("valid");
      expect(one.body.previewDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(two.body.previewDigest).toBe(one.body.previewDigest);
      expect(one.body.ops.map((o: any) => [o.kind, o.state])).toEqual([["add_node", "pending"]]);
      const created = await w.text(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(one.body.previewDigest)}`, readableGraph());
      expect(created.status, JSON.stringify(created.body).slice(0, 400)).toBe(201);
      // identity: the job records the artifact the author reviewed, although the stored one carries the minted namespace
      expect(created.body.job.artifactDigest).toBe(one.body.artifactDigest);
      expect(w.rows("workspaces")).toBe(1);
      expect(w.rows("graph_revisions")).toBeGreaterThan(0);
    });
  }

  it("no history: a patch the import would refuse (unknown base) is also invalid in its preview", async () => {
    const w = await workspace("no history");
    const text = `egdl 1.0 patch profile=readable\nnamespace ${NS}\nbase 5 unknown\n\nop a: update node ghost set confidence 0.5\n`;
    const preview = await w.text("/interchange/validate?preview=1", text);
    expect(preview.body.status, JSON.stringify(preview.body).slice(0, 400)).toBe("invalid");
    const created = await w.text("/interchange/imports", text);
    expect(created.status).toBe(422);
  });

  it("a first creation batch that fails leaves no namespace, baseline or cursor behind", async () => {
    for (const state of ["no history", "history, no namespace"] as State[]) {
      const w = await workspace(state);
      const before = w.writes();
      w.shim.beforeBatch = () => {
        w.shim.beforeBatch = undefined;
        throw new Error("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT");
      };
      const res = await w.text("/interchange/imports", readableGraph());
      expect(res.status, state).toBe(500);
      expect(w.writes(), state).toBe(before);
      // and the same request succeeds afterwards
      const again = await w.text("/interchange/imports", readableGraph());
      expect(again.status, state + JSON.stringify(again.body).slice(0, 300)).toBe(201);
    }
  });

  it("an op #6 refuses is listed in `ops` as invalid with its located diagnostic", async () => {
    const w = await workspace("initialized");
    const snap = JSON.parse(await (await w.call("/interchange/snapshot?deterministic=1")).text());
    const text = `egdl 1.0 patch profile=full\nformat-version 1.0\nnamespace ${snap.namespace}\ngenerator explorer "0.1.0" schema-level "0007"\nbase ${snap.revision.seq} ${snap.revision.revisionId}\nfeatures\nrequires\n\nop blank: add node $x question "   "\n`;
    const res = await w.text("/interchange/validate?preview=1", text);
    expect(res.body.status, JSON.stringify(res.body).slice(0, 400)).toBe("invalid");
    expect(res.body.ops).toHaveLength(1);
    expect(res.body.ops[0]).toMatchObject({ opId: "blank", kind: "add_node", state: "invalid" });
    expect(res.body.ops[0].diagnostics[0]).toMatchObject({ code: "INVALID_PATCH", opId: "blank" });
    expect(res.body.ops[0].diagnostics[0].location?.line).toBeGreaterThan(0);
  });

  it("the digest binds the submitted text: a comment-only change is PREVIEW_STALE, and the confirmed text is the one stored", async () => {
    for (const state of ["initialized", "no history"] as State[]) {
      const w = await workspace(state);
      const a = `${readableGraph()}# first reading\n`;
      const b = `${readableGraph()}# second reading\n`;
      const pa = await w.text("/interchange/validate?preview=1", a);
      const pb = await w.text("/interchange/validate?preview=1", b);
      expect(pa.body.previewDigest, state).toBeDefined();
      expect(pb.body.previewDigest, state).not.toBe(pa.body.previewDigest);
      expect(pa.body.candidateDigest, state).toBe(pb.body.candidateDigest);
      const before = w.writes();
      const stale = await w.text(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(pa.body.previewDigest)}`, b);
      expect(stale.status, state).toBe(409);
      expect(stale.body.code).toBe("PREVIEW_STALE");
      expect(w.writes(), state).toBe(before);
      const ok = await w.text(`/interchange/imports?expectedPreviewDigest=${encodeURIComponent(pa.body.previewDigest)}`, a);
      expect(ok.status, state).toBe(201);
      const stored = (w.shim.sqlite.prepare(`SELECT content FROM sources WHERE kind = 'interchange'`).all() as Array<{ content: string }>).map((r) => r.content);
      expect(stored.some((c) => c.includes("first reading")), state).toBe(true);
      expect(stored.some((c) => c.includes("second reading")), state).toBe(false);
    }
  });

  it("another request initializing the workspace first is a retryable 409, not an id clash, and the import writes nothing", async () => {
    const w = await workspace("no history");
    const other = new SqlGraphRepository(new D1SqlDatabase(w.shim.asD1Database()));
    w.shim.beforeBatch = async () => {
      w.shim.beforeBatch = undefined;
      await other.getHead(); // the winner writes the baseline
      await new SqlNamespaceStore(new D1SqlDatabase(w.shim.asD1Database())).getOrCreateNamespace();
    };
    const lost = await w.text("/interchange/imports", readableGraph());
    expect(lost.status, JSON.stringify(lost.body).slice(0, 300)).toBe(409);
    expect(w.rows("proposals")).toBe(0);
    expect(w.rows("interchange_jobs")).toBe(0);
    const retried = await w.text("/interchange/imports", readableGraph());
    expect(retried.status, JSON.stringify(retried.body).slice(0, 300)).toBe(201);
  });

  const firstImports: Array<[string, string]> = [
    ["readable graph", `egdl 1.0 graph profile=readable\n\nnode n question "Fine"\n`],
    ["readable patch with a source", `egdl 1.0 patch profile=readable\nnamespace ${NS}\nbase 0 unknown\n\nsource s text external "n.txt"\n  text "hello"\n\nop a: add node $n question "Fine"\nop b: attach $n after a source s anchor none\n`],
  ];
  for (const [name, doc] of firstImports)
  for (const state of ["no history", "baseline only, no namespace", "history, no namespace"] as State[]) {
    it(`${state}, ${name}: retrying the first import replays under its key and deduplicates without one`, async () => {
      const w = await workspace(state);
      const post = (extra: Record<string, string> = {}) =>
        w.call("/interchange/imports", { method: "POST", headers: { "content-type": "text/x-egdl; charset=utf-8", ...extra }, body: doc }).then(async (r) => ({ status: r.status, replayed: r.headers.get("idempotency-replayed") === "true", body: (await r.json()) as any }));
      const first = await post({ "idempotency-key": "first-import-1" });
      expect(first.status, JSON.stringify(first.body).slice(0, 300)).toBe(201);
      const proposals = w.rows("proposals");
      const addsAfterFirst = (w.shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM proposal_operations WHERE kind = 'add_node'`).get() as { n: number }).n;
      const replay = await post({ "idempotency-key": "first-import-1" });
      expect(replay.status, JSON.stringify(replay.body).slice(0, 300)).toBeLessThan(300);
      expect(replay.replayed).toBe(true);
      expect(replay.body.proposal.id).toBe(first.body.proposal.id);
      expect(replay.body.job.artifactDigest).toBe(first.body.job.artifactDigest);
      expect(w.rows("proposals")).toBe(proposals);
      // without a key the same text must not stack a second pending add of the same node
      const again = await post();
      expect(again.status, JSON.stringify(again.body).slice(0, 300)).toBeLessThan(300);
      expect(again.body.job.status).toBe("no_change");
      expect(again.body.diagnostics.map((d: any) => d.code)).toContain("ALREADY_PENDING");
      expect((w.shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM proposal_operations WHERE kind = 'add_node'`).get() as { n: number }).n).toBe(addsAfterFirst);
    });
  }
});
