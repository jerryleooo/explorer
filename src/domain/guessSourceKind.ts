import type { SourceKind } from "./types";

/** Names and content shape decide the kind; a speaker-labelled transcript is `conversation`. */
export function guessSourceKind(name: string, content: string): SourceKind {
  if (/\.(md|markdown)$/i.test(name)) return "markdown";
  if (/^(user|assistant|you|chatgpt|claude|human|ai)\s*(said)?\s*[:：]/im.test(content)) return "conversation";
  return /^#{1,6}\s/m.test(content) ? "markdown" : "text";
}
