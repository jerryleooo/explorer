/**
 * Canonical Chinese/English exploration fixtures (spec §11.1). Everything is deterministic:
 * no clocks and no random numbers.
 */
import type { Attribution, ClaimOrigin, EdgeType, ExplorationEdge, ExplorationNode, Graph, NodeStatus, NodeType } from "../../src/domain/types";

const HUMAN: Attribution = { authorship: "human", provenance: { generationType: "human" }, approvedByHuman: true, approvedAt: null };

export const INFERENCE = "推理成本 Inference";
export const PACKAGING = "先进封装 Packaging";
export const POWER = "Data Center Power";

const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();

interface Extra {
  status?: NodeStatus;
  stopNote?: string;
  frontier?: string;
  claim?: ClaimOrigin;
}

type NodeSpec = [id: string, type: NodeType, title: string, domain: string, extra?: Extra];
type EdgeSpec = [source: string, target: string, type?: EdgeType];

export function buildGraph(nodes: NodeSpec[], edges: EdgeSpec[]): Graph {
  return {
    nodes: nodes.map(([id, type, title, domain, extra = {}], i): ExplorationNode => ({
      id,
      proposalId: null,
      ...HUMAN,
      type,
      title,
      body: "",
      status: extra.status ?? "open",
      stopNote: extra.stopNote ?? null,
      confidence: null,
      domain,
      sourceRefs: [],
      claimAttribution: { origin: extra.claim ?? "personal", speaker: null, evidence: null },
      x: null,
      y: null,
      pinned: false,
      createdAt: at(i),
      updatedAt: at(i),
      frontier: extra.frontier
        ? {
            potential: "high",
            uncertainty: "medium",
            nextAction: extra.frontier,
            blockedBy: null,
            reopenCondition: null,
            lastExploredAt: at(i),
            authorship: "human",
            generationType: "human",
            approvedByHuman: true,
          }
        : null,
    })),
    edges: edges.map(([sourceId, targetId, type = "led_to"], i): ExplorationEdge => ({
      id: `edge-${String(i).padStart(4, "0")}`,
      proposalId: null,
      ...HUMAN,
      sourceId,
      targetId,
      type,
      createdAt: at(i),
    })),
  };
}

const compactNodes = (second: string): NodeSpec[] => [
  ["c1", "question", "推理为什么贵？", INFERENCE],
  ["c2", "hypothesis", "Memory bandwidth, not FLOPs, bounds decode throughput", INFERENCE],
  ["c3", "evidence", "KV cache 占用随并发线性增长", INFERENCE],
  ["c4", "experiment", "Profile a 70B model at batch 1 / 8 / 32", INFERENCE],
  ["c5", "finding", "解码阶段带宽利用率超过 90%", INFERENCE, { status: "validated" }],
  ["c6", "question", "Is HBM supply the real constraint?", second],
  ["c7", "opportunity", "给长上下文做分层缓存", second, { frontier: "估算命中率" }],
  ["c8", "evidence", "CoWoS 产能决定 HBM 出货", second, { claim: "external" }],
];

const compactEdges: EdgeSpec[] = [
  ["c1", "c2"],
  ["c2", "c3", "supports"],
  ["c2", "c4"],
  ["c4", "c5"],
  ["c5", "c6"],
  ["c6", "c7"],
  ["c8", "c6", "supports"],
];

export const compactSingleDomain = (): Graph => buildGraph(compactNodes(INFERENCE), compactEdges);
export const compactTwoDomain = (): Graph => buildGraph(compactNodes(PACKAGING), compactEdges);

/** The 9-level causal chain of the representative fixture, root first. */
export const SPINE_9 = ["i1", "i2", "i3", "i4", "i5", "i6", "i7", "i8", "i9"];

const representativeNodes: NodeSpec[] = [
  ["i1", "question", "推理为什么贵？", INFERENCE],
  ["i2", "hypothesis", "Decode is bound by memory bandwidth rather than arithmetic throughput", INFERENCE],
  ["i3", "evidence", "KV cache 占用随并发与上下文长度线性增长", INFERENCE],
  ["i4", "experiment", "Profile a 70B model at batch 1 / 8 / 32 并记录 HBM 带宽利用率", INFERENCE],
  ["i5", "finding", "解码阶段带宽利用率超过 90%，算力闲置", INFERENCE, { status: "validated" }],
  ["i6", "question", "Which part of the bandwidth budget is avoidable?", INFERENCE],
  ["i7", "hypothesis", "投机解码能摊薄单 token 带宽成本", INFERENCE, { claim: "ai" }],
  ["i8", "experiment", "Measure accepted-draft ratio on long-form Chinese summarisation prompts", INFERENCE],
  ["i9", "finding", "长上下文下接受率下降，收益被缓存抖动抵消", INFERENCE, { frontier: "换 draft 模型后复测接受率" }],
  ["i10", "hypothesis", "量化到 8 bit 即可翻倍有效带宽", INFERENCE],
  ["i11", "evidence", "Public benchmarks report 1.7x–1.9x tokens/s after INT8 quantisation", INFERENCE, { claim: "external" }],
  ["i12", "evidence", "显存碎片", INFERENCE],
  ["i13", "opportunity", "分层 KV 缓存：热层放 HBM，冷层放 CPU 内存或 CXL 扩展内存，按访问频率自动迁移", INFERENCE, { frontier: "估算冷层命中延迟" }],
  ["i14", "finding", "Paged attention removes most fragmentation but not the footprint itself", INFERENCE],
  ["i15", "hypothesis", "批处理调度是更便宜的杠杆", INFERENCE, { status: "parked", stopNote: "先看带宽" }],
  ["i16", "evidence", "Continuous batching 在高并发下接近线性扩展", INFERENCE, { claim: "mixed" }],
  ["i17", "question", "端侧推理是否另一套约束？", INFERENCE],
  ["i18", "opportunity", "Sell a bandwidth profiler to inference teams", INFERENCE, { status: "low_roi", stopNote: "market too small" }],
  ["p1", "question", "为什么 HBM 供不应求？", PACKAGING],
  ["p2", "hypothesis", "CoWoS interposer capacity is the binding constraint", PACKAGING],
  ["p3", "evidence", "台积电 CoWoS 产能连续两年翻倍仍不足", PACKAGING, { claim: "external" }],
  ["p4", "finding", "Interposer area per package is growing faster than wafer output", PACKAGING],
  ["p5", "question", "面板级封装能否绕开圆形晶圆的面积浪费？", PACKAGING, { frontier: "找良率数据" }],
  ["p6", "hypothesis", "混合键合会改变堆叠层数上限", PACKAGING],
  ["p7", "experiment", "Compare thermal resistance of 12-high and 16-high stacks", PACKAGING],
  ["p8", "evidence", "硅桥方案", PACKAGING],
  ["p9", "opportunity", "Glass substrate suppliers 可能受益于更大封装尺寸", PACKAGING, { status: "needs_more_evidence" }],
  ["p10", "finding", "16 层堆叠散热成为瓶颈", PACKAGING, { status: "blocked", stopNote: "缺实测数据" }],
  ["p11", "question", "Who tests known-good-die at volume?", PACKAGING],
  ["p12", "evidence", "测试时间随层数超线性增加", PACKAGING],
  ["w1", "question", "Can the grid supply the next wave of clusters?", POWER],
  ["w2", "hypothesis", "变压器交期才是瓶颈", POWER],
  ["w3", "evidence", "Large transformer lead times now exceed two years in several markets", POWER, { claim: "external" }],
  ["w4", "finding", "并网排队时间长于机房建设周期", POWER, { status: "validated" }],
  ["w5", "hypothesis", "On-site gas turbines are a bridge, not a destination", POWER],
  ["w6", "experiment", "测算液冷改造后的单机柜功率密度", POWER],
  ["w7", "opportunity", "二手变压器翻新", POWER, { status: "rejected", stopNote: "认证周期过长" }],
  ["w8", "question", "核能小堆什么时候可用？", POWER],
  ["u1", "question", "还没归类的想法", ""],
  ["u2", "hypothesis", "A cheaper memory hierarchy may matter more than any single accelerator", ""],
  ["u3", "evidence", "随手记", ""],
  ["u4", "opportunity", "Write up the exploration so far as a public memo, 中英对照，附上证据链接与尚未解决的问题清单", ""],
];

const representativeEdges: EdgeSpec[] = [
  ...SPINE_9.slice(1).map((target, i): EdgeSpec => [SPINE_9[i]!, target]),
  ["i2", "i10"],
  ["i10", "i11", "supports"],
  ["i3", "i12"],
  ["i4", "i13"],
  ["i13", "i14"],
  ["i6", "i15"],
  ["i7", "i16", "supports"],
  // Multiple parents.
  ["i11", "i5", "supports"],
  ["i12", "i14", "supports"],
  ["i16", "i9", "contradicts"],
  // Cycle.
  ["i9", "i7", "derived_from"],
  ["p1", "p2"],
  ["p2", "p3", "supports"],
  ["p3", "p4"],
  ["p4", "p5"],
  ["p1", "p6"],
  ["p6", "p7"],
  ["p2", "p8"],
  ["p3", "p9"],
  ["p7", "p10"],
  ["p8", "p4", "supports"],
  ["p5", "p3", "requires"],
  ["p11", "p12"],
  ["w1", "w2"],
  ["w2", "w3", "supports"],
  ["w3", "w4"],
  ["w1", "w5"],
  ["w5", "w6"],
  ["w2", "w7"],
  ["u1", "u2"],
  // Cross-domain.
  ["i7", "p4", "contradicts"],
  ["i4", "w3", "requires"],
  ["w6", "p9", "requires"],
  ["p7", "i13", "similar_to"],
  ["u2", "i16", "similar_to"],
];

export const representative = (): Graph => buildGraph(representativeNodes, representativeEdges);

const FILLER_TITLES = [
  "复测",
  "Check the assumption against a second source",
  "同样的结论在更长上下文下还成立吗？",
  "Rerun with a production traffic trace and record p50 / p99 latency 以及显存峰值",
  "供应商口径与实测不一致",
  "Cost per million tokens falls less than the benchmark suggests once retries are counted",
];

const TYPES: NodeType[] = ["question", "hypothesis", "evidence", "experiment", "finding", "opportunity"];

/** The representative fixture grown to 120 nodes by hanging deterministic branches off it. */
export function extended(): Graph {
  const nodes = [...representativeNodes];
  const edges = [...representativeEdges];
  for (let i = 0; nodes.length < 120; i++) {
    const parent = nodes[(i * 17 + 5) % nodes.length]!;
    const id = `x${String(i).padStart(3, "0")}`;
    nodes.push([id, TYPES[i % TYPES.length]!, `${FILLER_TITLES[i % FILLER_TITLES.length]!} #${i}`, parent[3]]);
    edges.push([parent[0], id, i % 4 === 0 ? "supports" : "led_to"]);
    if (i % 11 === 10) edges.push([id, nodes[(i * 7) % 42]![0], "similar_to"]);
  }
  return buildGraph(nodes, edges);
}

const SCALE_DOMAINS = [INFERENCE, PACKAGING, POWER, "Agents 评测", "机器人 Robotics", "Bio tooling", ""];

/** A large persisted-workspace shaped topology: deep chains, hubs, cycles, cross links and islands. */
export function scaleGraph(count = 1050): Graph {
  const nodes: NodeSpec[] = [];
  const edges: EdgeSpec[] = [];
  const perDomain: string[][] = SCALE_DOMAINS.map(() => []);
  for (let i = 0; i < count; i++) {
    const d = i % SCALE_DOMAINS.length;
    const mine = perDomain[d]!;
    const id = `s${String(i).padStart(5, "0")}`;
    const n = mine.length;
    nodes.push([id, TYPES[i % TYPES.length]!, `${FILLER_TITLES[i % FILLER_TITLES.length]!} ${i}`, SCALE_DOMAINS[d]!]);
    if (n > 0 && n <= 14) edges.push([mine[n - 1]!, id]); // a 15 level chain
    else if (n > 14 && n % 13 !== 0) edges.push([mine[(n * 7) % (n - 1)]!, id]); // every 13th stays an island
    if (n > 20 && n % 17 === 0) edges.push([mine[3]!, id, "supports"]); // multi-parent hub
    if (n > 20 && n % 29 === 0) edges.push([id, mine[2]!, "derived_from"]); // cycle
    if (d > 0 && n % 19 === 5) edges.push([perDomain[d - 1]![n % perDomain[d - 1]!.length]!, id, "requires"]);
    mine.push(id);
  }
  return buildGraph(nodes, edges);
}
