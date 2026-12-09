/**
 * `egf` — portable Explorer Graph Format CLI (spec §7.6). Local files only: it never opens a network connection.
 *
 *   pnpm egf validate <file>
 *   pnpm egf export snapshot --db <sqlite file> [--workspace default] [--revision n|head] [--root id[,id]] [--depth d]
 *                            [--domain d] [--layout] [--deterministic] [-o <path>]
 *   pnpm egf schemas
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ValidationError } from "../src/domain/repository";
import { prettyCanonical } from "../src/interchange/canonical";
import { exportSnapshot, parseSnapshotQuery } from "../src/interchange/export";
import { generateJsonSchemas } from "../src/interchange/jsonSchema";
import { CLI_LIMITS } from "../src/interchange/limits";
import { EGF_VERSION } from "../src/interchange/schema";
import { describeValidation, validateArtifact } from "../src/interchange/validate";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { FileSqliteDatabase } from "./lib/nodeSqliteDb";

interface Parsed {
  positional: string[];
  flags: Map<string, string[]>;
}

const BOOLEAN_FLAGS = new Set(["layout", "deterministic", "help", "json"]);

function parseArgs(args: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-o") {
      flags.set("output", [args[++i] ?? ""]);
    } else if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const value = BOOLEAN_FLAGS.has(name) ? "1" : args[++i];
      if (value === undefined) throw new ValidationError(`--${name} needs a value`);
      flags.set(name, [...(flags.get(name) ?? []), value]);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const USAGE = `usage:
  egf validate <file> [--json]
  egf export snapshot --db <sqlite file> [--workspace <id>] [--revision <n|head>] [--root <id>] [--depth <0-5>]
                      [--domain <name>] [--layout] [--deterministic] [-o <path>]
  egf schemas`;

export async function main(args: string[]): Promise<number> {
  const { positional, flags } = parseArgs(args);
  const flag = (name: string) => flags.get(name)?.[0];
  const [command, sub] = positional;
  try {
    if (command === "schemas") {
      console.log(`EGF ${EGF_VERSION}`);
      for (const path of Object.keys(generateJsonSchemas())) console.log(path);
      return 0;
    }
    if (command === "validate") {
      const file = sub;
      if (!file || !existsSync(file)) throw new ValidationError("validate needs an existing file");
      const result = await validateArtifact(new Uint8Array(readFileSync(file)), { limits: CLI_LIMITS });
      const description = describeValidation(result, CLI_LIMITS);
      if (flag("json")) console.log(JSON.stringify(description, null, 2));
      else {
        console.log(`${description.valid ? "valid" : "INVALID"}  kind=${description.kind ?? "-"}  version=${description.formatVersion ?? "-"}`);
        console.log(`counts: ${JSON.stringify(description.counts)}`);
        for (const d of description.diagnostics) console.log(`${d.severity.toUpperCase()} ${d.code} ${d.path || "/"} ${d.message}`);
        for (const l of description.lossReport) console.log(`LOSS ${l.code} ${l.message}`);
      }
      return description.valid ? 0 : 1;
    }
    if (command === "export" && sub === "snapshot") {
      const dbPath = flag("db");
      if (!dbPath || !existsSync(dbPath)) throw new ValidationError("--db must name an existing SQLite file (run `pnpm db:migrate:local` first)");
      const params = parseSnapshotQuery(
        (name) => flag(name === "edgeType" ? "edge-type" : name),
        (name) => flags.get(name === "edgeType" ? "edge-type" : name) ?? [],
      );
      const db = new FileSqliteDatabase(dbPath);
      try {
        const workspaceId = flag("workspace") ?? "default";
        const repo = new SqlGraphRepository(db, { workspaceId });
        const snapshot = await exportSnapshot({ repo, namespaces: new SqlNamespaceStore(db, workspaceId) }, params);
        const text = prettyCanonical(snapshot);
        const output = flag("output");
        if (output) {
          writeFileSync(output, text);
          console.error(`wrote ${output} (revision ${snapshot.revision.seq}, ${snapshot.nodes.length} nodes, ${snapshot.edges.length} edges)`);
        } else process.stdout.write(text);
      } finally {
        db.close();
      }
      return 0;
    }
    console.error(USAGE);
    return 2;
  } catch (error) {
    console.error(`egf: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof ValidationError ? 2 : 1;
  }
}
