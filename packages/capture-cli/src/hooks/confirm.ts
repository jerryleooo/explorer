import type { FileAccess, StoreAccess } from "../fsTypes.ts";
import type { Io } from "../io.ts";
import type { Listing } from "../listing.ts";
import type { ReceiptRow } from "../receipt.ts";
import { runBackfill, type Outgoing, type RunResult } from "../run.ts";
import { draftsSource } from "../sources/drafts.ts";
import { parseDraft, type Draft } from "./drafts.ts";
import { pendingView, renderDraftListing, type PendingView } from "./draftsList.ts";
import { MAX_STORE_BYTES } from "./limits.ts";
import { encodeProjectPath, type HookPaths } from "./paths.ts";
import { addSent, loadSent } from "./sent.ts";

const OK = new Set<ReceiptRow["status"]>(["received", "draft-ready", "nothing-new", "organizing", "already-received"]);

export interface ConfirmDeps {
  io: Io;
  store: StoreAccess;
  files: FileAccess;
  paths: HookPaths;
  homeDir: string;
  origin: string;
  deliver: (batch: Outgoing[]) => Promise<ReceiptRow[]>;
}

/** After a receipt: a received memory leaves the queue and its id joins the ledger; everything else stays pending (#110 D §7.4). */
export async function applyReceipt(store: StoreAccess, paths: HookPaths, view: PendingView, rows: ReceiptRow[]): Promise<number> {
  const byLabel = new Map<string, (typeof view.pending)[number]>();
  const pending = new Map(view.pending.map((p) => [`${encodeProjectPath(p.projectPath)}\n${p.fileName}`, p]));
  for (const it of view.listing.items) {
    const p = pending.get(`${it.projectKey}\n${it.fileName}`);
    if (p) byLabel.set(`${it.projectLabel}\n${it.fileName}`, p);
  }
  const done: { pending: (typeof view.pending)[number]; id: string }[] = [];
  for (const row of rows) {
    if (!row.source || !OK.has(row.status)) continue;
    const p = byLabel.get(`${row.source.projectLabel}\n${row.source.fileName}`);
    if (p) done.push({ pending: p, id: row.source.clientCaptureId });
  }
  await addSent(store, paths, done.map((d) => d.id));
  // Take the file out of every draft that named it; a draft with no files left is deleted.
  const removeFrom = new Map<string, Set<string>>();
  for (const { pending: p } of done) for (const f of p.draftFiles) removeFrom.set(f, new Set([...(removeFrom.get(f) ?? []), p.fileName]));
  for (const [file, names] of removeFrom) {
    let draft: Draft | null = null;
    try {
      draft = parseDraft(await store.readText(file, MAX_STORE_BYTES));
    } catch {
      draft = null;
    }
    if (!draft) continue;
    const left = draft.files.filter((f) => !names.has(f.fileName));
    if (left.length) await store.writeAtomic(file, `${JSON.stringify({ ...draft, files: left })}\n`);
    else await store.remove(file);
  }
  for (const pid of new Set(done.map((d) => d.pending.pid))) await store.removeDir(paths.projectDrafts(pid));
  return done.length;
}

/** `explorer-capture --drafts --origin <url>`: slice B's run with the drafts as the source (#110 D §7.1). */
export async function runDrafts(deps: ConfirmDeps): Promise<RunResult | null> {
  const { io, store, files, paths } = deps;
  const view = await pendingView(store, files, paths, deps.homeDir);
  if (!view.listing.items.length) {
    io.write(renderDraftListing(view));
    return null;
  }
  const sent = new Set(await loadSent(store, paths));
  const result = await runBackfill({
    io,
    files,
    sources: [draftsSource(view.candidates)],
    origin: deps.origin,
    homeDir: deps.homeDir,
    deliver: deps.deliver,
    render: (listing: Listing) => renderDraftListing({ ...view, listing }),
    alreadySent: sent,
  });
  if (result.rows.length) await applyReceipt(store, paths, view, result.rows);
  return result;
}

