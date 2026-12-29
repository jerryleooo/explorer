import { describeFinding, maskSecretName, screenEnvelope } from "./screen.ts";
import type { FileAccess } from "./fsTypes.ts";
import { DeliverAbort } from "./errors.ts";
import type { Io } from "./io.ts";
import { buildListing, renderListing, type Listing, type Numbered } from "./listing.ts";
import { buildPayload, proposeKind } from "./payload.ts";
import { exitCodeFor, renderReceipt, type ReceiptRow } from "./receipt.ts";
import { review, type Prepared } from "./review.ts";
import { parseSelection } from "./selection.ts";
import type { MemorySource } from "./sources/types.ts";

export interface Outgoing {
  /** The number shown in the preview, so `x <n>` means the same thing later. */
  n: number;
  title: string;
  projectLabel: string;
  fileName: string;
  clientCaptureId: string;
  /** Exactly what `v <n>` showed. */
  json: string;
}

export interface RunDeps {
  io: Io;
  files: FileAccess;
  sources: MemorySource[];
  origin: string;
  homeDir: string;
  /** B2 plugs the device flow in here. Without it a confirmed run stops with outcome "confirmed" and sends nothing. */
  deliver?: (batch: Outgoing[]) => Promise<ReceiptRow[]>;
  /** Draws the listing (the drafts run adds the trigger column). Default: slice B's. */
  render?: (listing: Listing) => string;
  /** Ids already received from this machine (#110 D §5.3): shown, never offered, never uploaded. */
  alreadySent?: ReadonlySet<string>;
}

export type Outcome = "nothing-found" | "quit" | "nothing-picked" | "refused" | "all-excluded" | "cancelled" | "confirmed" | "delivered" | "aborted";

export interface RunResult {
  outcome: Outcome;
  exitCode: number;
  rows: ReceiptRow[];
  batch: Outgoing[];
}

/** Step 1: directory entries only. `files` is handed over as a listing, so nothing here can read content. */
export async function discover(sources: MemorySource[], files: FileAccess, homeDir: string): Promise<Listing> {
  const listing = { listDir: (p: string) => files.listDir(p), exists: (p: string) => files.exists(p) };
  const lists = await Promise.all(sources.map((s) => s.list(listing)));
  const all = lists.flatMap((list, sourceIndex) => list.map((c) => ({ ...c, title: maskSecretName(c.fileName, c.title), sourceIndex })));
  return buildListing(all, homeDir);
}

const result = (outcome: Outcome, exitCode: number, rows: ReceiptRow[] = [], batch: Outgoing[] = []): RunResult => ({ outcome, exitCode, rows, batch });

/** Steps 1–6 and, with a `deliver`, the hand-off (#110 B §4). */
export async function runBackfill(deps: RunDeps): Promise<RunResult> {
  const { io, files, sources, origin } = deps;
  const listing = await discover(sources, files, deps.homeDir);
  io.write((deps.render ?? renderListing)(listing));
  if (!listing.items.length) return result("nothing-found", 0);

  let picked: Numbered[] = [];
  for (;;) {
    const answer = await io.ask("Select (e.g. 1-3,7  ·  p2 = all of project 2  ·  q = quit): ");
    const selection = parseSelection(answer ?? "q", listing);
    if (selection.kind === "quit") return result("quit", 0);
    if (selection.kind === "empty") return result("nothing-picked", 0);
    if (selection.kind === "too-many") {
      io.error(`${selection.message}\n`);
      return result("refused", 1);
    }
    if (selection.kind === "error") {
      io.write(`${selection.message}\n`);
      continue;
    }
    picked = selection.numbers.map((n) => listing.items[n - 1]!);
    const gone = picked.filter((it) => it.draft?.gone);
    if (gone.length) {
      io.write(`${gone.map((it) => it.n).join(", ")} ${gone.length === 1 ? "is" : "are"} gone from the memory folder and cannot be sent. Pick again without ${gone.length === 1 ? "it" : "them"}.\n`);
      continue;
    }
    break;
  }

  // Step 4–5: only now is any file read, and only the ticked ones.
  const prepared: Prepared[] = [];
  const excluded: ReceiptRow[] = [];
  const alreadySent: ReceiptRow[] = [];
  for (const candidate of picked) {
    let memory;
    try {
      memory = await sources[candidate.sourceIndex ?? 0]!.read(candidate, files);
    } catch (e) {
      excluded.push({ title: candidate.title, status: "excluded", detail: `could not read (${e instanceof Error ? e.message : "error"})` });
      continue;
    }
    const kind = proposeKind(memory.memoryType);
    const built = buildPayload(candidate, memory, kind);
    if (!built.ok) {
      excluded.push({ title: candidate.title, status: "excluded", detail: built.reason });
      continue;
    }
    const source = { clientCaptureId: built.envelope.clientCaptureId, projectLabel: candidate.projectLabel, fileName: candidate.fileName };
    if (deps.alreadySent?.has(built.envelope.clientCaptureId)) {
      alreadySent.push({ title: candidate.title, status: "already-received", detail: "already sent from this machine", source });
      continue;
    }
    const findings = screenEnvelope(built.envelope);
    if (findings.length) {
      excluded.push({ title: candidate.title, status: "excluded", detail: describeFinding(findings[0]!) + (findings.length > 1 ? ` (+${findings.length - 1} more)` : ""), source });
      continue;
    }
    prepared.push({ n: prepared.length + 1, candidate, memory, kind, built });
  }
  for (const row of excluded) io.write(`Excluded: ${row.title} — ${row.detail}\n`);
  for (const row of alreadySent) io.write(`Already sent from this machine: ${row.title}\n`);
  if (!prepared.length) {
    io.write("Nothing is left to upload.\n");
    const rows = [...alreadySent, ...excluded];
    return result("all-excluded", rows.length ? exitCodeFor(rows) : 2, rows);
  }

  const { decision, batch } = await review(io, prepared, origin);
  if (decision !== "yes") {
    io.write("Nothing was sent.\n");
    return result("cancelled", 0, [...alreadySent, ...excluded]);
  }
  const outgoing: Outgoing[] = batch.map((p) => ({ n: p.n, title: p.memory.title, projectLabel: p.candidate.projectLabel, fileName: p.candidate.fileName, clientCaptureId: p.built.envelope.clientCaptureId, json: p.built.json }));
  if (!deps.deliver) return result("confirmed", 1, [...alreadySent, ...excluded], outgoing);
  let delivered: ReceiptRow[];
  try {
    delivered = await deps.deliver(outgoing);
  } catch (e) {
    if (!(e instanceof DeliverAbort)) throw e;
    io.error(`${e.message}\n`);
    return result("aborted", e.exitCode, [...alreadySent, ...excluded], outgoing);
  }
  const rows = [...delivered, ...alreadySent, ...excluded];
  io.write(`\n${renderReceipt(rows, origin)}`);
  return result("delivered", exitCodeFor(rows), rows, outgoing);
}
