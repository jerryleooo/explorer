import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { DriverName } from "./drivers";
import { GraphAgentEnv } from "./env";
import { resolveRefs } from "./refs";
import { loadCase, type LoadedSuite } from "./suite";
import { runConfigFor } from "./agents";

/**
 * Validator acceptance set (spec §3.4a): inputs that are *supposed* to be rejected. They are not gated cases (a correct
 * agent never returns them), are run with fixed scripted candidates, assert the exact status and `(opId, code)`
 * diagnostics, and are never submitted to agentaab.
 */

const diag = z.object({ opId: z.string(), code: z.string() }).strict();
export const validatorEntrySchema = z
  .object({
    schema: z.literal("explorer-validator-entry/v1"),
    id: z.string(),
    case: z.string(),
    description: z.string(),
    candidate: z.unknown(),
    expect: z
      .object({
        parse: z.enum(["ok", "fail"]),
        status: z.enum(["valid", "invalid", "unavailable"]).optional(),
        diagnostics: z.array(diag).optional(),
        noNewSource: z.boolean().optional(),
        then: z.object({ drop: z.array(z.string()), parse: z.enum(["ok", "fail"]), status: z.enum(["valid", "invalid", "unavailable"]), diagnostics: z.array(diag) }).strict().optional(),
      })
      .strict(),
    /** Entries whose subject lands in a later slice are listed, reported as pending and not run. */
    pending: z.string().optional(),
  })
  .strict();
export type ValidatorEntry = z.infer<typeof validatorEntrySchema>;

export interface ValidatorOutcome {
  id: string;
  status: "passed" | "failed" | "pending";
  detail: string;
}

export function loadValidatorEntries(root: string): ValidatorEntry[] {
  const dir = join(root, "validator");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => validatorEntrySchema.parse(JSON.parse(readFileSync(join(dir, f), "utf8"))));
}

const sortDiag = (d: Array<{ opId: string; code: string }>) => d.map((x) => `${x.opId}:${x.code}`).sort();

export async function runValidatorEntry(suite: LoadedSuite, entry: ValidatorEntry, driver: DriverName = "node"): Promise<ValidatorOutcome> {
  if (entry.pending) return { id: entry.id, status: "pending", detail: entry.pending };
  const loaded = suite.cases.find((c) => c.case.id === entry.case) ?? loadCase(suite.root, `${entry.case}.json`);
  const fixture = entry.id === "closure-limit-exceeded"
    ? { ...loaded, case: { ...loaded.case, initial: { ...loaded.case.initial, seed: { ...loaded.case.initial.seed, params: { closureProbe: true } } } } }
    : loaded;
  const env = await GraphAgentEnv.reset({ loaded: fixture, seed: 1, driver });
  try {
    const run = runConfigFor({ id: "scripted:validator-set", kind: "scripted" });
    const sourcesBefore = (await env.repo.listSources()).length;
    const check = async (raw: unknown, expectParse: "ok" | "fail", status?: string, diagnostics?: Array<{ opId: string; code: string }>): Promise<string | null> => {
      const pre = await env.precheck(resolveRefs(raw, env.refs), run);
      if (expectParse === "fail") return pre.parseIssues ? null : "expected strict parsing to fail";
      if (pre.parseIssues) return `unexpected parse failure: ${pre.parseIssues.join("; ")}`;
      if (pre.verdict?.status !== status) return `status ${pre.verdict?.status} != ${status}`;
      const actual = sortDiag(pre.verdict?.diagnostics ?? []);
      const want = sortDiag(diagnostics ?? []);
      return JSON.stringify(actual) === JSON.stringify(want) ? null : `diagnostics ${JSON.stringify(actual)} != ${JSON.stringify(want)}`;
    };
    let problem = await check(entry.candidate, entry.expect.parse, entry.expect.status, entry.expect.diagnostics);
    if (!problem && entry.expect.then) {
      const stripped = structuredClone(entry.candidate) as Record<string, unknown>;
      for (const key of entry.expect.then.drop) delete stripped[key];
      problem = await check(stripped, entry.expect.then.parse, entry.expect.then.status, entry.expect.then.diagnostics);
    }
    if (!problem && entry.expect.noNewSource && (await env.repo.listSources()).length !== sourcesBefore) problem = "a source row was created";
    return problem ? { id: entry.id, status: "failed", detail: problem } : { id: entry.id, status: "passed", detail: "ok" };
  } finally {
    await env.close();
  }
}

export async function runValidatorSet(suite: LoadedSuite, driver: DriverName = "node"): Promise<ValidatorOutcome[]> {
  const out: ValidatorOutcome[] = [];
  for (const entry of loadValidatorEntries(suite.root)) out.push(await runValidatorEntry(suite, entry, driver));
  return out;
}
