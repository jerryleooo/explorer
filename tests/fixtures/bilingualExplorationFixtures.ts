import type {
  Authorship,
  ClaimOrigin,
  EdgeType,
  ExplorationEdge,
  ExplorationNode,
  FrontierState,
  GenerationType,
  Graph,
  NodeStatus,
  NodeType,
} from "../../src/domain/types";

function makeNode(
  id: string,
  index: number,
  opts: {
    type: NodeType;
    title: string;
    domain: string;
    body?: string;
    status?: NodeStatus;
    stopNote?: string | null;
    claimOrigin?: ClaimOrigin;
    speaker?: string | null;
    authorship?: Authorship;
    generationType?: GenerationType;
    frontier?: Partial<FrontierState> | null;
    x?: number | null;
    y?: number | null;
    pinned?: boolean;
  },
): ExplorationNode {
  const ts = new Date(Date.UTC(2026, 11, 1, 0, index, 0)).toISOString();
  const authorship: Authorship = opts.authorship ?? (opts.claimOrigin === "ai" ? "ai" : "human");
  const generationType: GenerationType = opts.generationType ?? (authorship === "ai" ? "ai_generated" : "human");
  return {
    id,
    proposalId: null,
    type: opts.type,
    title: opts.title,
    body: opts.body ?? "",
    status: opts.status ?? "open",
    stopNote: opts.stopNote ?? null,
    confidence: 0.72,
    domain: opts.domain,
    sourceRefs: [],
    claimAttribution: {
      origin: opts.claimOrigin ?? "personal",
      speaker: opts.speaker ?? null,
      evidence: null,
    },
    x: opts.x ?? null,
    y: opts.y ?? null,
    pinned: opts.pinned ?? false,
    createdAt: ts,
    updatedAt: ts,
    authorship,
    provenance: { generationType },
    approvedByHuman: true,
    approvedAt: ts,
    frontier: opts.frontier
      ? {
          potential: opts.frontier.potential ?? "high",
          uncertainty: opts.frontier.uncertainty ?? "medium",
          nextAction: opts.frontier.nextAction ?? null,
          blockedBy: opts.frontier.blockedBy ?? null,
          reopenCondition: opts.frontier.reopenCondition ?? null,
          lastExploredAt: ts,
          authorship,
          generationType,
          approvedByHuman: true,
        }
      : null,
  };
}

function makeEdge(id: string, index: number, sourceId: string, targetId: string, type: EdgeType): ExplorationEdge {
  const ts = new Date(Date.UTC(2026, 11, 1, 1, index, 0)).toISOString();
  return {
    id,
    proposalId: null,
    sourceId,
    targetId,
    type,
    createdAt: ts,
    authorship: "human",
    provenance: { generationType: "human" },
    approvedByHuman: true,
    approvedAt: ts,
  };
}

/**
 * 42-node canonical bilingual fixture (Spec §11.1):
 * - 3 named domains ("AI Infrastructure", "Product Strategy", "Energy & Compute") + "" ("Unassigned")
 * - 9-level causal exploration spine (ai-1 -> ai-9)
 * - Directed cycles (ai-cycle & ps-cycle), multi-parent findings, cross-domain contradicts/requires/similar_to
 * - Disconnected nodes, 4-char CJK ("算力瓶颈") to 110-char mixed titles
 * - Frontiers, stop reasons, and #3 personal/external/ai/unknown claim attributions.
 */
export function buildBilingual42Fixture(): Graph {
  const D1 = "AI Infrastructure";
  const D2 = "Product Strategy";
  const D3 = "Energy & Compute";

  const nodes: ExplorationNode[] = [
    // Domain 1: AI Infrastructure (9-level causal spine + branches + multi-parent + cycle) — 18 nodes
    makeNode("ai-1", 1, { type: "question", title: "算力瓶颈", domain: D1, claimOrigin: "personal" }),
    makeNode("ai-2", 2, { type: "hypothesis", title: "CoWoS-L 封装产能将在 2027 年前持续限制高端 HBM 供应", domain: D1, claimOrigin: "personal" }),
    makeNode("ai-3", 3, { type: "evidence", title: "TSMC Q4 guidance indicates 2.1x advanced packaging expansion", domain: D1, claimOrigin: "external", speaker: "TSMC IR" }),
    makeNode("ai-4", 4, { type: "experiment", title: "对比 HBM3e 与 HBM4 良率爬坡周期对训练集群交付的影响", domain: D1, claimOrigin: "ai", authorship: "ai" }),
    makeNode("ai-5", 5, { type: "finding", title: "封装测试周期每延迟 4 周，推理集群单位 Token 成本上升约 9.4%", domain: D1, status: "validated", claimOrigin: "personal" }),
    makeNode("ai-6", 6, { type: "hypothesis", title: "KV-Cache 量化 + 异构内存池化可缓解 35% 显存带宽压力", domain: D1, claimOrigin: "mixed", authorship: "mixed" }),
    makeNode("ai-7", 7, { type: "experiment", title: "Run FP8 KV-cache ablation on 128k context Chinese/English long-doc eval suite", domain: D1, claimOrigin: "personal" }),
    makeNode("ai-8", 8, { type: "finding", title: "长上下文召回率在 FP8 下下降 <0.4%，吞吐提升 1.62x", domain: D1, status: "validated", claimOrigin: "personal" }),
    makeNode("ai-9", 9, {
      type: "opportunity",
      title: "为本地优先推理引擎构建混合 FP8 + NVMe 分层缓存架构以降低中小团队部署门槛 (Long-context hybrid inference opportunity)",
      domain: D1,
      claimOrigin: "personal",
      frontier: { potential: "high", uncertainty: "medium", nextAction: "Benchmark llama.cpp vs vLLM tiered cache" },
    }),
    // Secondary branches & multi-parent synthesis in D1
    makeNode("ai-10", 10, { type: "evidence", title: "SK Hynix HBM3e 12-Hi 良率突破 78%", domain: D1, claimOrigin: "external", speaker: "SupplyChain Daily" }),
    makeNode("ai-11", 11, { type: "finding", title: "多源封装与内存良率交叉验证：2026H2 供需缺口仍为 14%", domain: D1, claimOrigin: "personal" }), // multi-parent (ai-3, ai-10, ai-4)
    makeNode("ai-12", 12, { type: "hypothesis", title: "光互连 CPO 可在 2027 替代铜缆集群背板", domain: D1, status: "parked", stopNote: "Cost per port still 3.2x copper", claimOrigin: "unknown" }),
    makeNode("ai-13", 13, { type: "question", title: "推理芯片自研 ASIC 的软件栈迁移成本是否被低估？", domain: D1, claimOrigin: "personal", frontier: { nextAction: "Interview 3 infra leads" } }),
    makeNode("ai-14", 14, { type: "evidence", title: "CUDA kernel migration accounts for 62% of total switch cost", domain: D1, claimOrigin: "external", speaker: "SemiAnalysis" }),
    makeNode("ai-15", 15, { type: "hypothesis", title: "Triton + MLIR 编译器统一层可压缩迁移周期至 6 周", domain: D1, claimOrigin: "ai", authorship: "ai" }),
    makeNode("ai-16", 16, { type: "finding", title: "编译器抽象会掩盖硬件拓扑细节导致峰值利用率下降", domain: D1, status: "rejected", stopNote: "Disproved on custom attention kernels", claimOrigin: "personal" }),
    makeNode("ai-17", 17, { type: "question", title: "闭环反馈：硬件利用率变化如何反向重塑编译器优化目标？", domain: D1, claimOrigin: "personal" }), // cycle back-edge target
    makeNode("ai-18", 18, { type: "opportunity", title: "边缘端 NPU 协同调度框架", domain: D1, status: "blocked", stopNote: "Waiting for vendor SDK", frontier: { blockedBy: "Vendor NPU runtime" } }),

    // Domain 2: Product Strategy — 11 nodes
    makeNode("ps-1", 19, { type: "question", title: "研究者为什么放弃传统的线形聊天与笔记软件？", domain: D2, claimOrigin: "personal" }),
    makeNode("ps-2", 20, { type: "hypothesis", title: "Graph-First + Diff-as-Feedback 能让复杂长期调研保持心智地图稳定", domain: D2, claimOrigin: "personal" }),
    makeNode("ps-3", 21, { type: "evidence", title: "User interviews: 8/10 researchers lose track of open questions after week 2", domain: D2, claimOrigin: "external", speaker: "User Study #4" }),
    makeNode("ps-4", 22, { type: "experiment", title: "对比大纲视图与空间地图在 50+ 节点双语材料回溯中的检索耗时", domain: D2, claimOrigin: "personal" }),
    makeNode("ps-5", 23, { type: "finding", title: "空间记忆锚点使跨周复盘定位速度提升 2.4 倍", domain: D2, status: "validated", claimOrigin: "personal" }),
    makeNode("ps-6", 24, { type: "opportunity", title: "基于语义缩放的地图式知识总览（L1 域聚簇 → L4 证据详情）", domain: D2, frontier: { potential: "high", uncertainty: "low", nextAction: "Validate 1,000-node semantic zoom" } }),
    makeNode("ps-7", 25, { type: "hypothesis", title: "多视图投影（Exploration / Diff / Frontier）无需复制底层图数据", domain: D2, claimOrigin: "personal" }),
    makeNode("ps-8", 26, { type: "evidence", title: "Canonical entity IDs prevent review drift across proposal commits", domain: D2, claimOrigin: "ai", authorship: "ai" }),
    makeNode("ps-9", 27, { type: "finding", title: "低噪音卡片 + 渐进边标签显著降低阅读认知负荷", domain: D2, claimOrigin: "personal" }),
    makeNode("ps-10", 28, { type: "hypothesis", title: "纯自动力导向布局会破坏用户的空间记忆", domain: D2, status: "validated", claimOrigin: "personal" }),
    makeNode("ps-11", 29, { type: "question", title: "如何平衡 AI 增量提取与人类手动排布的控制权？", domain: D2, frontier: { nextAction: "Test pinned hard constraints" } }),

    // Domain 3: Energy & Compute — 8 nodes
    makeNode("ec-1", 30, { type: "question", title: "数据中心电力接入审批是否正在成为 AI 扩张的第一约束？", domain: D3, claimOrigin: "personal" }),
    makeNode("ec-2", 31, { type: "evidence", title: "US PJM interconnection queue median wait reached 54 months", domain: D3, claimOrigin: "external", speaker: "FERC Report" }),
    makeNode("ec-3", 32, { type: "hypothesis", title: "液冷微电网 + 储能削峰可将单机柜功率密度提升至 120kW", domain: D3, claimOrigin: "personal" }),
    makeNode("ec-4", 33, { type: "experiment", title: "模拟华东峰谷电价下分布式推理任务迁移的综合能耗", domain: D3, claimOrigin: "ai", authorship: "ai" }),
    makeNode("ec-5", 34, { type: "finding", title: "跨区潮汐调度可降低 22% 推理电费，但受限于网络延迟 SLA", domain: D3, status: "validated", claimOrigin: "personal" }),
    makeNode("ec-6", 35, { type: "opportunity", title: "推理能耗感知路由器（Energy-Aware Inference Router）", domain: D3, frontier: { potential: "medium", uncertainty: "high", nextAction: "Measure tail latency penalty" } }),
    makeNode("ec-7", 36, { type: "hypothesis", title: "核电小型模块化反应堆 (SMR) 2029 年前难以规模商用", domain: D3, status: "low_roi", stopNote: "Too long horizon", claimOrigin: "unknown" }),
    makeNode("ec-8", 37, { type: "finding", title: "本地边缘推理大幅降低数据中心电网集中冲击", domain: D3, claimOrigin: "personal" }),

    // Unassigned domain (domain: "") + Disconnected nodes — 5 nodes (total = 18 + 11 + 8 + 5 = 42)
    makeNode("un-1", 38, { type: "question", title: "未归类灵感：跨学科类比在科研假设生成中的作用", domain: "", claimOrigin: "unknown" }),
    makeNode("un-2", 39, { type: "evidence", title: "Unassigned note: Citation graphs show weak ties trigger breakthroughs", domain: "", claimOrigin: "external", speaker: "Nature 2025" }),
    makeNode("un-3", 40, { type: "hypothesis", title: "孤立观察节点（无连边测试）", domain: "", claimOrigin: "personal" }),
    makeNode("un-4", 41, { type: "finding", title: "独立备忘：多语言术语对齐表", domain: D2, claimOrigin: "unknown" }),
    makeNode("un-5", 42, { type: "opportunity", title: "独立草稿：离线 SQLite 同步快照", domain: "", frontier: { nextAction: "Scope sync format" } }),
  ];

  let ei = 1;
  const e = (s: string, t: string, type: EdgeType) => makeEdge(`e-${ei++}`, ei, s, t, type);

  const edges: ExplorationEdge[] = [
    // 9-level primary causal spine in AI Infrastructure
    e("ai-1", "ai-2", "led_to"),
    e("ai-2", "ai-3", "supports"),
    e("ai-3", "ai-4", "led_to"),
    e("ai-4", "ai-5", "derived_from"),
    e("ai-5", "ai-6", "led_to"),
    e("ai-6", "ai-7", "led_to"),
    e("ai-7", "ai-8", "supports"),
    e("ai-8", "ai-9", "led_to"),

    // Branches + multi-parent synthesis in AI Infrastructure
    e("ai-2", "ai-10", "led_to"),
    e("ai-3", "ai-11", "supports"),
    e("ai-10", "ai-11", "supports"),
    e("ai-4", "ai-11", "derived_from"),
    e("ai-2", "ai-12", "led_to"),
    e("ai-1", "ai-13", "led_to"),
    e("ai-13", "ai-14", "supports"),
    e("ai-14", "ai-15", "led_to"),
    e("ai-15", "ai-16", "contradicts"),
    e("ai-16", "ai-17", "led_to"),
    // Directed cycle in D1: ai-17 -> ai-15 -> ai-16 -> ai-17
    e("ai-17", "ai-15", "requires"),
    e("ai-8", "ai-18", "led_to"),

    // Product Strategy branches + cycle
    e("ps-1", "ps-2", "led_to"),
    e("ps-3", "ps-2", "supports"),
    e("ps-2", "ps-4", "led_to"),
    e("ps-4", "ps-5", "derived_from"),
    e("ps-5", "ps-6", "led_to"),
    e("ps-2", "ps-7", "led_to"),
    e("ps-8", "ps-7", "supports"),
    e("ps-5", "ps-9", "supports"),
    e("ps-7", "ps-9", "led_to"), // multi-parent ps-9
    e("ps-10", "ps-2", "supports"),
    e("ps-7", "ps-11", "led_to"),
    e("ps-11", "ps-2", "similar_to"), // cycle back-edge in D2

    // Energy & Compute branches
    e("ec-1", "ec-2", "supports"),
    e("ec-1", "ec-3", "led_to"),
    e("ec-3", "ec-4", "led_to"),
    e("ec-4", "ec-5", "derived_from"),
    e("ec-5", "ec-6", "led_to"),
    e("ec-2", "ec-7", "led_to"),
    e("ec-5", "ec-8", "derived_from"),

    // Unassigned mini-branch (un-3, un-4, un-5 stay intentionally disconnected!)
    e("un-1", "un-2", "supports"),

    // Cross-domain links (contradicts, requires, similar_to)
    e("ec-2", "ai-2", "requires"),
    e("ec-5", "ai-9", "contradicts"),
    e("ai-9", "ec-8", "supports"),
    e("ai-9", "ps-6", "similar_to"),
    e("ps-6", "ai-18", "requires"),
  ];

  return { nodes, edges };
}

/**
 * 120-node extended bilingual fixture for medium-scale focused neighborhood navigation (Spec §11.1 AC1).
 */
export function buildBilingual120Fixture(): Graph {
  const base = buildBilingual42Fixture();
  const nodes = [...base.nodes];
  const edges = [...base.edges];

  const domains = ["AI Infrastructure", "Product Strategy", "Energy & Compute", "Systems Biology", ""];
  const types: NodeType[] = ["question", "hypothesis", "evidence", "experiment", "finding", "opportunity"];
  const edgeTypes: EdgeType[] = ["led_to", "supports", "derived_from", "requires", "contradicts", "similar_to"];

  const anchorIds = ["ai-5", "ai-9", "ai-11", "ps-5", "ps-6", "ec-5", "ec-6", "un-1"];
  let idx = nodes.length + 1;
  let edgeIdx = edges.length + 1;

  for (let i = 0; i < 78; i++) {
    const dom = domains[i % domains.length]!;
    const id = `ext-${i + 1}`;
    const isCjk = i % 2 === 0;
    const title = isCjk
      ? `扩展研究分支 #${i + 1}：${dom || "未归类"}领域深度推理验证节点`
      : `Extended branch #${i + 1}: deep verification claim in ${dom || "Unassigned"}`;
    nodes.push(
      makeNode(id, idx++, {
        type: types[i % types.length]!,
        title,
        domain: dom,
        claimOrigin: i % 4 === 0 ? "external" : i % 4 === 1 ? "ai" : i % 4 === 2 ? "personal" : "unknown",
        frontier: i % 9 === 0 ? { potential: "high", uncertainty: "medium", nextAction: `Follow up #${i + 1}` } : null,
      }),
    );

    if (i % 13 !== 0) {
      // Attach either to previous ext node (forming deep chains) or to an existing anchor
      const parentId = i >= 3 && i % 3 !== 0 ? `ext-${i - 1}` : anchorIds[i % anchorIds.length]!;
      edges.push(makeEdge(`ext-e-${edgeIdx++}`, edgeIdx, parentId, id, edgeTypes[i % edgeTypes.length]!));
    }
    // Add occasional multi-parent & cross-domain links
    if (i > 10 && i % 11 === 0) {
      edges.push(makeEdge(`ext-xp-${edgeIdx++}`, edgeIdx, `ext-${i - 7}`, id, "similar_to"));
    }
  }

  return { nodes, edges };
}
