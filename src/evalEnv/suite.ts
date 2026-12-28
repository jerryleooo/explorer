import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { caseSchema, seedSchema, suiteSchema, type EvalCaseV1, type SeedV1, type SuiteV1 } from "./caseSchema";
import { candidateSchema, type Candidate } from "./candidate";
import { digestOf, sha256 } from "./digest";
import { z } from "zod";

const RETRIEVAL_SEED_BUILDER = resolve(import.meta.dirname, "../../tests/fixtures/retrievalFixture.ts");

export const DEFAULT_SUITE_ROOT = resolve(import.meta.dirname, "..", "..", "evals", "graph-agent", "v1");

export const goldenSchema = z
  .object({
    schema: z.literal("explorer-graph-golden/v1"),
    oracle: candidateSchema,
    oracleAlt: candidateSchema.optional(),
    /** A deliberately invalid first attempt (bounded-repair case). The oracle repairs to `oracle` after diagnostics. */
    firstAttempt: z.unknown().optional(),
  })
  .strict();
export type Golden = z.infer<typeof goldenSchema>;

export interface LoadedSource {
  ref: string;
  kind: EvalCaseV1["sources"][number]["kind"];
  origin: EvalCaseV1["sources"][number]["origin"];
  name: string;
  role: "task" | "existing";
  content: string;
  contentDigest: string;
}

export interface LoadedCase {
  case: EvalCaseV1;
  seed: SeedV1;
  sources: LoadedSource[];
  golden: Golden | null;
  /** SHA-256 of canonical JSON of the case file plus the digests of its seed and source files (§4.5). */
  digest: string;
  /** Opaque, `SAFE_KEY`-conformant key (§7.1): `<case id>-v<version>` for dev cases. */
  key: string;
}

export interface LoadedSuite {
  root: string;
  suite: SuiteV1;
  cases: LoadedCase[];
}

export class SuiteLoadError extends Error {}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new SuiteLoadError(`cannot read ${path}: ${(error as Error).message}`);
  }
}

export function caseKey(c: Pick<EvalCaseV1, "id" | "version">): string {
  return `${c.id}-v${c.version}`;
}

export function loadCase(root: string, file: string): LoadedCase {
  const raw = readJson(join(root, "cases", file));
  const parsed = caseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SuiteLoadError(`cases/${file}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const c = parsed.data;
  const seedPath = join(root, "seeds", `${c.initial.seed.ref}.json`);
  const seedRaw = readFileSync(seedPath, "utf8");
  const seedParsed = seedSchema.safeParse(JSON.parse(seedRaw));
  if (!seedParsed.success) throw new SuiteLoadError(`seeds/${c.initial.seed.ref}.json: ${seedParsed.error.issues.map((i) => i.message).join("; ")}`);
  const sources: LoadedSource[] = c.sources.map((s) => {
    const content = readFileSync(join(root, "sources", s.file), "utf8");
    return { ref: s.ref, kind: s.kind, origin: s.origin, name: s.name, role: s.role ?? "task", content, contentDigest: sha256(content) };
  });
  const goldenPath = join(root, "golden", `${c.id}.json`);
  let golden: Golden | null = null;
  let goldenDigest: string | null = null;
  if (existsSync(goldenPath)) {
    const goldenRaw = readJson(goldenPath);
    const g = goldenSchema.safeParse(goldenRaw);
    if (!g.success) throw new SuiteLoadError(`golden/${c.id}.json: ${g.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    golden = g.data;
    goldenDigest = digestOf(goldenRaw);
  }
  // Golden patches are scripted-agent inputs, not part of the case contract: they are not in the case digest.
  void goldenDigest;
  const digest = digestOf({ case: c, seed: sha256(seedRaw), ...(c.initial.seed.ref === "retrieval-distant" ? { seedBuilder: sha256(readFileSync(RETRIEVAL_SEED_BUILDER, "utf8")) } : {}), sources: sources.map((s) => ({ ref: s.ref, digest: s.contentDigest })) });
  return { case: c, seed: seedParsed.data, sources, golden, digest, key: caseKey(c) };
}

export function loadSuite(root: string = DEFAULT_SUITE_ROOT): LoadedSuite {
  const suiteRaw = readJson(join(root, "suite.json"));
  const parsed = suiteSchema.safeParse(suiteRaw);
  if (!parsed.success) throw new SuiteLoadError(`suite.json: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const files = readdirSync(join(root, "cases")).filter((f) => f.endsWith(".json")).sort();
  return { root, suite: parsed.data, cases: files.map((f) => loadCase(root, f)) };
}

export type { Candidate };
