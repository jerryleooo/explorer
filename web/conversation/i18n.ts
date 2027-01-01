import { useCallback, useEffect, useState } from "react";
import type { DiffSummary } from "../../src/domain/types";

export type Lang = "en" | "zh";
const KEY = "explorer.lang";

/** The language in effect right now, for code that is not a hook (label maps, formatters). `useLang` keeps it current. */
let current: Lang = "en";
export const currentLang = (): Lang => current;

/** A label map that reads whichever language is active at lookup time. The app is not remounted on a language change: the root re-renders in place, and memoised values that bake in text depend on `useMessages()`. */
export function localized<K extends string>(en: Record<K, string>, zh: Record<K, string>): Record<K, string> {
  return new Proxy(en, { get: (target, key) => (current === "zh" ? zh : target)[key as K] });
}

const hasCjk = (text: string) => /[㐀-鿿]/.test(text);

export function initialLang(): Lang {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === "en" || stored === "zh") return stored;
  } catch {
    /* storage unavailable */
  }
  return typeof navigator !== "undefined" && navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
}

current = initialLang();

/** Every mounted `useLang` follows a change, so the overflow menu's Language item and the Capture panel never disagree. */
const langListeners = new Set<(lang: Lang) => void>();

export function useLang(): [Lang, (lang: Lang) => void] {
  const [lang, setLang] = useState<Lang>(() => current);
  useEffect(() => {
    langListeners.add(setLang);
    return () => {
      langListeners.delete(setLang);
    };
  }, []);
  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    try {
      localStorage.setItem(KEY, lang);
    } catch {
      /* ignore */
    }
  }, [lang]);
  const set = useCallback((next: Lang) => {
    current = next;
    for (const listener of langListeners) listener(next);
  }, []);
  return [lang, set];
}

/** Summary templates follow the input text when it is clearly Chinese, otherwise the UI language (§9). */
export function langForText(text: string, ui: Lang): Lang {
  return hasCjk(text) ? "zh" : ui;
}

const EN = {
  panelTitle: "Conversation",
  collapse: "Hide conversation",
  expand: "Show conversation",
  yourInput: "Your input",
  assistant: "Assistant · not in your map",
  committed: "Committed to your map",
  empty: "Paste notes, a transcript, or attach files. What you send becomes a draft to review — nothing changes in your map until you accept it.",
  addToMap: "Add to map",
  ask: "Ask",
  askPlaceholder: "Ask about your map…",
  sendAsk: "Ask",
  modeAskAi: "AI answer (agentaab)",
  modeAskOff: "No AI — matching items from your map",
  includeDrafts: "Include pending drafts (not accepted)",
  answering: "Looking through your map…",
  askAnswered: "Answered",
  answerPartial: "Partly answered",
  answerNone: "Not on your map",
  answerSection: "Answer",
  fromYourMap: "From your map",
  relatedContext: "Related, not an answer",
  inferenceLabel: "Inference — not from your map",
  unknownLabel: "Unknown",
  draftLabel: "Draft — not accepted",
  draftAsOf: (n: number) => `draft as of review #${n}`,
  conflictingEvidence: "Conflicting evidence",
  howChecked: "How this was checked",
  checkedSummary: (kept: number, dropped: number) => `${kept} cited passage${kept === 1 ? "" : "s"} verified word for word${dropped ? `; ${dropped} could not be verified and ${dropped === 1 ? "was" : "were"} left out or shown as related` : ""}.`,
  addToMapFollowUp: "Add to map…",
  openClaim: "Open claim",
  draftLimits: (omitted: number, unread: number) => `Drafts: ${omitted} pending change${omitted === 1 ? "" : "s"} did not fit and ${unread} proposal${unread === 1 ? " was" : "s were"} not read.`,
  claimAsQuoted: (n: number) => `This claim as it stood at revision ${n}, when the answer was given`,
  claimNowChanged: "It has changed since.",
  claimNowSame: "It is unchanged on the map now.",
  claimNowGone: "It is no longer on the map.",
  openCurrentClaim: "Open the current claim",
  answerAsOf: (n: number) => `From an answer given at revision ${n}`,
  answerMaterialName: (n: number) => `Answer to question ${n}.md`,
  atLines: (a: number, b: number) => (a === b ? `line ${a}` : `lines ${a}–${b}`),
  askKept: "Your question was kept.",
  noAiLabel: "AI answer unavailable — matching items from your map",
  modeStructural: "Structural import (no AI) — only reads explicitly labelled lines",
  modeAi: "AI (agentaab)",
  modeAiOff: "Structural import (no AI)",
  composerPlaceholder: "Paste notes or a conversation, or describe what to add…",
  refinePlaceholder: "Optional: what should change in this draft?",
  attach: "Attach files",
  dropHint: "Drop .md / .txt files here",
  origin: "Origin",
  originUnknown: "Unspecified",
  originPersonal: "My thinking",
  originExternal: "External",
  originMixed: "Mixed",
  textOrigin: "Origin of the text",
  remove: "Remove",
  wontBeRead: "won't be read",
  notRead: "Not read",
  context: "Context",
  removeContext: "Remove context",
  filesExpandUnder: (title: string) => `Files will expand into nodes under “${title}”.`,
  send: "Send",
  sendAdd: "Add to map",
  sending: "Sending…",
  reading: "Reading your material…",
  cancel: "Cancel",
  retry: "Retry",
  editResend: "Edit & resend",
  sendStructural: "Send with structural import instead",
  inputKept: "Your input was kept.",
  openSource: "Open source",
  review: "Review",
  refine: "Refine…",
  discard: "Discard",
  refining: "Refining draft from turn",
  stopRefining: "Stop refining",
  pendingDrafts: "Pending drafts",
  noDrafts: "No pending drafts",
  draft: "Draft",
  changes: (n: number) => `${n} change${n === 1 ? "" : "s"}`,
  staleBanner: (base: number, head: number) => `Based on rev ${base} · map is now rev ${head}`,
  stale: "Stale",
  alsoIn: (n: number) => `also proposed in Draft #${n}`,
  noChange: "No change",
  cancelled: "Cancelled",
  failed: "Failed",
  expired: "This is taking longer than expected.",
  superseded: "Superseded by a newer draft",
  accepted: (rev: number | null) => (rev === null ? "Accepted" : `Accepted rev ${rev}`),
  partial: (done: number, total: number, rev: number) => `${done} of ${total} accepted · rev ${rev}`,
  committedMarker: (rev: number, accepted: number, total: number) => `Committed rev ${rev} · ${accepted} of ${total} changes`,
  discarded: "Discarded",
  structuralNote: "Structural mode only adds what is explicitly labelled; it does not rewrite existing claims.",
  nothingChanges: "Nothing changes in your map until you accept it.",
  proposed: "Proposed",
  updatedDraft: "Updated the draft",
  newClaims: (n: number) => `${n} new claim${n === 1 ? "" : "s"}`,
  newLinks: (n: number) => `${n} new link${n === 1 ? "" : "s"}`,
  existingLinks: (n: number) => `${n} link${n === 1 ? "" : "s"} between existing claims`,
  addedSources: (n: number) => `${n} added source${n === 1 ? "" : "s"}`,
  changedClaims: (n: number) => `${n} changed claim${n === 1 ? "" : "s"}`,
  noChangeLead: "No changes to propose.",
  alreadyIn: "Already in your map:",
  nothingFound: "No new claims were found in this input.",
  notes: "Notes",
  tooLarge: "This submission is over the size limits. Nothing was sent.",
  nothingReadable: "There is nothing readable in this submission.",
  tooManyItems: "Too many items.",
  networkError: "Couldn't reach the server. Your text is kept; sending again is safe.",
  notReached: "Not sent yet",
  language: "Language",
  aiFailed: "AI organizing failed",
  noAiClaim: "No semantic AI analysis was performed.",
  sendFailedKept: "Your text and attachments are kept below.",
  turn: "Turn",
  rev: "rev",
  openDraftPage: "Open draft",
  justNow: "just now",
  minutesAgo: (n: number) => `${n} min ago`,
  hoursAgo: (n: number) => `${n} h ago`,
  daysAgo: (n: number) => `${n} d ago`,
  chargedPossibly: "The AI call may already have been charged.",
  attempt: (n: number) => `Attempt ${n}`,
};

type Strings = typeof EN;

const ZH: Strings = {
  panelTitle: "对话",
  collapse: "收起对话",
  expand: "打开对话",
  yourInput: "你的输入",
  assistant: "助手 · 不在你的地图中",
  committed: "已写入你的地图",
  empty: "粘贴笔记、对话记录，或附上文件。发送的内容会先变成待审阅的草稿——接受之前，你的地图不会改变。",
  addToMap: "加入地图",
  ask: "提问",
  askPlaceholder: "就你的地图提问……",
  sendAsk: "提问",
  modeAskAi: "AI 回答（agentaab）",
  modeAskOff: "不用 AI——列出地图中匹配的内容",
  includeDrafts: "包含待审阅草稿（尚未接受）",
  answering: "正在查找你的地图……",
  askAnswered: "已回答",
  answerPartial: "部分回答",
  answerNone: "地图中没有",
  answerSection: "回答",
  fromYourMap: "来自你的地图",
  relatedContext: "相关内容，并非答案",
  inferenceLabel: "推断——不是地图中的内容",
  unknownLabel: "未知",
  draftLabel: "草稿——尚未接受",
  draftAsOf: (n: number) => `草稿，截至审阅 #${n}`,
  conflictingEvidence: "相互矛盾的证据",
  howChecked: "核对方式",
  checkedSummary: (kept: number, dropped: number) => `${kept} 处引用已逐字核对${dropped ? `；${dropped} 处无法核对，已省略或仅作相关内容显示` : ""}。`,
  addToMapFollowUp: "加入地图……",
  openClaim: "打开观点",
  draftLimits: (omitted: number, unread: number) => `草稿：${omitted} 项待定修改未纳入，${unread} 个提案未读取。`,
  claimAsQuoted: (n: number) => `回答给出时（第 ${n} 版）这条观点的样子`,
  claimNowChanged: "之后已被修改。",
  claimNowSame: "在当前地图上没有变化。",
  claimNowGone: "已不在当前地图上。",
  openCurrentClaim: "打开当前观点",
  answerAsOf: (n: number) => `来自第 ${n} 版时给出的回答`,
  answerMaterialName: (n: number) => `对问题 ${n} 的回答.md`,
  atLines: (a: number, b: number) => (a === b ? `第 ${a} 行` : `第 ${a}–${b} 行`),
  askKept: "你的问题已保留。",
  noAiLabel: "AI 回答不可用——以下是地图中匹配的内容",
  modeStructural: "结构化导入（无 AI）——只读取带明确标签的行",
  modeAi: "AI（agentaab）",
  modeAiOff: "结构化导入（无 AI）",
  composerPlaceholder: "粘贴笔记或对话，或说明要添加什么……",
  refinePlaceholder: "可选：这份草稿需要怎样修改？",
  attach: "添加文件",
  dropHint: "把 .md / .txt 文件拖到这里",
  origin: "来源",
  originUnknown: "未标注",
  originPersonal: "我的想法",
  originExternal: "外部资料",
  originMixed: "混合",
  textOrigin: "文本来源",
  remove: "移除",
  wontBeRead: "不会被读取",
  notRead: "未读取",
  context: "上下文",
  removeContext: "移除上下文",
  filesExpandUnder: (title) => `文件会展开成「${title}」的下级节点。`,
  send: "发送",
  sendAdd: "加入地图",
  sending: "发送中……",
  reading: "正在阅读你的材料……",
  cancel: "取消",
  retry: "重试",
  editResend: "编辑后重发",
  sendStructural: "改用结构化导入发送",
  inputKept: "你的输入已保留。",
  openSource: "查看原文",
  review: "审阅",
  refine: "修改草稿……",
  discard: "丢弃",
  refining: "正在修改来自这一轮的草稿",
  stopRefining: "不再修改",
  pendingDrafts: "待审阅的草稿",
  noDrafts: "没有待审阅的草稿",
  draft: "草稿",
  changes: (n) => `${n} 处改动`,
  staleBanner: (base, head) => `基于版本 ${base} · 地图现在是版本 ${head}`,
  stale: "已过期",
  alsoIn: (n) => `草稿 #${n} 中也提出了`,
  noChange: "无变化",
  cancelled: "已取消",
  failed: "失败",
  expired: "耗时比预期更长。",
  superseded: "已被更新的草稿取代",
  accepted: (rev) => (rev === null ? "已接受" : `已接受 · 版本 ${rev}`),
  partial: (done, total, rev) => `已接受 ${done}/${total} · 版本 ${rev}`,
  committedMarker: (rev, accepted, total) => `已提交版本 ${rev} · ${accepted}/${total} 处改动`,
  discarded: "已丢弃",
  structuralNote: "结构化模式只会添加带明确标签的内容，不会改写已有观点。",
  nothingChanges: "接受之前，你的地图不会改变。",
  proposed: "已提出",
  updatedDraft: "已更新草稿",
  newClaims: (n) => `${n} 个新观点`,
  newLinks: (n) => `${n} 条新连接`,
  existingLinks: (n) => `${n} 条已有观点之间的连接`,
  addedSources: (n) => `${n} 个新增来源`,
  changedClaims: (n) => `${n} 个被修改的观点`,
  noChangeLead: "没有需要提出的改动。",
  alreadyIn: "已在你的地图中：",
  nothingFound: "这份输入里没有发现新的观点。",
  notes: "说明",
  tooLarge: "提交内容超出大小限制，没有发送任何内容。",
  nothingReadable: "这次提交中没有可读取的内容。",
  tooManyItems: "条目过多。",
  networkError: "无法连接服务器。你的文本已保留，可以放心再次发送。",
  notReached: "尚未发送",
  language: "语言",
  aiFailed: "AI 整理失败",
  noAiClaim: "未进行任何 AI 语义分析。",
  sendFailedKept: "你的文本和附件保留在下方。",
  turn: "第",
  rev: "版本",
  openDraftPage: "打开草稿",
  justNow: "刚刚",
  minutesAgo: (n) => `${n} 分钟前`,
  hoursAgo: (n) => `${n} 小时前`,
  daysAgo: (n) => `${n} 天前`,
  chargedPossibly: "这次 AI 调用可能已经计费。",
  attempt: (n) => `第 ${n} 次尝试`,
};

export const STRINGS: Record<Lang, Strings> = { en: EN, zh: ZH };
export type T = Strings;

export function describeSummary(summary: DiffSummary, t: T): string {
  return [
    summary.nodesAdded ? t.newClaims(summary.nodesAdded) : "",
    summary.edgesAdded ? t.newLinks(summary.edgesAdded) : "",
    summary.linksBetweenExisting ? t.existingLinks(summary.linksBetweenExisting) : "",
    summary.sourcesAttached ? t.addedSources(summary.sourcesAttached) : "",
    summary.nodesChanged ? t.changedClaims(summary.nodesChanged) : "",
  ]
    .filter(Boolean)
    .join(lang(t) === "zh" ? "，" : ", ");
}

const lang = (t: T): Lang => (t === ZH ? "zh" : "en");

export function timeAgo(iso: string, t: T, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return t.justNow;
  if (s < 3600) return t.minutesAgo(Math.round(s / 60));
  if (s < 86400) return t.hoursAgo(Math.round(s / 3600));
  return t.daysAgo(Math.round(s / 86400));
}
