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
const LABEL = /^\s*(?:\[([^\]\n]{1,40})\]|([^\s:：>\[][^:：\n]{0,39}?)\s*[:：])(?=\s+\S|$)/u;
const MAX_LABEL_WORDS = 3;

/**
 * The voice of every line of a document, derived from the text itself and the declared origin of the source (§4.4):
 * a user label is the user, an assistant label is the AI, any other short "Name:" label is that external speaker, a quoted
 * line (">") is not verifiable, and a line with no label of its own continues the previous label until a blank line.
 * Unlabelled material takes the source's declared origin; a source that is not declared personal never yields "personal".
 */
export function lineVoices(content: string, sourceOrigin: SourceOrigin): PassageVoice[] {
  const base: PassageVoice = { origin: sourceOrigin === "personal" ? "personal" : sourceOrigin === "external" ? "external" : "unknown", speaker: null };
  let current: PassageVoice | null = null;
  return sourceLines(content).map((line) => {
    if (!line.trim()) {
      current = null;
      return base;
    }
    if (/^\s*>/.test(line)) return { origin: "unknown", speaker: null };
    const m = LABEL.exec(line);
    const label = (m?.[1] ?? m?.[2] ?? "").trim();
    const key = label.toLowerCase();
    if (label && label.split(/\s+/).length <= MAX_LABEL_WORDS && !STRUCTURE_LABELS.has(key)) {
      current = USER_LABELS.has(key) ? { origin: "personal", speaker: null } : AI_LABELS.has(key) ? { origin: "ai", speaker: null } : { origin: "external", speaker: label };
      // The user's own label is only the user when the source is theirs.
      if (current.origin === "personal" && sourceOrigin !== "personal") current = { origin: "unknown", speaker: null };
      return current;
    }
    if (label && STRUCTURE_LABELS.has(key)) current = null;
    return current ?? base;
  });
}

/** The one voice of the cited passage, or `unknown` when its lines disagree. */
export function passageVoice(content: string, sourceOrigin: SourceOrigin, anchor: SourceAnchor | null): PassageVoice {
  const voices = lineVoices(content, sourceOrigin);
  const cited = anchor ? voices.slice(anchor.lineStart - 1, anchor.lineEnd) : [];
  const first = cited[0];
  if (!first) return { origin: sourceOrigin === "personal" ? "personal" : sourceOrigin === "external" ? "external" : "unknown", speaker: null };
  return cited.every((v) => v.origin === first.origin && v.speaker === first.speaker) ? first : { origin: "unknown", speaker: null };
}
