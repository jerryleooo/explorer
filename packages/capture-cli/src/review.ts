import type { Io } from "./io.ts";
import { buildPayload, isKind, KINDS, type Built, type Kind } from "./payload.ts";
import type { Candidate, Memory } from "./sources/types.ts";

type Ok = Extract<Built, { ok: true }>;

export interface Prepared {
  /** Stable for the whole preview, so `x 2` never renumbers the rest. */
  n: number;
  candidate: Candidate;
  memory: Memory;
  kind: Kind;
  built: Ok;
}

export interface ReviewResult {
  decision: "yes" | "cancel" | "empty";
  batch: Prepared[];
}

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

function show(io: Io, batch: Prepared[]): void {
  io.write("\nReady to upload:\n");
  for (const p of batch) io.write(`  ${p.n}. ${p.memory.title}  ·  ${p.candidate.projectLabel}  ·  kind: ${p.kind}  ·  ${fmtSize(p.built.bytes)}\n`);
  io.write(`Commands: v <n> shows the exact JSON · k <n> <kind> changes a kind (${KINDS.join(", ")}) · x <n> drops one · yes sends · anything else cancels.\n`);
}

/**
 * Preview, adjust kinds, confirm. Only the exact word `yes` (any case, trimmed) continues. There is no flag that answers for the
 * person, so the confirmation cannot be scripted away (#110 J3).
 */
export async function review(io: Io, initial: Prepared[], origin: string): Promise<ReviewResult> {
  let batch = initial;
  while (batch.length) {
    show(io, batch);
    const line = await io.ask(`Upload ${batch.length} ${batch.length === 1 ? "memory" : "memories"} to ${origin} for review? They will not change your map until you accept them in Explorer. Type yes to continue: `);
    const text = (line ?? "").trim();
    if (text.toLowerCase() === "yes") return { decision: "yes", batch };
    const m = /^([vkx])\s+(\d+)(?:\s+(\S+))?$/i.exec(text);
    if (!m) return { decision: "cancel", batch };
    const verb = m[1]!.toLowerCase();
    const target = batch.find((p) => p.n === Number(m[2]));
    if (!target) {
      io.write(`There is no memory ${m[2]} in this batch.\n`);
      continue;
    }
    if (verb === "v") io.write(`\n${target.built.json}\n`);
    else if (verb === "x") batch = batch.filter((p) => p !== target);
    else if (!m[3] || !isKind(m[3].toLowerCase())) io.write(`Usage: k ${target.n} <${KINDS.join("|")}>\n`);
    else {
      const kind = m[3].toLowerCase() as Kind;
      const rebuilt = buildPayload(target.candidate, target.memory, kind);
      if (rebuilt.ok) batch = batch.map((p) => (p === target ? { ...p, kind, built: rebuilt } : p));
    }
  }
  return { decision: "empty", batch };
}
