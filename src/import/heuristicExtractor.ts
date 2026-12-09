import {
  normalizeSourceOrigin,
  type ClaimAttribution,
  type ClaimBasis,
  type EdgeType,
  type ExtractedEdge,
  type ExtractedNode,
  type Extraction,
  type ExtractorInfo,
  type NodeType,
  type SourceOrigin,
} from "../domain/types";
import { sourceLines, type ExtractionInput, type GraphExtractor } from "./extraction";

const PREFIXES: Array<[RegExp, NodeType | "frontier"]> = [
  [/^(?:q|question|问题)\s*[:：]\s*/i, "question"],
  [/^(?:h|hypothesis|假设|猜想)\s*[:：]\s*/i, "hypothesis"],
  [/^(?:evidence|data|证据|数据)\s*[:：]\s*/i, "evidence"],
  [/^(?:experiment|test|实验|验证)\s*[:：]\s*/i, "experiment"],
  [/^(?:finding|result|conclusion|发现|结论|结果)\s*[:：]\s*/i, "finding"],
  [/^(?:opportunity|idea|机会)\s*[:：]\s*/i, "opportunity"],
  [/^(?:next|todo|frontier|open question|下一步|待办|待探索)\s*[:：]\s*/i, "frontier"],
];

/** Lower rank = closer to the root of an exploration; used to pick a parent in flat documents. */
const RANK: Record<NodeType, number> = { question: 0, hypothesis: 1, experiment: 2, evidence: 2, finding: 3, opportunity: 3 };

interface SpeakerMatch {
  origin: "personal" | "external" | "ai";
  speaker: string | null;
  label: string;
  rest: string;
}

const AI_SPEAKER_RE = /^(?:\[\s*(ai|assistant|chatgpt|claude)\s*\]|(ai|assistant|chatgpt|claude)\s*[:：])\s*/i;
const PERSONAL_SPEAKER_RE = /^(?:\[\s*(personal|me|user|my note|个人|我)\s*\]|(me|my note|user|personal|我|我的笔记)\s*[:：])\s*/i;
const EXTERNAL_BRACKET_SPEAKER_RE = /^\[\s*(?:external|quote|source|report|analyst|外部|引用)\s*[:：]\s*([^\]\n]+?)\s*\]\s*/i;
const EXTERNAL_BRACKET_BARE_RE = /^\[\s*(external|quote|外部|引用)\s*\]\s*/i;
const EXTERNAL_PAREN_SPEAKER_RE = /^((external|quote|source|外部|引用)|(analyst|report))\s*\(([^)\n]+?)\)\s*[:：]\s*/i;
const EXTERNAL_COLON_SPEAKER_RE = /^(?:(external|quote|source|外部|引用)|(analyst|report))\s*[:：]\s*/i;

/**
 * No-AI structural import: picks out explicitly labelled lines ("Hypothesis: ...", "结论：...")
 * and questions, and nests them by heading / indentation. Everything stays human-authored
 * (generationType "import"), while claim attribution is resolved conservatively from explicit
 * speaker cues and source origin, falling back to "unknown" whenever uncertain.
 */
export class HeuristicExtractor implements GraphExtractor {
  readonly info: ExtractorInfo = { capabilityId: "structural-import", capabilityVersion: "1" };

  async extract(input: ExtractionInput): Promise<Extraction> {
    const nodes: ExtractedNode[] = [];
    const edges: ExtractedEdge[] = [];
    const stack: Array<{ depth: number; node: ExtractedNode }> = [];
    const sourceOrigin = normalizeSourceOrigin(input.source.origin);
    let headingDepth = 0;

    sourceLines(input.source.content).forEach((raw, index) => {
      const heading = raw.match(/^(#{1,6})\s+(.*)$/);
      let depth: number;
      let text: string;
      let quoted = false;
      if (heading) {
        headingDepth = heading[1]!.length;
        depth = headingDepth * 10;
        text = heading[2]!.trim();
      } else {
        const indent = raw.match(/^\s*/)![0].replace(/\t/g, "  ").length;
        depth = headingDepth * 10 + 1 + Math.floor(indent / 2);
        let stripped = raw.trim().replace(LIST_MARKER, "");
        if (isQuotedLine(raw)) {
          quoted = true;
          stripped = stripped.replace(/^>\s*/, "").replace(LIST_MARKER, "");
        }
        text = stripped;
      }

      const speaker = extractSpeakerPrefix(text);
      const bodyText = speaker ? speaker.rest : text;
      const classified = classify(bodyText);
      if (!classified) return;

      const lineNo = index + 1;
      const claimAttribution = resolveLineAttribution(sourceOrigin, quoted, speaker);
      // A speaker cue is content-derived; otherwise the line only inherited the source's classification.
      const claimBasis: ClaimBasis = speaker ? "content" : "source";
      const node: ExtractedNode = {
        key: `n${nodes.length + 1}`,
        type: classified.type === "frontier" ? "question" : classified.type,
        title: classified.title,
        body: "",
        generationType: "import",
        confidence: null,
        anchor: { lineStart: lineNo, lineEnd: lineNo, quote: raw.trim() },
        claimAttribution,
        claimBasis,
        // The labelled line is itself the next step, so it becomes the title rather than a duplicated nextAction.
        frontier: classified.type === "frontier" ? { nextAction: null, potential: null, uncertainty: null } : null,
      };

      while (stack.length > 0 && stack[stack.length - 1]!.depth > depth) stack.pop();
      const sameLevel = stack.filter((s) => s.depth === depth);
      const parent =
        classified.type === "frontier"
          ? stack[stack.length - 1]?.node
          : [...sameLevel].reverse().find((s) => RANK[s.node.type] < RANK[node.type])?.node ??
            stack.filter((s) => s.depth < depth).at(-1)?.node;
      if (parent) edges.push({ sourceKey: parent.key, targetKey: node.key, type: edgeType(parent.type, node.type), generationType: "import" });

      nodes.push(node);
      stack.push({ depth, node });
    });

    return { domain: input.domainHint, nodes, edges, mergeCandidates: [], extractor: this.info };
  }
}

function extractSpeakerPrefix(text: string): SpeakerMatch | null {
  const ai = text.match(AI_SPEAKER_RE);
  if (ai) {
    const label = (ai[1] ?? ai[2] ?? "AI").trim();
    const speaker = label.toLowerCase() === "ai" ? null : label;
    return { origin: "ai", speaker, label, rest: text.slice(ai[0].length).trim() };
  }

  const extBracketSpeaker = text.match(EXTERNAL_BRACKET_SPEAKER_RE);
  if (extBracketSpeaker) {
    const speaker = extBracketSpeaker[1]!.trim();
    return { origin: "external", speaker: speaker || null, label: speaker || "External", rest: text.slice(extBracketSpeaker[0].length).trim() };
  }

  const extBracketBare = text.match(EXTERNAL_BRACKET_BARE_RE);
  if (extBracketBare) {
    const label = extBracketBare[1]!.trim();
    return { origin: "external", speaker: null, label, rest: text.slice(extBracketBare[0].length).trim() };
  }

  const extParen = text.match(EXTERNAL_PAREN_SPEAKER_RE);
  if (extParen) {
    const generic = extParen[2];
    const role = extParen[3];
    const inner = extParen[4]!.trim();
    const speaker = role ? `${role} (${inner})` : inner || null;
    const label = speaker ?? generic ?? "External";
    return { origin: "external", speaker, label, rest: text.slice(extParen[0].length).trim() };
  }

  const extColon = text.match(EXTERNAL_COLON_SPEAKER_RE);
  if (extColon) {
    const role = extColon[2]?.trim() ?? null;
    const label = role ?? extColon[1]!.trim();
    return { origin: "external", speaker: role, label, rest: text.slice(extColon[0].length).trim() };
  }

  const personal = text.match(PERSONAL_SPEAKER_RE);
  if (personal) {
    const label = (personal[1] ?? personal[2] ?? "Personal").trim();
    return { origin: "personal", speaker: null, label, rest: text.slice(personal[0].length).trim() };
  }

  return null;
}

function resolveLineAttribution(sourceOrigin: SourceOrigin, quoted: boolean, speaker: SpeakerMatch | null): ClaimAttribution {
  if (speaker) {
    if (speaker.origin === "ai") {
      return {
        origin: "ai",
        speaker: speaker.speaker,
        evidence: `${quoted ? "Quoted " : ""}AI speaker prefix (${speaker.label})`,
      };
    }
    if (speaker.origin === "external") {
      return {
        origin: "external",
        speaker: speaker.speaker,
        evidence: `${quoted ? "Quoted " : ""}external speaker prefix (${speaker.label})`,
      };
    }
    // Explicit personal prefix inside a Markdown blockquote is conflicting — fall back to unknown.
    if (quoted) {
      return {
        origin: "unknown",
        speaker: null,
        evidence: "Conflicting blockquote and personal prefix",
      };
    }
    return {
      origin: "personal",
      speaker: null,
      evidence: `Explicit personal prefix (${speaker.label})`,
    };
  }

  return deriveFromSourceOrigin(sourceOrigin, quoted);
}

const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;

/** Whether a source line is a Markdown blockquote, optionally behind one list marker (`- > text`). */
export function isQuotedLine(raw: string): boolean {
  return /^>\s*/.test(raw.trim().replace(LIST_MARKER, ""));
}

/**
 * What a line with no speaker cue means given only its source's classification. Shared by the importer and by the
 * source-reclassification reapply so both interpret quoting identically.
 */
export function deriveFromSourceOrigin(sourceOrigin: SourceOrigin, quoted: boolean): ClaimAttribution {
  if (quoted) {
    if (sourceOrigin === "external") {
      return { origin: "external", speaker: null, evidence: "Quoted line in external source" };
    }
    return { origin: "unknown", speaker: null, evidence: "Unattributed blockquote" };
  }

  if (sourceOrigin === "personal") {
    return { origin: "personal", speaker: null, evidence: "Inherited from personal source" };
  }
  if (sourceOrigin === "external") {
    return { origin: "external", speaker: null, evidence: "Inherited from external source" };
  }
  return { origin: "unknown", speaker: null, evidence: null };
}

function classify(text: string): { type: NodeType | "frontier"; title: string } | null {
  for (const [pattern, type] of PREFIXES) {
    if (pattern.test(text)) {
      const title = text.replace(pattern, "").trim();
      return title ? { type, title } : null;
    }
  }
  if (/[?？]\s*$/.test(text) && text.length > 3) return { type: "question", title: text };
  return null;
}

function edgeType(parent: NodeType, child: NodeType): EdgeType {
  if (child === "evidence" && parent === "hypothesis") return "supports";
  if (child === "finding" && (parent === "evidence" || parent === "experiment")) return "derived_from";
  return "led_to";
}
