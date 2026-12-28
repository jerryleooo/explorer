import type { CaptureEnvelope, CaptureItem } from "./schema";

export interface RenderedCapture {
  /** Deterministic Markdown: the one stored source of a capture (#42 §7.1). */
  content: string;
  /** 1-based line range of each item's own block. */
  itemLines: Map<string, { lineStart: number; lineEnd: number }>;
  /** 1-based line range of each excerpt's text, plus the text start line, to locate a verbatim quote inside it. */
  excerptLines: Map<string, { lineStart: number; lineEnd: number }>;
}

/** Text becomes lines; CRLF is normalized so line numbers are stable. */
const linesOf = (text: string): string[] => text.replace(/\r\n?/g, "\n").split("\n");

/** Markdown bodies of items are stored as written; references are data, shown as plain text and never fetched. */
export function referencesBlock(item: CaptureItem): string[] {
  const lines: string[] = [];
  for (const r of item.references ?? []) {
    const parts = [r.label, r.url, r.citation, r.retrievedAt ? `(retrieved ${r.retrievedAt}, as reported by the agent)` : undefined].filter((p): p is string => !!p && p.trim() !== "");
    if (parts.length) lines.push(`- ${parts.join(" — ")}`);
  }
  return lines;
}

/**
 * The same envelope always renders to the same bytes. The rendering is evidence for review, so every line an anchor can point
 * at is stable: summary and limitations first, excerpts (labelled agent-reported) next, items last.
 */
export function renderCapture(envelope: CaptureEnvelope): RenderedCapture {
  const out: string[] = [];
  const itemLines = new Map<string, { lineStart: number; lineEnd: number }>();
  const excerptLines = new Map<string, { lineStart: number; lineEnd: number }>();
  const push = (...lines: string[]) => out.push(...lines);

  push(`# Capture: ${envelope.title}`, "");
  push("## Summary and limitations");
  if (envelope.scope?.summary) push(...linesOf(envelope.scope.summary));
  if (envelope.scope?.topics?.length) push("", `Topics: ${envelope.scope.topics.join(", ")}`);
  const period = envelope.scope?.period;
  if (period?.from || period?.to) push(`Period (as reported by the agent): ${period.from ?? "?"} to ${period.to ?? "?"}`);
  push("", "Limitations reported by the agent:");
  if (envelope.limitations?.length) for (const l of envelope.limitations) push(`- ${l.replace(/\s*\n\s*/g, " ")}`);
  else push("- None reported.");
  push("");

  if (envelope.excerpts?.length) {
    push("## Excerpts (agent-reported)", "");
    for (const ex of envelope.excerpts) {
      push(`### ${ex.id} · ${ex.speaker}${ex.at ? ` · ${ex.at}` : ""}`);
      const body = linesOf(ex.text);
      const start = out.length + 1;
      push(...body);
      excerptLines.set(ex.id, { lineStart: start, lineEnd: start + body.length - 1 });
      push("");
    }
  }

  if (envelope.items?.length) {
    push("## Items", "");
    for (const item of envelope.items) {
      const start = out.length + 1;
      push(`### ${item.id} · ${item.kind} · ${item.title.replace(/\s*\n\s*/g, " ")}`);
      if (item.body?.trim()) push(...linesOf(item.body));
      const refs = referencesBlock(item);
      if (refs.length) push("", "References:", ...refs);
      itemLines.set(item.id, { lineStart: start, lineEnd: out.length });
      push("");
    }
  }

  if ((envelope.markdown ?? "").trim()) {
    push("## Notes", "", ...linesOf(envelope.markdown!.trim()), "");
  }
  return { content: out.join("\n").replace(/\n+$/, "\n"), itemLines, excerptLines };
}

/** The line range of a verbatim quote inside an excerpt, or null when it is not there. */
export function quoteLines(envelope: CaptureEnvelope, rendered: RenderedCapture, excerptId: string, quote: string): { lineStart: number; lineEnd: number } | null {
  const ex = envelope.excerpts?.find((x) => x.id === excerptId);
  const range = excerptLines(rendered, excerptId);
  if (!ex || !range) return null;
  const text = ex.text.replace(/\r\n?/g, "\n");
  const idx = text.indexOf(quote.replace(/\r\n?/g, "\n"));
  if (idx < 0) return null;
  const startLine = text.slice(0, idx).split("\n").length - 1;
  const endLine = text.slice(0, idx + quote.length).split("\n").length - 1;
  return { lineStart: range.lineStart + startLine, lineEnd: range.lineStart + endLine };
}

const excerptLines = (rendered: RenderedCapture, id: string) => rendered.excerptLines.get(id) ?? null;
