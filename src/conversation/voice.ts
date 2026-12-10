import type { ClaimOrigin, SourceAnchor, SourceOrigin } from "../domain/types";
import { NODE_TYPES } from "../domain/types";
import { sourceLines } from "../import/extraction";

export interface PassageVoice {
  origin: ClaimOrigin;
  speaker: string | null;
}

/** Labels that name a kind of note, not a person: "Hypothesis: ..." is the user's structure, not a speaker. */
const STRUCTURE_LABELS = new Set<string>([
  ...NODE_TYPES,
  "note", "notes", "idea", "todo", "summary", "context", "observation", "decision", "risk", "assumption", "goal", "topic", "title", "source", "next", "answer",
  "问题", "假设", "证据", "实验", "发现", "机会", "笔记", "想法", "结论",
]);
const USER_LABELS = new Set(["user", "me", "human", "i", "my note", "我", "用户"]);
const AI_LABELS = new Set(["ai", "assistant", "chatgpt", "claude", "gemini", "gpt", "copilot", "bot", "llm", "助手"]);
const MAX_LABEL_WORDS = 3;
/** List bullets, numbering and heading marks in front of a line carry no voice. */
const LEADING_MARKS = /^\s*(?:(?:[-*+•]|\d{1,3}[.)]|#{1,6})\s+)*/u;

/** "Name: text" with Markdown emphasis removed. A full-width colon needs no space after it; an ASCII colon does, unless the label is not ASCII ("助手:建议"). */
function labelOf(line: string): string | null {
  const text = line.replace(LEADING_MARKS, "").replace(/\*\*|__/g, "");
  // A role on a line of its own ("## Assistant", "**Assistant:**") is a heading for what follows.
  const bare = text.trim().replace(/[:：]$/, "").trim().toLowerCase();
  if (USER_LABELS.has(bare) || AI_LABELS.has(bare)) return text.trim().replace(/[:：]$/, "").trim();
  const bracket = /^\[([^\]\n]{1,40})\]/u.exec(text);
  if (bracket) return bracket[1]!.trim();
  const m = /^([^\s:：>\[][^:：\n]{0,39}?)\s*([:：])/u.exec(text);
  if (!m) return null;
  const rest = text.slice(m[0].length);
  const label = m[1]!.trim();
  if (!label || /^\d+$/.test(label) || rest.startsWith("//")) return null;
  if (!/\S/.test(rest)) return label; // a speaker heading with the text on the following lines
  if (m[2] === "：") return label;
  return /^\s+\S/.test(rest) || (/[^\x00-\x7f]/.test(label) && /\S/.test(rest)) ? label : null;
}

/** A quoted line, however it is nested in a list ("- > text"), is not the user's own voice. */
const isQuote = (line: string): boolean => /^\s*>/.test(line.replace(LEADING_MARKS, "")) || /^\s*>/.test(line);

/**
 * The voice of every line of a document, derived from the text itself and the declared origin of the source (§4.4):
 * an explicit user label is the user (unless the source is declared someone else's), an assistant label is the AI, any other
 * short "Name:" label is that external speaker, a quoted line (">") cannot be verified, and a line with no label of its own
 * (including a structural "Hypothesis:" heading) continues the speaker of its enclosing turn until another speaker starts (paragraph breaks do not end a turn). Material
 * with no speaker takes the source's declared origin; a source that is not declared personal never yields "personal" without an
 * explicit user label.
 */
export function lineVoices(content: string, sourceOrigin: SourceOrigin): PassageVoice[] {
  const base: PassageVoice = { origin: sourceOrigin === "personal" ? "personal" : sourceOrigin === "external" ? "external" : "unknown", speaker: null };
  const user: PassageVoice = sourceOrigin === "external" ? { origin: "unknown", speaker: null } : { origin: "personal", speaker: null };
  let current: PassageVoice | null = null;
  return sourceLines(content).map((line) => {
    // A paragraph break does not end a turn: a speaker holds until another speaker starts.
    if (!line.trim()) return current ?? base;
    if (isQuote(line)) return { origin: "unknown", speaker: null };
    const label = labelOf(line);
    const key = (label ?? "").toLowerCase();
    if (label && label.split(/\s+/).length <= MAX_LABEL_WORDS && !STRUCTURE_LABELS.has(key)) {
      current = USER_LABELS.has(key) ? user : AI_LABELS.has(key) ? { origin: "ai", speaker: null } : { origin: "external", speaker: label };
      return current;
    }
    return current ?? base;
  });
}

/** Whether a voice names who spoke: an unresolved voice can never establish that two claims share an author. */
export function isIdentified(voice: PassageVoice): boolean {
  return voice.origin === "personal" || voice.origin === "ai" || (voice.origin === "external" && !!voice.speaker);
}

/** The one voice of the cited passage, or `unknown` when its lines disagree. */
export function passageVoice(content: string, sourceOrigin: SourceOrigin, anchor: SourceAnchor | null): PassageVoice {
  const voices = lineVoices(content, sourceOrigin);
  const cited = anchor ? voices.slice(anchor.lineStart - 1, anchor.lineEnd) : [];
  const first = cited[0];
  if (!first) return { origin: sourceOrigin === "personal" ? "personal" : sourceOrigin === "external" ? "external" : "unknown", speaker: null };
  return cited.every((v) => v.origin === first.origin && v.speaker === first.speaker) ? first : { origin: "unknown", speaker: null };
}
