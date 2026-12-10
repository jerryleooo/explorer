import type { ServedSegment } from "./answerTypes";

/** Lines that could be read as a speaker label ("Name: …", "[Name] …", a bare role heading). */
const LABEL_LIKE = /^\s*(?:(?:[-*+•]|\d{1,3}[.)]|#{1,6})\s+)*(?:\**\[|[^:：\n]{0,40}[:：]|\**(?:user|assistant|ai|me|human|我|用户|助手)\**\s*$)/i;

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
  const safe = served.flatMap((text) => [...text.split(/\r?\n/).map((line) => (LABEL_LIKE.test(line) ? `> ${line}` : line)), ""]);
  return ["User: " + question.replace(/\s*\n+\s*/g, " ").trim(), "", "Assistant:", "", ...safe].join("\n").trimEnd();
}
