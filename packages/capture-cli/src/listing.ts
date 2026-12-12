import { scanText } from "../../../src/capture/secrets.ts";
import type { Candidate } from "./sources/types.ts";

export interface Numbered extends Candidate {
  /** 1-based, global across projects. */
  n: number;
}
export interface Project {
  /** 1-based. */
  n: number;
  label: string;
  items: Numbered[];
}
export interface Listing {
  projects: Project[];
  items: Numbered[];
}

const encodeCwd = (p: string) => p.replace(/[^A-Za-z0-9-]/g, "-");

/** The encoded home prefix is dropped from a Claude Code folder name: `-Users-me-dev-x` → `dev-x`. */
export function trimHome(label: string, homeDir: string): string {
  const prefix = `${encodeCwd(homeDir).replace(/-+$/, "")}-`;
  return prefix.length > 1 && label.startsWith(prefix) && label.length > prefix.length ? label.slice(prefix.length) : label;
}

/** Groups candidates by project (in the order given), numbers them, and makes labels unique with `#2`, `#3`. */
export function buildListing(candidates: Candidate[], homeDir: string): Listing {
  const groups = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const key = `${c.sourceKind}\n${c.projectKey}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const seen = new Map<string, number>();
  const projects: Project[] = [];
  const items: Numbered[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const base = first.sourceKind === "claude-code" ? trimHome(first.projectLabel, homeDir) : first.projectLabel;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const hidden = scanText(base)[0];
    const shown = hidden ? `(project name hidden: possible ${hidden})` : base;
    const label = count === 1 ? shown : `${shown} #${count}`;
    const project: Project = { n: projects.length + 1, label, items: [] };
    for (const c of group) {
      const numbered: Numbered = { ...c, projectLabel: label, n: items.length + 1 };
      items.push(numbered);
      project.items.push(numbered);
    }
    projects.push(project);
  }
  return { projects, items };
}

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

/** Names, sizes and dates only: this is everything shown before the person ticks anything. */
export function renderListing(listing: Listing): string {
  if (!listing.items.length) return "No saved memories were found.\n";
  const lines: string[] = [];
  for (const p of listing.projects) {
    lines.push(`Project ${p.n}: ${p.label}  (${p.items.length} file${p.items.length === 1 ? "" : "s"})`);
    for (const it of p.items) lines.push(`  ${String(it.n).padStart(2)}. ${it.title}  ·  ${fmtSize(it.size)}  ·  ${new Date(it.mtimeMs).toISOString().slice(0, 10)}`);
    lines.push("");
  }
  return `${lines.join("\n")}`;
}
