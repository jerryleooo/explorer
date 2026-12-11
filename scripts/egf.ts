/**
 * `egf` — portable Explorer Graph Format CLI (spec §7.6). Local files only: it never opens a network connection.
 *
 *   pnpm egf validate <file | archive.egf.zip | archive directory>
 *   pnpm egf export snapshot --db <sqlite file> [--workspace default] [--revision n|head] [--root id[,id]] [--depth d]
 *                            [--domain d] [--layout] [--deterministic] [-o <path>]
 *   pnpm egf export archive --db <sqlite file> [--workspace default] [--deterministic] -o <archive.egf.zip | new directory>
 *   pnpm egf restore <archive.egf.zip | archive directory> --db <sqlite file> [--workspace default]
 *                    --confirm restore-into-empty-workspace [--idempotency-key <key>]
 *   pnpm egf import <snapshot|patch|legacy v1 file | archive> --db <sqlite file> [--workspace default] [--ignore-layout] [--dry-run]
 *                   [--rebase-to-current-head] [--idempotency-key <key>]
 *   pnpm egf cleanup --db <sqlite file>
 *   pnpm egf schemas
 */
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { ValidationError } from "../src/domain/repository";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { cleanupExpiredJobs, restoreArchive } from "../src/interchange/archive/restore";
import { validateArchiveFiles } from "../src/interchange/archive/validate";
import { encodeZip, readZip } from "../src/interchange/archive/zip";
import { exportSnapshotText, parseSnapshotQuery } from "../src/interchange/export";
import { ImportRejectedError, importArtifact, previewImport } from "../src/interchange/importer";
import { generateJsonSchemas } from "../src/interchange/jsonSchema";
import { CLI_LIMITS } from "../src/interchange/limits";
import { EGF_VERSION } from "../src/interchange/schema";
import { describeValidation, validateArtifact } from "../src/interchange/validate";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { readArchiveDir, writeArchiveDir } from "./lib/archiveDir";
import { FileSqliteDatabase } from "./lib/nodeSqliteDb";

interface Parsed {
  positional: string[];
  flags: Map<string, string[]>;
}

const BOOLEAN_FLAGS = new Set(["layout", "deterministic", "help", "json", "ignore-layout", "rebase-to-current-head", "dry-run"]);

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
  egf validate <file | archive.egf.zip | archive directory> [--json]
  egf export snapshot --db <sqlite file> [--workspace <id>] [--revision <n|head>] [--root <id>] [--depth <0-5>]
                      [--domain <name>] [--layout] [--deterministic] [-o <path>]
  egf export archive --db <sqlite file> [--workspace <id>] [--deterministic] [--features <a,b>] -o <archive.egf.zip | new directory>
  egf restore <archive.egf.zip | archive directory> --db <sqlite file> [--workspace <id>] --confirm restore-into-empty-workspace
              [--idempotency-key <key>]
  egf import <snapshot|patch|legacy v1 file | archive .egf.zip or dir> --db <sqlite file> [--workspace <id>] [--ignore-layout] [--rebase-to-current-head] [--dry-run]
             [--idempotency-key <key>]   (creates ONE draft proposal for review; accepts nothing)
  egf cleanup --db <sqlite file>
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
      if (!file || !existsSync(file)) throw new ValidationError("validate needs an existing file or directory");
      const isDir = lstatSync(file).isDirectory();
      const bytes = isDir ? null : new Uint8Array(readFileSync(file));
      if (isDir || (bytes && bytes[0] === 0x50 && bytes[1] === 0x4b)) {
        const read = isDir ? readArchiveDir(file, CLI_LIMITS) : readZip(bytes!, CLI_LIMITS);
        const result = read.files
          ? await validateArchiveFiles(read.files, { limits: CLI_LIMITS })
          : { valid: false, level: "structural" as const, deferred: [] as string[], counts: {}, diagnostics: read.diagnostics, manifest: undefined };
        if (flag("json")) {
          console.log(JSON.stringify({ valid: result.valid, kind: "archive-manifest", level: result.level, deferred: result.deferred, namespace: result.manifest?.namespace ?? null, head: result.manifest?.head ?? null, manifestDigest: result.manifest?.manifestDigest ?? null, counts: result.counts, diagnostics: result.diagnostics }, null, 2));
        } else {
          console.log(`${result.valid ? "valid" : "INVALID"}  kind=archive-manifest  version=${result.manifest?.formatVersion ?? "-"}  level=${result.level} (not yet checked: ${result.deferred.join(", ") || "-"})`);
          console.log(`counts: ${JSON.stringify(result.counts)}`);
          for (const d of result.diagnostics) console.log(`${d.severity.toUpperCase()} ${d.code} ${d.path || "/"} ${d.message}`);
        }
        return result.valid ? 0 : 1;
      }
      const result = await validateArtifact(bytes!, { limits: CLI_LIMITS });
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
    if (command === "export" && sub === "archive") {
      const dbPath = flag("db");
      if (!dbPath || !existsSync(dbPath)) throw new ValidationError("--db must name an existing SQLite file (run `pnpm db:migrate:local` first)");
      const output = flag("output");
      if (!output) throw new ValidationError("export archive needs -o <archive.egf.zip | new directory>");
      const db = new FileSqliteDatabase(dbPath);
      try {
        const workspaceId = flag("workspace") ?? "default";
        const { files, manifest } = await exportArchiveFiles(
          { db, workspaceId, repo: new SqlGraphRepository(db, { workspaceId }), namespaces: new SqlNamespaceStore(db, workspaceId), limits: CLI_LIMITS },
          { deterministic: flags.has("deterministic"), ...(flag("features") !== undefined ? { features: flag("features")!.split(",").filter(Boolean) } : {}) },
        );
        if (output.endsWith(".zip")) writeFileSync(output, encodeZip(files, CLI_LIMITS));
        else writeArchiveDir(output, files);
        console.error("warning: this archive contains the full text of every source, all drafts and review history; anyone with the file can read it. It contains no passwords or API keys.");
        console.error(`wrote ${output} (head r${manifest.head.seq}, ${manifest.counts.nodes} nodes, ${manifest.counts.sources} sources, manifestDigest ${manifest.manifestDigest})`);
      } finally {
        db.close();
      }
      return 0;
    }
    if (command === "restore") {
      const file = sub;
      if (!file || !existsSync(file)) throw new ValidationError("restore needs an existing archive (.egf.zip or directory)");
      const dbPath = flag("db");
      if (!dbPath || !existsSync(dbPath)) throw new ValidationError("--db must name an existing, migrated SQLite file (run `pnpm db:migrate:local` first)");
      const isDir = lstatSync(file).isDirectory();
      const read = isDir ? readArchiveDir(file, CLI_LIMITS) : readZip(new Uint8Array(readFileSync(file)), CLI_LIMITS);
      if (!read.files) {
        for (const d of read.diagnostics) console.error(`${d.severity.toUpperCase()} ${d.code} ${d.path || "/"} ${d.message}`);
        return 1;
      }
      const db = new FileSqliteDatabase(dbPath);
      try {
        const workspaceId = flag("workspace") ?? "default";
        const result = await restoreArchive(
          { db, workspaceId, limits: CLI_LIMITS },
          { files: read.files, confirm: flag("confirm"), idempotencyKey: flag("idempotency-key") ?? `cli-${crypto.randomUUID()}` },
        );
        console.log(`${result.replayed ? "already restored" : "restored"}  workspace=${result.workspaceId}  head=r${result.head.seq}  contentDigest=${result.contentDigest}`);
        console.log(`counts: ${JSON.stringify(result.counts)}`);
      } finally {
        db.close();
      }
      return 0;
    }
    if (command === "import") {
      const file = sub;
      if (!file || !existsSync(file)) throw new ValidationError("import needs an existing Snapshot, Patch, legacy v1 export or archive");
      const dbPath = flag("db");
      if (!dbPath || !existsSync(dbPath)) throw new ValidationError("--db must name an existing, migrated SQLite file (run `pnpm db:migrate:local` first)");
      const layout = flags.has("ignore-layout") ? "ignore" : "keep";
      const isDir = lstatSync(file).isDirectory();
      const bytes = isDir ? null : new Uint8Array(readFileSync(file));
      const isZip = bytes !== null && bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b;
      let input: { body?: Uint8Array; archive?: Map<string, Uint8Array> };
      if (isDir || isZip) {
        const read = isDir ? readArchiveDir(file, CLI_LIMITS) : readZip(bytes!, CLI_LIMITS);
        if (!read.files) {
          for (const d of read.diagnostics) console.error(`${d.severity.toUpperCase()} ${d.code} ${d.path || "/"} ${d.message}`);
          return 1;
        }
        input = { archive: read.files };
      } else {
        input = { body: bytes! };
      }
      const db = new FileSqliteDatabase(dbPath);
      try {
        const workspaceId = flag("workspace") ?? "default";
        const deps = { db, workspaceId, repo: new SqlGraphRepository(db, { workspaceId }), namespaces: new SqlNamespaceStore(db, workspaceId), limits: CLI_LIMITS };
        if (flags.has("dry-run")) {
          const preview = await previewImport(deps, { ...input, layout, rebaseToCurrentHead: flags.has("rebase-to-current-head") });
          console.log(JSON.stringify(preview, null, 2));
          return preview.valid ? 0 : 1;
        }
        const result = await importArtifact(deps, { ...input, layout, rebaseToCurrentHead: flags.has("rebase-to-current-head"), idempotencyKey: flag("idempotency-key") ?? `cli-${crypto.randomUUID()}` });
        console.log(`${result.job.status}  proposal=${result.proposal.id}  operations=${result.counts.operations}  newSources=${result.counts.newSources}  digest=${result.job.artifactDigest}`);
        for (const d of result.diagnostics) console.error(`${d.severity.toUpperCase()} ${d.code} ${d.path || "/"} ${d.message}`);
        console.error(`nothing was accepted: review the proposal at ${result.reviewPath}`);
      } catch (error) {
        if (error instanceof ImportRejectedError) {
          for (const d of error.diagnostics) console.error(`${d.severity.toUpperCase()} ${d.code} ${d.path || "/"} ${d.message}`);
          console.error("rejected; nothing was written");
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
      return 0;
    }
    if (command === "cleanup") {
      const dbPath = flag("db");
      if (!dbPath || !existsSync(dbPath)) throw new ValidationError("--db must name an existing SQLite file");
      const db = new FileSqliteDatabase(dbPath);
      try {
        const summary = await cleanupExpiredJobs({ db, workspaceId: flag("workspace") ?? "default" }, { max: 1000 });
        console.log(`cleaned ${summary.cleaned.length} expired restore job(s)${summary.skipped.length ? `, ${summary.skipped.length} could not be finished (run again)` : ""}`);
      } finally {
        db.close();
      }
      return 0;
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
        const { snapshot, text } = await exportSnapshotText({ repo, namespaces: new SqlNamespaceStore(db, workspaceId), limits: CLI_LIMITS }, params);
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
