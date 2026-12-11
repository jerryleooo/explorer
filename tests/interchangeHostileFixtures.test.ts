/**
 * The hostile archive fixture set on disk (spec §12.3 P3): `tests/fixtures/hostile/*.egf.zip`. Each file must be refused with the
 * listed code over the real restore route, and the database must be byte-for-byte unchanged afterwards.
 * Regenerate with `HOSTILE_UPDATE=1 pnpm vitest run tests/interchangeHostileFixtures.test.ts` (the bytes differ each time because the seeded graph has fresh ids and times; the committed files are the reference, and the test checks their behaviour, not their bytes).
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "fflate";
import { describe, expect, it } from "vitest";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { writeZip } from "../src/interchange/archive/zip";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphF } from "./fixtures/graphF";
import { buildZip } from "./fixtures/zipBuilder";

const DIR = join(__dirname, "fixtures", "hostile");
const enc = new TextEncoder();
const dec = new TextDecoder();
const app = createApp(async (_c, next) => next());

/** name → [HTTP status, code] expected from `POST /api/interchange/restores`. */
const EXPECTED: Record<string, [number, string]> = {
  "path-traversal": [422, "UNSAFE_PATH"],
  "absolute-path": [422, "UNSAFE_PATH"],
  "symlink-entry": [422, "UNSAFE_PATH"],
  "duplicate-entry-case-folded": [422, "UNSAFE_PATH"],
  "hidden-data-between-entries": [422, "UNSAFE_PATH"],
  "lying-local-header": [422, "UNSAFE_PATH"],
  "decompression-bomb": [413, "LIMIT_EXCEEDED"],
  "unexpected-entry": [422, "UNEXPECTED_ENTRY"],
  "tampered-entry": [422, "DIGEST_MISMATCH"],
  "tampered-manifest-digest": [422, "DIGEST_MISMATCH"],
};

async function build(): Promise<Record<string, Uint8Array>> {
  const shim = new D1Shim();
  const db = new D1SqlDatabase(shim.asD1Database());
  const repo = new SqlGraphRepository(db);
  await seedGraphF(repo);
  const { files } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
  const one = (name: string, extra: Record<string, unknown> = {}) => buildZip([{ name, data: enc.encode("{}"), ...extra }]);
  const zeros = new Uint8Array(40 * 1024 * 1024);

  const tampered = new Map(files);
  const nodes = dec.decode(tampered.get("graph/nodes.jsonl")!);
  tampered.set("graph/nodes.jsonl", enc.encode(nodes.replace(/"title":"/, '"title":"X')));
  const badManifest = new Map(files);
  badManifest.set("manifest.json", enc.encode(dec.decode(files.get("manifest.json")!).replace(/"contentDigest": ?"sha256:[0-9a-f]{3}/, '"contentDigest":"sha256:000')));
  const extra = new Map(files);
  extra.set("graph/other.jsonl", enc.encode(""));

  return {
    "path-traversal": one("../evil.txt"),
    "absolute-path": one("/etc/passwd"),
    "symlink-entry": one("manifest.json", { madeBy: (3 << 8) | 20, external: (0o120777 << 16) >>> 0 }),
    "duplicate-entry-case-folded": buildZip([
      { name: "manifest.json", data: enc.encode("{}") },
      { name: "MANIFEST.json", data: enc.encode("{}") },
    ]),
    "hidden-data-between-entries": buildZip([
      { name: "manifest.json", data: enc.encode("{}"), gapAfter: enc.encode("HIDDEN PAYLOAD") },
      { name: "audit/events.jsonl", data: enc.encode("") },
    ]),
    "lying-local-header": one("manifest.json", { localName: "audit/events.jsonl" }),
    "decompression-bomb": buildZip([{ name: "graph/nodes.jsonl", data: zeros, rawCompressed: deflateSync(zeros, { level: 9 }), centralUsize: 10, localUsize: 10 }]),
    "unexpected-entry": writeZip(extra),
    "tampered-entry": writeZip(tampered),
    "tampered-manifest-digest": writeZip(badManifest),
  };
}

const dump = (shim: D1Shim) =>
  JSON.stringify(["nodes", "edges", "sources", "graph_revisions", "graph_cursors", "proposals", "proposal_operations", "workspaces", "interchange_jobs"].map((t) => shim.sqlite.prepare(`SELECT * FROM ${t}`).all()));

describe("AC3 — hostile archive fixtures (spec §12.3 P3)", () => {
  if (process.env.HOSTILE_UPDATE === "1") {
    it("writes the fixture files", async () => {
      mkdirSync(DIR, { recursive: true });
      for (const [name, bytes] of Object.entries(await build())) writeFileSync(join(DIR, `${name}.egf.zip`), bytes);
    });
  }

  it("has exactly the files this test knows", () => {
    expect(readdirSync(DIR).filter((f) => f.endsWith(".egf.zip")).sort()).toEqual(Object.keys(EXPECTED).map((n) => `${n}.egf.zip`).sort());
  });

  it.each(Object.entries(EXPECTED))("%s is refused with its code and writes nothing", async (name, [status, code]) => {
    const shim = new D1Shim();
    const env = { DB: shim.asD1Database() } as unknown as Env;
    const before = dump(shim);
    const res = await app.request(
      "http://localhost/api/interchange/restores?confirm=restore-into-empty-workspace",
      { method: "POST", headers: { "content-type": "application/zip", "idempotency-key": `hostile-${name}` }, body: readFileSync(join(DIR, `${name}.egf.zip`)) },
      env,
    );
    const body = (await res.json()) as { code?: string; errors?: Array<{ code: string }> };
    expect([res.status, body.code]).toEqual([status, code]);
    expect(dump(shim)).toBe(before);
  });
});
