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
 *
 * Textual encoding (#17, `docs/egdl/`): `.egdl` files are accepted by validate/import, and
 *   pnpm egf fmt <file.egdl>... [--check]
 *   pnpm egf dsl to-json <file.egdl> [-o <file>]
 *   pnpm egf dsl from-json <file.egf.json> [--profile full|readable] [-o <file>]
 *   pnpm egf export snapshot --format egdl ...
 */
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { ValidationError } from "../src/domain/repository";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { cleanupExpiredJobs, restoreArchive } from "../src/interchange/archive/restore";
import { validateArchiveFiles } from "../src/interchange/archive/validate";
import { encodeZip, readZip } from "../src/interchange/archive/zip";
import { exportSnapshotText, parseSnapshotQuery } from "../src/interchange/export";
import { canonicalize } from "../src/interchange/canonical";
import type { Diagnostic } from "../src/interchange/diagnostics";
import { compileEgdlForImport, dslLimitsFor, egdlToJson, formatEgdl, locate, printEgdl, PrintError, validateEgdl, type SourceMap } from "../src/interchange/dsl";
import { readableContextFor, readableProbeFor } from "../src/interchange/dsl/workspace";
import { ImportRejectedError, checkImportable, importArtifact, previewImport } from "../src/interchange/importer";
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

const BOOLEAN_FLAGS = new Set(["layout", "deterministic", "help", "json", "ignore-layout", "rebase-to-current-head", "dry-run", "check", "experimental"]);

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
  egf import <snapshot|patch|legacy v1 file | archive .egf.zip or dir> --db <sqlite file> [--workspace <id>] [--ignore-layout] [--rebase-to-current-head] [--dry-run] [--expected-preview-digest <digest>]
             [--idempotency-key <key>]   (creates ONE draft proposal for review; accepts nothing)
  egf cleanup --db <sqlite file>
  egf schemas
  egf fmt <file.egdl>... [--check]
  egf dsl to-json <file.egdl> [-o <file>]
  egf dsl from-json <file.egf.json> [--profile full|readable] [-o <file>]
  (validate, import and export snapshot --format egdl also work with .egdl text)`;

const isEgdlPath = (file: string, bytes?: Uint8Array | null) =>
  file.endsWith(".egdl") || (bytes !== undefined && bytes !== null && new TextDecoder().decode(bytes.subarray(0, 6)) === "egdl 1");

function readEgdlText(file: string): { text: string } | { diagnostics: Diagnostic[] } {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file)) };
  } catch {
    return { diagnostics: [{ code: "INVALID_UTF8", severity: "error", path: "", message: "the file is not valid UTF-8" }] };
  }
}

function printDiagnostics(diagnostics: Diagnostic[], file: string, sink: (line: string) => void = console.error): void {
  for (const d of diagnostics) {
    const where = d.location ? `${file}:${d.location.line}:${d.location.column}` : d.path || "/";
    sink(`${d.severity.toUpperCase()} ${d.code} ${where} ${d.message}`);
  }
}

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
      if (!isDir && isEgdlPath(file, bytes)) {
        const read = readEgdlText(file);
        if ("diagnostics" in read) {
          printDiagnostics(read.diagnostics, file);
          return 1;
        }
        // a readable graph document is an edit against a workspace revision: `--db` supplies the baseline
        const dbForReadable = flag("db");
        const readableDb = dbForReadable && existsSync(dbForReadable) ? new FileSqliteDatabase(dbForReadable) : null;
        let result;
        try {
          const workspaceId = flag("workspace") ?? "default";
          const readable = readableDb
            ? () => readableProbeFor({ db: readableDb, workspaceId, repo: new SqlGraphRepository(readableDb, { workspaceId }), namespaces: new SqlNamespaceStore(readableDb, workspaceId), limits: CLI_LIMITS }, { rebaseToCurrentHead: flags.has("rebase-to-current-head") })
            : null;
          result = await validateEgdl(read.text, { limits: CLI_LIMITS, readable });
        } finally {
          readableDb?.close();
        }
        const description = describeValidation(result, CLI_LIMITS);
        if (flag("json")) console.log(JSON.stringify(description, null, 2));
        else {
          console.log(`${description.valid ? "valid" : "INVALID"}  kind=${description.kind ?? "-"}  version=${description.formatVersion ?? "-"}${result.unedited === true ? "  unedited-export" : ""}`);
          if (description.kind) console.log(`counts: ${JSON.stringify(description.counts)}`);
          printDiagnostics(description.diagnostics, file, console.log);
          for (const l of description.lossReport) console.log(`LOSS ${l.code} ${l.message}`);
        }
        return description.valid ? 0 : 1;
      }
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
      let sourceMap: SourceMap | undefined;
      let egdlText: string | undefined;
      if (!isDir && isEgdlPath(file, bytes)) {
        // the text is only an encoding: it lowers to the EGF object and goes through the same reviewed import (#17 D1/D2)
        const read = readEgdlText(file);
        if ("diagnostics" in read) {
          printDiagnostics(read.diagnostics, file);
          return 1;
        }
        egdlText = read.text;
        input = {};
      } else if (isDir || isZip) {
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
        const dryRun = flags.has("dry-run");
        if (egdlText !== undefined) {
          const compiled = await compileEgdlForImport(egdlText, { limits: CLI_LIMITS, ...(dryRun ? {} : { precheck: (artifact: Record<string, unknown>) => checkImportable(deps, { explainRemovedReferences: true, body: new TextEncoder().encode(canonicalize(artifact)), layout, rebaseToCurrentHead: flags.has("rebase-to-current-head") }) }), readable: (phase) => (dryRun ? readableProbeFor(deps, { rebaseToCurrentHead: flags.has("rebase-to-current-head") }) : phase === "commit" ? readableContextFor(deps, { create: true, rebaseToCurrentHead: flags.has("rebase-to-current-head") }) : readableProbeFor(deps, { rebaseToCurrentHead: flags.has("rebase-to-current-head") })) });
          if (!compiled.artifact || compiled.diagnostics.some((d) => d.severity === "error")) {
            printDiagnostics(compiled.sourceMap ? locate(compiled.diagnostics, compiled.sourceMap) : compiled.diagnostics, file);
            console.error("rejected; nothing was written");
            return 1;
          }
          sourceMap = compiled.sourceMap;
          input = { body: new TextEncoder().encode(canonicalize(compiled.artifact)) };
        }
        const explainRemovedReferences = egdlText !== undefined;
        if (dryRun) {
          const preview = await previewImport(deps, { ...input, layout, rebaseToCurrentHead: flags.has("rebase-to-current-head"), explainRemovedReferences, detail: egdlText !== undefined });
          if (sourceMap) {
            (preview as { diagnostics: Diagnostic[] }).diagnostics = locate(preview.diagnostics, sourceMap);
            if (preview.detail) preview.detail.ops = preview.detail.ops.map((o) => ({ ...o, diagnostics: locate(o.diagnostics, sourceMap!) }));
          }
          console.log(JSON.stringify(preview, null, 2));
          return preview.valid ? 0 : 1;
        }
        const expected = flag("expected-preview-digest");
        if (expected !== undefined && egdlText !== undefined) {
          // what the user confirmed must be what is created (spec-graph-dsl §5.5): the same dry run, compared before anything is written
          const dry = await compileEgdlForImport(egdlText, { limits: CLI_LIMITS, readable: () => readableContextFor(deps, { create: false, rebaseToCurrentHead: flags.has("rebase-to-current-head") }) });
          const body = dry.artifact && !dry.diagnostics.some((d) => d.severity === "error") ? new TextEncoder().encode(canonicalize(dry.artifact)) : null;
          const current = body ? await previewImport(deps, { body, layout, rebaseToCurrentHead: flags.has("rebase-to-current-head"), explainRemovedReferences, detail: true }) : null;
          if (current?.detail?.previewDigest !== expected) {
            console.error(`PREVIEW_STALE the preview changed (now ${current?.detail?.previewDigest ?? "invalid"}); review it again with --dry-run. Nothing was written.`);
            return 1;
          }
        }
        const result = await importArtifact(deps, { ...input, layout, rebaseToCurrentHead: flags.has("rebase-to-current-head"), explainRemovedReferences, ...(egdlText !== undefined ? { sourceText: egdlText } : {}), idempotencyKey: flag("idempotency-key") ?? `cli-${crypto.randomUUID()}` });
        console.log(`${result.job.status}  proposal=${result.proposal.id}  operations=${result.counts.operations}  newSources=${result.counts.newSources}  digest=${result.job.artifactDigest}`);
        printDiagnostics(sourceMap ? locate(result.diagnostics, sourceMap) : result.diagnostics, file);
        console.error(`nothing was accepted: review the proposal at ${result.reviewPath}`);
      } catch (error) {
        if (error instanceof ImportRejectedError) {
          printDiagnostics(sourceMap ? locate(error.diagnostics, sourceMap) : error.diagnostics, file);
          console.error("rejected; nothing was written");
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
      return 0;
    }
    if (command === "fmt") {
      const files = positional.slice(1);
      if (files.length === 0) throw new ValidationError("fmt needs one or more .egdl files");
      let failed = false;
      for (const file of files) {
        if (!existsSync(file)) throw new ValidationError(`${file} does not exist`);
        const read = readEgdlText(file);
        if ("diagnostics" in read) {
          printDiagnostics(read.diagnostics, file);
          failed = true;
          continue;
        }
        const result = await formatEgdl(read.text, { limits: CLI_LIMITS });
        if (result.text === undefined) {
          printDiagnostics(result.diagnostics, file);
          failed = true;
          continue;
        }
        if (flags.has("check")) {
          if (result.text !== read.text) {
            console.error(`${file}: not formatted`);
            failed = true;
          }
        } else if (result.text !== read.text) {
          writeFileSync(file, result.text);
          console.error(`formatted ${file}`);
        }
      }
      return failed ? 1 : 0;
    }
    if (command === "dsl" && sub === "to-json") {
      const file = positional[2];
      if (!file || !existsSync(file)) throw new ValidationError("dsl to-json needs an existing .egdl file");
      const read = readEgdlText(file);
      if ("diagnostics" in read) {
        printDiagnostics(read.diagnostics, file);
        return 1;
      }
      const result = await egdlToJson(read.text, { limits: CLI_LIMITS });
      printDiagnostics(result.diagnostics, file);
      if (result.json === undefined) return 1;
      const output = flag("output");
      if (output) writeFileSync(output, result.json);
      else process.stdout.write(result.json);
      return 0;
    }
    if (command === "dsl" && sub === "from-json") {
      const file = positional[2];
      if (!file || !existsSync(file)) throw new ValidationError("dsl from-json needs an existing .egf.json file");
      const profile = flag("profile") ?? "full";
      if (profile !== "full" && profile !== "readable") throw new ValidationError("--profile must be full or readable");
      const validation = await validateArtifact(new Uint8Array(readFileSync(file)), { limits: CLI_LIMITS });
      if (!validation.valid || !validation.artifact || (validation.kind !== "snapshot" && validation.kind !== "patch")) {
        for (const d of validation.diagnostics) console.error(`${d.severity.toUpperCase()} ${d.code} ${d.path || "/"} ${d.message}`);
        console.error("the file is not a valid Snapshot or Patch; nothing was written");
        return 1;
      }
      let text: string;
      try {
        text = printEgdl(validation.artifact as unknown as Record<string, unknown>, { profile, limits: dslLimitsFor(CLI_LIMITS) });
      } catch (error) {
        if (error instanceof PrintError) {
          console.error(`${error.code}: ${error.message}`);
          return 1;
        }
        throw error;
      }
      const output = flag("output");
      if (output) writeFileSync(output, text);
      else process.stdout.write(text);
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
        const { snapshot, text: jsonText } = await exportSnapshotText({ repo, namespaces: new SqlNamespaceStore(db, workspaceId), limits: CLI_LIMITS }, params);
        const format = flag("format") ?? "json";
        if (format !== "json" && format !== "egdl") throw new ValidationError("--format must be json or egdl");
        let text = jsonText;
        if (format === "egdl") {
          const profile = flag("profile") ?? "full";
          if (profile !== "full" && profile !== "readable") throw new ValidationError("--profile must be full or readable");
          try {
            text = printEgdl(snapshot as unknown as Record<string, unknown>, { profile, limits: dslLimitsFor(CLI_LIMITS) });
          } catch (error) {
            if (error instanceof PrintError) throw new ValidationError(`${error.code}: ${error.message}`);
            throw error;
          }
        }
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
