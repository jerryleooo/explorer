import type { SourceOrigin } from "./types";

/** A file waiting in the import panel, with the origin chosen for it alone. */
export interface StagedFile {
  id: number;
  name: string;
  content: string;
  origin: SourceOrigin;
}

export interface BatchOutcome<R> {
  /** Results of the successful imports, in order. */
  imported: R[];
  failures: Array<{ file: StagedFile; message: string }>;
}

/**
 * Imports staged files one at a time. A failed file does not stop the ones after it; the caller keeps
 * failed files staged and drops each imported one, so a retry cannot import anything twice.
 */
export async function importStaged<R>(
  files: ReadonlyArray<StagedFile>,
  importOne: (file: StagedFile, index: number) => Promise<R>,
  onImported: (file: StagedFile) => void,
): Promise<BatchOutcome<R>> {
  const outcome: BatchOutcome<R> = { imported: [], failures: [] };
  for (const [index, file] of files.entries()) {
    try {
      outcome.imported.push(await importOne(file, index));
    } catch (e) {
      outcome.failures.push({ file, message: (e as Error).message });
      continue;
    }
    onImported(file);
  }
  return outcome;
}
