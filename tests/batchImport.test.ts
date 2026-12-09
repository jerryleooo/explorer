import { beforeEach, describe, expect, it } from "vitest";
import { importStaged, type StagedFile } from "../src/domain/batchImport";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { parseImport } from "../worker/validation";
import { NodeSqliteDatabase } from "./nodeSqlite";

let repo: SqlGraphRepository;
beforeEach(() => {
  repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-09T10:00:00.000Z") });
});

/** The same validation and import path `POST /api/imports` runs. */
const importOne = async (file: StagedFile) =>
  importSource(repo, new HeuristicExtractor(), parseImport({ kind: "markdown", origin: file.origin, name: file.name, content: file.content }));

const file = (id: number, name: string, origin: StagedFile["origin"], content = `Q: What does ${name} say?`): StagedFile => ({
  id,
  name,
  origin,
  content,
});

const storedOrigins = async () => (await repo.listSources()).map((s) => `${s.name}=${s.origin}`).sort();

describe("C1: per-document origin in batch import", () => {
  it("persists each file with its own origin, in order, and in the export", async () => {
    const files = [file(1, "mine.md", "personal"), file(2, "report.md", "external"), file(3, "loose.md", "unknown")];
    const order: string[] = [];

    const outcome = await importStaged(files, importOne, (f) => order.push(f.name));

    expect(outcome.failures).toEqual([]);
    expect(outcome.imported.map((p) => p.sourceName)).toEqual(["mine.md", "report.md", "loose.md"]);
    expect(order).toEqual(["mine.md", "report.md", "loose.md"]);
    expect(await storedOrigins()).toEqual(["loose.md=unknown", "mine.md=personal", "report.md=external"]);
    const exported = await repo.exportAll();
    expect(exported.sources.map((s) => `${s.name}=${s.origin}`).sort()).toEqual(await storedOrigins());
  });

  it("keeps a failed file with its origin, imports the rest once, and never duplicates on retry", async () => {
    let staged = [file(1, "mine.md", "personal"), file(2, "empty.md", "external", "   "), file(3, "loose.md", "unknown")];
    const drop = (f: StagedFile) => {
      staged = staged.filter((s) => s.id !== f.id);
    };

    const first = await importStaged(staged, importOne, drop);

    expect(first.failures.map((f) => [f.file.name, f.message])).toEqual([["empty.md", "content is empty"]]);
    expect(staged).toEqual([file(2, "empty.md", "external", "   ")]);
    expect(await storedOrigins()).toEqual(["loose.md=unknown", "mine.md=personal"]);

    const retry = await importStaged(staged, importOne, drop);

    expect(retry.imported).toEqual([]);
    expect(staged).toHaveLength(1);
    expect(await storedOrigins()).toEqual(["loose.md=unknown", "mine.md=personal"]);
  });
});
