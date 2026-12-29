import { join } from "node:path";
import { humanize } from "../frontmatter.ts";
import type { ListingAccess, StoreAccess } from "../fsTypes.ts";
import { buildListing, type Listing } from "../listing.ts";
import type { Candidate } from "../sources/types.ts";
import { mergePending, scanDrafts, type Pending } from "./drafts.ts";
import { loadInstalls } from "./installs.ts";
import { encodeProjectPath, type HookPaths } from "./paths.ts";
import { loadState } from "./state.ts";

export interface PendingView {
  /** The raw candidates (labels not yet trimmed or numbered); slice B's discovery numbers them. */
  candidates: Candidate[];
  listing: Listing;
  pending: Pending[];
  overflow: number;
  skippedSecretNames: number;
  invalidDrafts: number;
  /** Projects with hooks installed on this machine. */
  installedProjects: number;
}

/** The pending candidates as slice B's `Candidate`s, from draft files and directory entries only: no memory file is opened. */
export async function pendingView(store: StoreAccess, listing: ListingAccess, paths: HookPaths, homeDir: string): Promise<PendingView> {
  const scan = await scanDrafts(store, paths);
  const pending = mergePending(scan);
  const candidates: Candidate[] = [];
  const dirs = new Map<string, Map<string, { size: number; mtimeMs: number }>>();
  for (const p of pending) {
    if (!dirs.has(p.memoryDir)) dirs.set(p.memoryDir, new Map((await listing.listDir(p.memoryDir)).filter((e) => e.isFile && !e.isSymlink).map((e) => [e.name, { size: e.size, mtimeMs: e.mtimeMs }])));
    const now = dirs.get(p.memoryDir)!.get(p.fileName);
    const folder = encodeProjectPath(p.projectPath);
    candidates.push({
      sourceKind: "claude-code",
      projectKey: folder,
      projectLabel: folder,
      fileName: p.fileName,
      title: humanize(p.fileName),
      size: now?.size ?? p.size,
      mtimeMs: now?.mtimeMs ?? p.mtimeMs,
      path: join(p.memoryDir, p.fileName),
      draft: { change: p.change, event: p.trigger.event, detail: p.trigger.detail, createdAt: p.createdAt, gone: !now, changedSinceDraft: !!now && (now.size !== p.size || now.mtimeMs !== p.mtimeMs) },
    });
  }
  let overflow = 0;
  let skipped = 0;
  const installs = await loadInstalls(store, paths);
  for (const pid of Object.keys(installs.projects)) {
    const loaded = await loadState(store, paths, pid);
    if (loaded.kind === "ok") {
      overflow += loaded.state.counters.overflow;
      skipped += loaded.state.counters.skippedSecretNames;
    }
  }
  return { candidates, listing: buildListing(candidates, homeDir), pending, overflow, skippedSecretNames: skipped, invalidDrafts: scan.invalid, installedProjects: Object.keys(installs.projects).length };
}

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

export function triggerText(d: NonNullable<Candidate["draft"]>): string {
  const when = d.createdAt.slice(0, 16).replace("T", " ");
  const what = d.event === "SessionEnd" ? "session end" : `pre-compact${d.detail && d.detail !== "other" ? ` (${d.detail})` : ""}`;
  return `${what} · ${when}`;
}

/** Names, sizes, dates and triggers only. */
export function renderDraftListing(view: PendingView): string {
  const lines: string[] = [];
  if (!view.listing.items.length) lines.push(view.installedProjects ? "No drafts yet. Hooks note changed memories when a session ends or compacts." : "No drafts. Hooks are not installed (see: explorer-capture hooks --help).");
  for (const p of view.listing.projects) {
    lines.push(`Project ${p.n}: ${p.label}  (${p.items.length} file${p.items.length === 1 ? "" : "s"})`);
    for (const it of p.items) {
      const d = it.draft!;
      const note = d.gone ? "  ·  gone (cannot be sent)" : d.changedSinceDraft ? "  ·  changed since the draft" : "";
      lines.push(`  ${String(it.n).padStart(2)}. ${it.title}  ·  ${fmtSize(it.size)}  ·  ${new Date(it.mtimeMs).toISOString().slice(0, 10)}  ·  ${d.change}  ·  ${triggerText(d)}${note}`);
    }
    lines.push("");
  }
  if (view.overflow) lines.push(`${view.overflow} time${view.overflow === 1 ? "" : "s"} a change was not drafted because the queue was full.`);
  if (view.skippedSecretNames) lines.push(`${view.skippedSecretNames} file${view.skippedSecretNames === 1 ? "" : "s"} left out (the name looks like a secret).`);
  if (view.invalidDrafts) lines.push(`${view.invalidDrafts} draft file${view.invalidDrafts === 1 ? "" : "s"} could not be read and ${view.invalidDrafts === 1 ? "was" : "were"} skipped.`);
  return `${lines.join("\n")}\n`;
}
