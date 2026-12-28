import type { PerspectiveBucket } from "../src/domain/attribution";
import type { Authorship, ClaimAttribution, ClaimOrigin, EdgeType, GenerationType, Level, NodeStatus, NodeType, PerspectiveView, SourceOrigin } from "../src/domain/types";
import { CHANGE_TYPES, CHANGE_TYPE_META, changeTypeOf, type ChangeType, type LayeredChange } from "../src/domain/diffView";
import { currentLang, localized } from "./conversation/i18n";
import { getMessages } from "./messages";

export const NODE_TYPE_LABEL: Record<NodeType, string> = localized(
  {
  question: "Question",
  hypothesis: "Hypothesis",
  evidence: "Evidence",
  experiment: "Experiment",
  finding: "Finding",
  opportunity: "Opportunity",
},
  { question: "问题", hypothesis: "假设", evidence: "证据", experiment: "实验", finding: "发现", opportunity: "机会" },
);

export const EDGE_TYPE_LABEL: Record<EdgeType, string> = localized(
  {
  led_to: "led to",
  supports: "supports",
  contradicts: "contradicts",
  derived_from: "derived from",
  requires: "requires",
  blocked_by: "blocked by",
  similar_to: "similar to",
},
  { led_to: "引出", supports: "支持", contradicts: "反驳", derived_from: "源自", requires: "需要", blocked_by: "受阻于", similar_to: "类似于" },
);

export const STATUS_LABEL: Record<NodeStatus, string> = localized(
  {
  open: "Open",
  validated: "Validated",
  rejected: "Rejected",
  blocked: "Blocked",
  parked: "Parked",
  low_roi: "Low ROI",
  needs_more_evidence: "Needs evidence",
},
  { open: "开放", validated: "已验证", rejected: "已否定", blocked: "受阻", parked: "搁置", low_roi: "低回报", needs_more_evidence: "需要更多证据" },
);

export const LEVEL_LABEL: Record<Level, string> = localized(
  { low: "Low", medium: "Medium", high: "High" },
  { low: "低", medium: "中", high: "高" },
);

export function relativeTime(iso: string, now = Date.now()): string {
  const m = getMessages();
  const minutes = Math.round((now - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return m.relJustNow;
  if (minutes < 60) return m.relMinutes(minutes);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return m.relHours(hours);
  const days = Math.round(hours / 24);
  if (days < 60) return m.relDays(days);
  return m.relMonths(Math.round(days / 30));
}

/** True when typing in a form field, so single-key shortcuts should not fire. */
export function isEditingText(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

export const GENERATION_LABEL: Record<GenerationType, string> = localized(
  {
  human: "Written by you",
  ai_extracted: "AI extracted",
  ai_generated: "AI generated",
  ai_transformed: "AI summarized",
  import: "Structural import",
  external_source: "External source",
},
  { human: "你撰写", ai_extracted: "AI 提取", ai_generated: "AI 生成", ai_transformed: "AI 概括", import: "结构化导入", external_source: "外部来源" },
);

export const AUTHORSHIP_LABEL: Record<Authorship, string> = localized(
  { human: "You", ai: "AI", mixed: "You + AI" },
  { human: "你", ai: "AI", mixed: "你 + AI" },
);

/** Lightweight marks instead of loud colours: ✦ AI generated, ✦· mixed. */
export function authorshipMark(authorship: Authorship): string {
  return authorship === "ai" ? "✦" : authorship === "mixed" ? "✦·" : "";
}

export { guessSourceKind } from "../src/domain/guessSourceKind";

export const SOURCE_ORIGIN_LABEL: Record<SourceOrigin, string> = localized(
  { personal: "My thinking", external: "External material", mixed: "Mixed", unknown: "Unspecified (unknown)" },
  { personal: "我的想法", external: "外部资料", mixed: "混合", unknown: "未标注（未知）" },
);

export const CLAIM_ORIGIN_LABEL: Record<ClaimOrigin, string> = localized(
  { personal: "My thinking", external: "External", ai: "AI suggestion", mixed: "Mixed", unknown: "Unknown" },
  { personal: "我的想法", external: "外部", ai: "AI 建议", mixed: "混合", unknown: "未知" },
);

export function formatClaimAttribution(attr: ClaimAttribution): string {
  const base = CLAIM_ORIGIN_LABEL[attr.origin];
  return attr.speaker ? `${base} · ${attr.speaker}` : base;
}

/** How a perspective reads in a confirmation: "External · Analyst (SemiAnalysis)" or "My thinking". */
export function formatPerspective(view: PerspectiveView): string {
  const base = CLAIM_ORIGIN_LABEL[view.origin];
  return view.speaker ? `${base} · ${view.speaker}` : base;
}

export const PERSPECTIVE_LABEL: Record<PerspectiveBucket, string> = localized(
  { personal: "My thinking", external: "External perspectives", ai: "AI suggestions", other: "Mixed / unknown" },
  { personal: "我的想法", external: "外部观点", ai: "AI 建议", other: "混合 / 未知" },
);

/** Compact form for the map status line. */
export const PERSPECTIVE_SHORT_LABEL: Record<PerspectiveBucket, string> = localized(
  { personal: "My thinking", external: "External", ai: "AI", other: "Mixed / unknown" },
  { personal: "我的想法", external: "外部", ai: "AI", other: "混合 / 未知" },
);

export const PERSPECTIVE_LEGEND: Record<PerspectiveBucket, string> = localized(
  { personal: "Claims you hold yourself", external: "Claims from other people or publications", ai: "Claims an AI proposed", other: "Blended or unattributed claims" },
  { personal: "你自己持有的观点", external: "来自他人或出版物的观点", ai: "AI 提出的观点", other: "混合或未标明出处的观点" },
);

const ZH_CHANGE_TYPE: Record<ChangeType, { label: string; plural: string; singular: string }> = {
  "node-added": { label: "新增", plural: "个节点新增", singular: "个节点新增" },
  "node-changed": { label: "修改", plural: "个节点被修改", singular: "个节点被修改" },
  "node-removed": { label: "删除", plural: "个节点被删除", singular: "个节点被删除" },
  "node-merged": { label: "合并", plural: "个节点被合并", singular: "个节点被合并" },
  "link-added": { label: "新连接", plural: "条已有节点之间的新连接", singular: "条已有节点之间的新连接" },
  "edge-added": { label: "新关系", plural: "条关系新增", singular: "条关系新增" },
  "edge-changed": { label: "关系变化", plural: "条关系被修改", singular: "条关系被修改" },
  "edge-removed": { label: "关系删除", plural: "条关系被删除", singular: "条关系被删除" },
  "frontier-opened": { label: "已开启", plural: "个前沿被开启", singular: "个前沿被开启" },
  "frontier-reopened": { label: "已重新开启", plural: "个前沿被重新开启", singular: "个前沿被重新开启" },
  "frontier-resolved": { label: "已解决", plural: "个前沿已解决", singular: "个前沿已解决" },
  "frontier-changed": { label: "前沿变化", plural: "个前沿被修改", singular: "个前沿被修改" },
  "source-added": { label: "新增来源", plural: "个来源被附加", singular: "个来源被附加" },
  "source-changed": { label: "来源移动", plural: "个来源被移动", singular: "个来源被移动" },
  "source-removed": { label: "来源移除", plural: "个来源被移除", singular: "个来源被移除" },
};
const EN_SINGULAR: Record<ChangeType, string> = {
  "node-added": "node added", "node-changed": "node changed", "node-removed": "node removed", "node-merged": "node merged",
  "link-added": "new link between existing nodes", "edge-added": "relation added", "edge-changed": "relation changed", "edge-removed": "relation removed",
  "frontier-opened": "frontier opened", "frontier-reopened": "frontier reopened", "frontier-resolved": "frontier resolved", "frontier-changed": "frontier changed",
  "source-added": "source attached", "source-changed": "source moved", "source-removed": "source removed",
};

/** Glyph and wording of one kind of change, in the active language. */
export function changeTypeMeta(type: ChangeType): { glyph: string; label: string; plural: string } {
  const en = CHANGE_TYPE_META[type];
  return currentLang() === "zh" ? { glyph: en.glyph, label: ZH_CHANGE_TYPE[type].label, plural: ZH_CHANGE_TYPE[type].plural } : en;
}

/** "3 nodes added · 1 relation changed", per kind, in the active language. */
export function summaryLines(changes: readonly LayeredChange[]): Array<{ type: ChangeType; count: number; text: string }> {
  const ids = new Map<ChangeType, Set<string>>();
  for (const { change } of changes) {
    const type = changeTypeOf(change);
    const set = ids.get(type) ?? new Set<string>();
    set.add(change.changeId);
    ids.set(type, set);
  }
  return CHANGE_TYPES.flatMap((type) => {
    const count = ids.get(type)?.size ?? 0;
    if (!count) return [];
    const text = currentLang() === "zh" ? `${count} ${ZH_CHANGE_TYPE[type].singular}` : `${count} ${count === 1 ? EN_SINGULAR[type] : CHANGE_TYPE_META[type].plural}`;
    return [{ type, count, text }];
  });
}
