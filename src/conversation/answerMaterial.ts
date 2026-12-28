import type { ServedSegment } from "./answerTypes";

/**
 * Lines that could be read as a speaker label, judged on the line without its list, heading or emphasis marks: "Name: …",
 * "[Name] …", or a short line that may be a bare role heading ("__User__", "## Assistant"). This errs on the side of quoting,
 * which only makes a line the answer's own material; the speaker rules in voice.ts decide the rest.
 */
function looksLikeSpeakerLine(line: string): boolean {
  const stripped = line.replace(/^\s*(?:(?:[-*+•]|\d{1,3}[.)]|#{1,6}|>)\s*)*/u, "").replace(/[*_`]/g, "").trim();
  if (!stripped) return false;
  if (stripped.startsWith("[")) return true;
  if (/^[^:：\n]{0,40}[:：]/u.test(stripped)) return true;
  return stripped.split(/\s+/).length <= 3;
}

/**
 * An answer as material for an organize turn: a two-voice transcript, so the question is the user's and what the answer said is
 * the assistant's (§4.4). Only text the answer actually served is included; nothing is added. A line inside the answer that
 * looks like a speaker label ("User: …") is quoted, so it stays the assistant's material instead of starting a new turn.
 */
export function answerAsTranscript(question: string, segments: readonly ServedSegment[]): string {
  const served: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "retrieved" || seg.kind === "related" || seg.kind === "draft") served.push(seg.quote.text);
    else if (seg.kind === "inference") served.push(seg.text);
  }
  const safe = served.flatMap((text) => [...text.split(/\r?\n/).map((line) => (looksLikeSpeakerLine(line) ? `> ${line}` : line)), ""]);
  return ["User: " + question.replace(/\s*\n+\s*/g, " ").trim(), "", "Assistant:", "", ...safe].join("\n").trimEnd();
}
