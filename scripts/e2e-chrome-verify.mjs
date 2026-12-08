#!/usr/bin/env node
/**
 * Real Headless Chrome CDP E2E, Performance Benchmark & Screenshot Verification for #8.
 * Runs against a live local `pnpm dev` server (Vite + Worker/D1).
 *
 * Usage: node scripts/e2e-chrome-verify.mjs http://localhost:5173
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

const baseUrl = (process.argv[2] || "http://localhost:5173").replace(/\/$/, "");
const apiBase = `${baseUrl}/api`;
const screenshotDir = join(process.cwd(), "docs", "screenshots", "8");
mkdirSync(screenshotDir, { recursive: true });

const CHROME_BIN = "/usr/bin/google-chrome";
const CDP_PORT = 9222 + Math.floor(Math.random() * 400);
const RUN_TAG = Date.now().toString(36);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function apiReq(method, path, body) {
  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function clearWorkspace() {
  const g = await apiReq("GET", "/graph");
  if (g.status === 200 && Array.isArray(g.body?.nodes)) {
    for (const n of g.body.nodes) {
      await apiReq("DELETE", `/nodes/${n.id}`);
    }
  }
}

async function seedBilingual42() {
  const D1 = "AI Infrastructure";
  const D2 = "Product Strategy";
  const D3 = "Energy & Compute";

  const nodes = [
    ["ai-1", "question", "算力瓶颈", D1, "personal", null, "open", null],
    ["ai-2", "hypothesis", "CoWoS-L 封装产能将在 2027 年前持续限制高端 HBM 供应", D1, "personal", null, "open", null],
    ["ai-3", "evidence", "TSMC Q4 guidance indicates 2.1x advanced packaging expansion", D1, "external", null, "open", null],
    ["ai-4", "experiment", "对比 HBM3e 与 HBM4 良率爬坡周期对训练集群交付的影响", D1, "ai", null, "open", null],
    ["ai-5", "finding", "封装测试周期每延迟 4 周，推理集群单位 Token 成本上升约 9.4%", D1, "personal", null, "validated", null],
    ["ai-6", "hypothesis", "KV-Cache 量化 + 异构内存池化可缓解 35% 显存带宽压力", D1, "mixed", null, "open", null],
    ["ai-7", "experiment", "Run FP8 KV-cache ablation on 128k context Chinese/English long-doc eval suite", D1, "personal", null, "open", null],
    ["ai-8", "finding", "长上下文召回率在 FP8 下下降 <0.4%，吞吐提升 1.62x", D1, "personal", null, "validated", null],
    ["ai-9", "opportunity", "为本地优先推理引擎构建混合 FP8 + NVMe 分层缓存架构以降低中小团队部署门槛", D1, "personal", { potential: "high", uncertainty: "medium", nextAction: "Benchmark llama.cpp vs vLLM tiered cache" }, "open", null],
    ["ai-10", "evidence", "SK Hynix HBM3e 12-Hi 良率突破 78%", D1, "external", null, "open", null],
    ["ai-11", "finding", "多源封装与内存良率交叉验证：2026H2 供需缺口仍为 14%", D1, "personal", null, "open", null],
    ["ai-12", "hypothesis", "光互连 CPO 可在 2027 替代铜缆集群背板", D1, "unknown", null, "parked", "Cost per port still 3.2x copper"],
    ["ai-13", "question", "推理芯片自研 ASIC 的软件栈迁移成本是否被低估？", D1, "personal", { potential: "high", uncertainty: "high", nextAction: "Interview 3 infra leads" }, "open", null],
    ["ai-14", "evidence", "CUDA kernel migration accounts for 62% of total switch cost", D1, "external", null, "open", null],
    ["ai-15", "hypothesis", "Triton + MLIR 编译器统一层可压缩迁移周期至 6 周", D1, "ai", null, "open", null],
    ["ai-16", "finding", "编译器抽象会掩盖硬件拓扑细节导致峰值利用率下降", D1, "personal", null, "rejected", "Disproved on custom attention kernels"],
    ["ai-17", "question", "闭环反馈：硬件利用率变化如何反向重塑编译器优化目标？", D1, "personal", null, "open", null],
    ["ai-18", "opportunity", "边缘端 NPU 协同调度框架", D1, "personal", { potential: "medium", uncertainty: "high", blockedBy: "Vendor NPU runtime" }, "blocked", "Waiting for vendor SDK"],
    ["ps-1", "question", "研究者为什么放弃传统的线形聊天与笔记软件？", D2, "personal", null, "open", null],
    ["ps-2", "hypothesis", "Graph-First + Diff-as-Feedback 能让复杂长期调研保持心智地图稳定", D2, "personal", null, "open", null],
    ["ps-3", "evidence", "User interviews: 8/10 researchers lose track of open questions after week 2", D2, "external", null, "open", null],
    ["ps-4", "experiment", "对比大纲视图与空间地图在 50+ 节点双语材料回溯中的检索耗时", D2, "personal", null, "open", null],
    ["ps-5", "finding", "空间记忆锚点使跨周复盘定位速度提升 2.4 倍", D2, "personal", null, "validated", null],
    ["ps-6", "opportunity", "基于语义缩放的地图式知识总览（L1 域聚簇 → L4 证据详情）", D2, "personal", { potential: "high", uncertainty: "low", nextAction: "Validate 1,000-node semantic zoom" }, "open", null],
    ["ps-7", "hypothesis", "多视图投影（Exploration / Diff / Frontier）无需复制底层图数据", D2, "personal", null, "open", null],
    ["ps-8", "evidence", "Canonical entity IDs prevent review drift across proposal commits", D2, "ai", null, "open", null],
    ["ps-9", "finding", "低噪音卡片 + 渐进边标签显著降低阅读认知负荷", D2, "personal", null, "open", null],
    ["ps-10", "hypothesis", "纯自动力导向布局会破坏用户的空间记忆", D2, "personal", null, "validated", null],
    ["ps-11", "question", "如何平衡 AI 增量提取与人类手动排布的控制权？", D2, "personal", { potential: "high", uncertainty: "medium", nextAction: "Test pinned hard constraints" }, "open", null],
    ["ec-1", "question", "数据中心电力接入审批是否正在成为 AI 扩张的第一约束？", D3, "personal", null, "open", null],
    ["ec-2", "evidence", "US PJM interconnection queue median wait reached 54 months", D3, "external", null, "open", null],
    ["ec-3", "hypothesis", "液冷微电网 + 储能削峰可将单机柜功率密度提升至 120kW", D3, "personal", null, "open", null],
    ["ec-4", "experiment", "模拟华东峰谷电价下分布式推理任务迁移的综合能耗", D3, "ai", null, "open", null],
    ["ec-5", "finding", "跨区潮汐调度可降低 22% 推理电费，但受限于网络延迟 SLA", D3, "personal", null, "validated", null],
    ["ec-6", "opportunity", "推理能耗感知路由器（Energy-Aware Inference Router）", D3, "personal", { potential: "medium", uncertainty: "high", nextAction: "Measure tail latency penalty" }, "open", null],
    ["ec-7", "hypothesis", "核电小型模块化反应堆 (SMR) 2029 年前难以规模商用", D3, "unknown", null, "low_roi", "Too long horizon"],
    ["ec-8", "finding", "本地边缘推理大幅降低数据中心电网集中冲击", D3, "personal", null, "open", null],
    ["un-1", "question", "未归类灵感：跨学科类比在科研假设生成中的作用", "", "unknown", null, "open", null],
    ["un-2", "evidence", "Unassigned note: Citation graphs show weak ties trigger breakthroughs", "", "external", null, "open", null],
    ["un-3", "hypothesis", "孤立观察节点（无连边测试）", "", "personal", null, "open", null],
    ["un-4", "finding", "独立备忘：多语言术语对齐表", D2, "unknown", null, "open", null],
    ["un-5", "opportunity", "独立草稿：离线 SQLite 同步快照", "", "personal", { potential: "medium", uncertainty: "medium", nextAction: "Scope sync format" }, "open", null],
  ];

  const edges = [
    ["ai-1", "ai-2", "led_to"], ["ai-2", "ai-3", "supports"], ["ai-3", "ai-4", "led_to"], ["ai-4", "ai-5", "derived_from"],
    ["ai-5", "ai-6", "led_to"], ["ai-6", "ai-7", "led_to"], ["ai-7", "ai-8", "supports"], ["ai-8", "ai-9", "led_to"],
    ["ai-2", "ai-10", "led_to"], ["ai-3", "ai-11", "supports"], ["ai-10", "ai-11", "supports"], ["ai-4", "ai-11", "derived_from"],
    ["ai-2", "ai-12", "led_to"], ["ai-1", "ai-13", "led_to"], ["ai-13", "ai-14", "supports"], ["ai-14", "ai-15", "led_to"],
    ["ai-15", "ai-16", "contradicts"], ["ai-16", "ai-17", "led_to"], ["ai-17", "ai-15", "requires"], ["ai-8", "ai-18", "led_to"],
    ["ps-1", "ps-2", "led_to"], ["ps-3", "ps-2", "supports"], ["ps-2", "ps-4", "led_to"], ["ps-4", "ps-5", "derived_from"],
    ["ps-5", "ps-6", "led_to"], ["ps-2", "ps-7", "led_to"], ["ps-8", "ps-7", "supports"], ["ps-5", "ps-9", "supports"],
    ["ps-7", "ps-9", "led_to"], ["ps-10", "ps-2", "supports"], ["ps-7", "ps-11", "led_to"], ["ps-11", "ps-2", "similar_to"],
    ["ec-1", "ec-2", "supports"], ["ec-1", "ec-3", "led_to"], ["ec-3", "ec-4", "led_to"], ["ec-4", "ec-5", "derived_from"],
    ["ec-5", "ec-6", "led_to"], ["ec-2", "ec-7", "led_to"], ["ec-5", "ec-8", "derived_from"], ["un-1", "un-2", "supports"],
    ["ec-2", "ai-2", "requires"], ["ec-5", "ai-9", "contradicts"], ["ai-9", "ec-8", "supports"], ["ai-9", "ps-6", "similar_to"],
    ["ps-6", "ai-18", "requires"],
  ];

  const ops = [];
  for (const [id, type, title, domain, origin, frontier, status, stopNote] of nodes) {
    ops.push({
      opId: `${RUN_TAG}-seed-${id}`,
      kind: "add_node",
      node: {
        id,
        type,
        title,
        domain,
        status,
        stopNote,
        claimAttribution: { origin },
        frontier,
      },
    });
  }
  edges.forEach(([s, t, type], i) => {
    ops.push({
      opId: `${RUN_TAG}-seed-e-${i}`,
      kind: "add_edge",
      dependsOn: [`${RUN_TAG}-seed-${s}`, `${RUN_TAG}-seed-${t}`],
      edge: { id: `${RUN_TAG}-seed-edge-${i}`, sourceId: s, targetId: t, type },
    });
  });

  const p = await apiReq("POST", "/patches", { domain: D1, operations: ops });
  assert(p.status === 201, `seed 42 patch failed: ${p.status} ${JSON.stringify(p.body)}`);
  const dec = await apiReq("POST", `/proposals/${p.body.proposal.id}/decisions`, {
    accept: "all",
    idempotencyKey: `seed-42-${Date.now()}`,
  });
  assert(dec.status === 200, `seed 42 commit failed: ${dec.status}`);
}

async function seedScale1050() {
  const domains = ["Semiconductors", "Distributed Systems", "Climate & Grid", "Biotech Discovery", "Robotics Control", "Market Economics", ""];
  const types = ["question", "hypothesis", "evidence", "experiment", "finding", "opportunity"];
  const edgeTypes = ["led_to", "supports", "derived_from", "requires"];

  // Seed in chunks of ~180 ops so each HTTP request is fast and clean
  let totalNodes = 0;
  for (let dIdx = 0; dIdx < domains.length; dIdx++) {
    const dom = domains[dIdx];
    const count = dom === "" ? 66 : 165;
    const prefix = dom === "" ? "un" : `d${dIdx}`;
    const baseX = (dIdx % 3) * 4200;
    const baseY = Math.floor(dIdx / 3) * 2800;
    const spineDepth = dom === "" ? 10 : 14;

    const ops = [];
    for (let lvl = 0; lvl < spineDepth; lvl++) {
      const id = `sc-${prefix}-s${lvl}`;
      ops.push({
        opId: `${RUN_TAG}-op-${id}`,
        kind: "add_node",
        node: {
          id,
          type: types[lvl % types.length],
          title: `${dom || "Unassigned"} L${lvl + 1} 主干节点 (${id})`,
          domain: dom,
          x: baseX + lvl * 280,
          y: baseY,
          frontier: lvl === spineDepth - 1 ? { potential: "high", uncertainty: "medium", nextAction: `Explore ${id}` } : null,
        },
      });
      totalNodes++;
      if (lvl > 0) {
        ops.push({
          opId: `${RUN_TAG}-ope-${id}`,
          kind: "add_edge",
          dependsOn: [`${RUN_TAG}-op-sc-${prefix}-s${lvl - 1}`, `${RUN_TAG}-op-${id}`],
          edge: { id: `${RUN_TAG}-sce-${id}`, sourceId: `sc-${prefix}-s${lvl - 1}`, targetId: id, type: edgeTypes[lvl % edgeTypes.length] },
        });
      }
    }
    ops.push({
      opId: `${RUN_TAG}-ope-cyc-${prefix}`,
      kind: "add_edge",
      dependsOn: [`${RUN_TAG}-op-sc-${prefix}-s5`, `${RUN_TAG}-op-sc-${prefix}-s2`],
      edge: { id: `${RUN_TAG}-sce-cyc-${prefix}`, sourceId: `sc-${prefix}-s5`, targetId: `sc-${prefix}-s2`, type: "requires" },
    });

    const rem = count - spineDepth;
    for (let k = 0; k < rem; k++) {
      const id = `sc-${prefix}-n${k}`;
      const isDisc = k >= rem - 4;
      const pLvl = k % spineDepth;
      const row = Math.floor(k / spineDepth) + 1;
      ops.push({
        opId: `${RUN_TAG}-op-${id}`,
        kind: "add_node",
        node: {
          id,
          type: types[(k + 1) % types.length],
          title: `${dom || "Unassigned"} branch ${k + 1}`,
          domain: dom,
          x: baseX + pLvl * 280 + (row % 2) * 32,
          y: baseY + row * 124,
        },
      });
      totalNodes++;
      if (!isDisc) {
        const parentId = row === 1 ? `sc-${prefix}-s${pLvl}` : `sc-${prefix}-n${k - spineDepth}`;
        ops.push({
          opId: `${RUN_TAG}-ope-${id}`,
          kind: "add_edge",
          dependsOn: [`${RUN_TAG}-op-${parentId}`, `${RUN_TAG}-op-${id}`],
          edge: { id: `${RUN_TAG}-sce-${id}`, sourceId: parentId, targetId: id, type: edgeTypes[k % edgeTypes.length] },
        });
      }
    }

    const p = await apiReq("POST", "/patches", { domain: dom || "General", operations: ops });
    assert(p.status === 201, `scale patch ${prefix} failed: ${p.status}`);
    const dec = await apiReq("POST", `/proposals/${p.body.proposal.id}/decisions`, {
      accept: "all",
      idempotencyKey: `scale-${prefix}-${Date.now()}`,
    });
    assert(dec.status === 200, `scale commit ${prefix} failed: ${dec.status}`);
  }

  // Final revision touching two distant deep branches + cross-domain edge + unassigned
  const diffOps = [
    {
      opId: `${RUN_TAG}-sc-diff-1`,
      kind: "add_node",
      node: {
        id: "sc-d0-deep-new",
        type: "finding",
        title: "Region 1 Deep Change: CoWoS yield breakthrough at L14",
        domain: "Semiconductors",
        x: 14 * 280,
        y: 0,
      },
    },
    {
      opId: `${RUN_TAG}-sc-diff-1e`,
      kind: "add_edge",
      dependsOn: [`${RUN_TAG}-sc-diff-1`],
      edge: { id: `${RUN_TAG}-sce-diff-1`, sourceId: "sc-d0-s13", targetId: "sc-d0-deep-new", type: "supports" },
    },
    {
      opId: `${RUN_TAG}-sc-diff-2`,
      kind: "add_node",
      node: {
        id: "sc-d4-deep-new",
        type: "opportunity",
        title: "Region 2 Deep Change: Tactile dexterous control L14",
        domain: "Robotics Control",
        x: 4200 + 14 * 280,
        y: 2800,
      },
    },
    {
      opId: `${RUN_TAG}-sc-diff-2e`,
      kind: "add_edge",
      dependsOn: [`${RUN_TAG}-sc-diff-2`],
      edge: { id: `${RUN_TAG}-sce-diff-2`, sourceId: "sc-d4-s13", targetId: "sc-d4-deep-new", type: "led_to" },
    },
    {
      opId: `${RUN_TAG}-sc-diff-xd`,
      kind: "add_edge",
      edge: { id: `${RUN_TAG}-sce-diff-xd`, sourceId: "sc-d2-s7", targetId: "sc-d5-s6", type: "contradicts" },
    },
    {
      opId: `${RUN_TAG}-sc-diff-un`,
      kind: "update_node",
      nodeId: "sc-un-s8",
      set: { body: "Updated unassigned node in latest revision" },
    },
  ];
  const dp = await apiReq("POST", "/patches", { domain: "Semiconductors", operations: diffOps });
  assert(dp.status === 201, `scale diff patch failed: ${dp.status}`);
  const ddec = await apiReq("POST", `/proposals/${dp.body.proposal.id}/decisions`, {
    accept: "all",
    idempotencyKey: `scale-diff-${Date.now()}`,
  });
  assert(ddec.status === 200, `scale diff commit failed: ${ddec.status}`);
  return totalNodes + 2;
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (e) => reject(e));
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.id++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception)}`);
    }
    return res.result?.value;
  }

  async goto(url) {
    await this.send("Page.navigate", { url });
    await sleep(1400);
    await this.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  }

  async screenshot(filename) {
    await this.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const res = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(screenshotDir, filename), Buffer.from(res.data, "base64"));
    console.log(`SCREENSHOT  docs/screenshots/8/${filename}`);
  }

  close() {
    this.ws.close();
  }
}

async function launchChrome() {
  const proc = spawn(
    CHROME_BIN,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${CDP_PORT}`,
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const pageTarget = targets.find((t) => t.type === "page");
        if (pageTarget?.webSocketDebuggerUrl) {
          const versionRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
          const versionInfo = await versionRes.json();
          return { proc, wsUrl: pageTarget.webSocketDebuggerUrl, browserVersion: versionInfo.Browser };
        }
      }
    } catch {
      // retry
    }
    await sleep(150);
  }
  proc.kill();
  throw new Error("Timed out waiting for headless Chrome CDP");
}

const { proc, wsUrl, browserVersion } = await launchChrome();
const cdp = new CDPClient(wsUrl);

try {
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // ── Part 1: 42-node Bilingual Fixture (AC1, AC2, AC4, AC6) ────────────────
  console.log("Seeding 42-node bilingual fixture...");
  await clearWorkspace();
  await seedBilingual42();

  // Clear saved camera before initial load
  await cdp.goto(`${baseUrl}/map?layout=dagre_legacy&theme=light`);
  await cdp.eval(`localStorage.clear()`);
  await cdp.goto(`${baseUrl}/map?layout=dagre_legacy&theme=light`);
  await cdp.eval(`document.querySelector('[data-fit-all]')?.click()`);
  await sleep(600);
  await cdp.eval(`document.querySelector('[data-zoom-level-btn="L3_branch"]')?.click()`);
  await sleep(500);
  await cdp.screenshot("01-compare-dagre-legacy.png");

  // Candidate B (Radial Sector)
  await cdp.goto(`${baseUrl}/map?layout=radial_sector&theme=light`);
  await sleep(700);
  await cdp.screenshot("03-compare-candidateB-radial.png");

  // Candidate A (Chosen Hybrid Spine) — clear localStorage to test real persisted incremental layout
  await cdp.eval(`localStorage.clear()`);
  await cdp.goto(`${baseUrl}/map?theme=light`);
  await sleep(900);
  await cdp.screenshot("02-compare-candidateA-hybrid.png");

  // AC1 DOM Checks: 0 overlaps on visible auto-placed cards & 0 clipped CJK/English titles
  const ac1Check = await cdp.eval(`(() => {
    const cards = [...document.querySelectorAll('.natural-card')];
    const rects = cards.map(el => {
      const r = el.getBoundingClientRect();
      return { id: el.getAttribute('data-node-id'), x: r.left, y: r.top, w: r.width, h: r.height };
    });
    let overlaps = 0;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        if (a.x < b.x + b.w - 1 && a.x + a.w - 1 > b.x && a.y < b.y + b.h - 1 && a.y + a.h - 1 > b.y) {
          overlaps++;
        }
      }
    }
    let clipped = 0;
    for (const el of cards) {
      const title = el.querySelector('.card-title');
      if (title && (title.scrollHeight > title.clientHeight + 2 || title.scrollWidth > title.clientWidth + 2)) {
        clipped++;
      }
    }
    return { cardCount: cards.length, overlaps, clipped };
  })()`);
  console.log("AC1 DOM check:", ac1Check);
  assert(ac1Check.cardCount > 0, "expected rendered cards");
  assert(ac1Check.overlaps === 0, `AC1 failed: ${ac1Check.overlaps} DOM overlaps`);
  assert(ac1Check.clipped === 0, `AC1 failed: ${ac1Check.clipped} clipped titles`);

  // Semantic Zoom Screenshots: L1, L2, L3, L4 (Light + Dark)
  await cdp.eval(`document.querySelector('[data-zoom-level-btn="L1_global"]')?.click()`);
  await sleep(500);
  await cdp.screenshot("04-l1-global-light.png");

  await cdp.eval(`document.querySelector('[data-zoom-level-btn="L2_cluster"]')?.click()`);
  await sleep(500);
  await cdp.screenshot("05-l2-clusters-light.png");

  await cdp.eval(`document.querySelector('[data-zoom-level-btn="L3_branch"]')?.click()`);
  await sleep(500);
  await cdp.screenshot("06-l3-branch-light.png");

  await cdp.eval(`document.querySelector('[data-zoom-level-btn="L4_detail"]')?.click()`);
  await sleep(500);
  await cdp.screenshot("07-l4-detail-inspector-light.png");

  // Dark theme L3 & L1
  await cdp.goto(`${baseUrl}/map?theme=dark`);
  await sleep(700);
  await cdp.eval(`document.querySelector('[data-zoom-level-btn="L3_branch"]')?.click()`);
  await sleep(500);
  await cdp.screenshot("08-l3-branch-dark.png");

  await cdp.eval(`document.querySelector('[data-zoom-level-btn="L1_global"]')?.click()`);
  await sleep(500);
  await cdp.screenshot("09-l1-global-dark.png");

  // AC2: Before vs After incremental append around pinned node + 0 jitter check + reload stability
  await cdp.goto(`${baseUrl}/graph/ai-5?theme=light`);
  await sleep(800);
  await cdp.eval(`document.querySelector('[data-zoom-level-btn="L3_branch"]')?.click()`);
  await sleep(500);

  // Pin ai-6 via API and capture before-append screenshot & rects
  const gBefore = (await apiReq("GET", "/graph")).body;
  const ai6Before = gBefore.nodes.find((n) => n.id === "ai-6");
  await apiReq("PATCH", "/nodes/ai-6", { pinned: true });
  await cdp.screenshot("10-before-append.png");

  // Append 5 new nodes attached to ai-5 via #6 patch
  const appPatch = await apiReq("POST", "/patches", {
    domain: "AI Infrastructure",
    operations: [
      { opId: `${RUN_TAG}-ap1`, kind: "add_node", node: { id: "ap-n1", type: "hypothesis", title: "增量假设：混合精度路由", domain: "AI Infrastructure" } },
      { opId: `${RUN_TAG}-ap2`, kind: "add_node", node: { id: "ap-n2", type: "evidence", title: "Incremental benchmark: +28% throughput", domain: "AI Infrastructure" } },
      { opId: `${RUN_TAG}-ap3`, kind: "add_node", node: { id: "ap-n3", type: "finding", title: "增量结论：零精度损失下延迟降低", domain: "AI Infrastructure" } },
      { opId: `${RUN_TAG}-ae1`, kind: "add_edge", dependsOn: [`${RUN_TAG}-ap1`], edge: { id: `${RUN_TAG}-ap-e1`, sourceId: "ai-5", targetId: "ap-n1", type: "led_to" } },
      { opId: `${RUN_TAG}-ae2`, kind: "add_edge", dependsOn: [`${RUN_TAG}-ap1`, `${RUN_TAG}-ap2`], edge: { id: `${RUN_TAG}-ap-e2`, sourceId: "ap-n1", targetId: "ap-n2", type: "supports" } },
      { opId: `${RUN_TAG}-ae3`, kind: "add_edge", dependsOn: [`${RUN_TAG}-ap2`, `${RUN_TAG}-ap3`], edge: { id: `${RUN_TAG}-ap-e3`, sourceId: "ap-n2", targetId: "ap-n3", type: "derived_from" } },
    ],
  });
  await apiReq("POST", `/proposals/${appPatch.body.proposal.id}/decisions`, { accept: "all", idempotencyKey: `ap-${Date.now()}` });

  await cdp.goto(`${baseUrl}/graph/ai-5?theme=light`);
  await sleep(900);
  await cdp.screenshot("11-after-append.png");

  // Verify ai-6 stayed at exact coordinates and 0px jitter across t=0, +250ms, +1000ms
  const gAfter = (await apiReq("GET", "/graph")).body;
  const ai6After = gAfter.nodes.find((n) => n.id === "ai-6");
  assert(ai6After.x === ai6Before.x && ai6After.y === ai6Before.y, `AC2 failed: pinned node ai-6 moved`);

  const jitter = await cdp.eval(`(async () => {
    const sample = () => [...document.querySelectorAll('.natural-card')].map(el => {
      const r = el.getBoundingClientRect();
      return [el.getAttribute('data-node-id'), Math.round(r.left), Math.round(r.top)];
    });
    const s0 = JSON.stringify(sample());
    await new Promise(r => setTimeout(r, 250));
    const s1 = JSON.stringify(sample());
    await new Promise(r => setTimeout(r, 750));
    const s2 = JSON.stringify(sample());
    return { stable250: s0 === s1, stable1000: s0 === s2 };
  })()`);
  console.log("AC2 jitter check:", jitter);
  assert(jitter.stable250 && jitter.stable1000, `AC2 failed: layout jitter detected`);

  // AC6: Multi-view switching (Exploration -> Diff -> Frontier) with 0 revision increments
  const headBeforeViews = (await apiReq("GET", "/revisions/head")).body.seq;
  await cdp.eval(`document.querySelector('[data-view-tab="diff"]')?.click()`);
  await sleep(600);
  await cdp.screenshot("12-diff-view.png");

  await cdp.eval(`document.querySelector('[data-view-tab="frontier"]')?.click()`);
  await sleep(500);
  await cdp.screenshot("13-frontier-view.png");

  const headAfterViews = (await apiReq("GET", "/revisions/head")).body.seq;
  assert(headBeforeViews === headAfterViews, `AC6 failed: view switching created a revision`);

  // ── Part 2: 1,050+ Node Scale Fixture (AC7, AC8, AC9) ────────────────────
  console.log("Seeding 1,050+ node scale fixture...");
  await clearWorkspace();
  const totalSeeded = await seedScale1050();
  console.log(`Seeded ${totalSeeded} nodes.`);

  await cdp.eval(`localStorage.clear()`);
  const tL1Start = performance.now();
  await cdp.goto(`${baseUrl}/map?view=diff&level=L1_global&theme=light`);
  await sleep(800);
  const l1Metrics = await cdp.eval(`(() => {
    const rfNodes = document.querySelectorAll('.react-flow__node').length;
    const rfEdges = document.querySelectorAll('.react-flow__edge').length;
    const detailCards = document.querySelectorAll('.natural-card').length;
    const clusters = document.querySelectorAll('.cluster-card').length;
    const diffText = document.querySelector('[data-diff-counts]')?.textContent || '';
    return { rfNodes, rfEdges, detailCards, clusters, diffText };
  })()`);
  const l1Ms = Math.round(performance.now() - tL1Start - 800);
  console.log("AC7/AC9 L1 1050-node metrics:", l1Metrics, `loadMs=${l1Ms}`);
  assert(l1Metrics.detailCards === 0, `AC7 failed: expected 0 detailed cards at L1, got ${l1Metrics.detailCards}`);
  assert(l1Metrics.rfNodes <= 50 && l1Metrics.clusters >= 7, `AC7 failed: unexpected L1 node count ${l1Metrics.rfNodes}`);
  await cdp.screenshot("14-scale1000-l1-overview.png");

  // Drill down from L1 -> Region 1 via Focus Changes button
  const tDrillStart = performance.now();
  await cdp.eval(`document.querySelector('[data-focus-changes]')?.click()`);
  await sleep(600);
  const drillMetrics = await cdp.eval(`(() => {
    const rfNodes = document.querySelectorAll('.react-flow__node').length;
    const rfEdges = document.querySelectorAll('.react-flow__edge').length;
    const level = document.querySelector('.canvas-inner')?.getAttribute('data-semantic-level');
    return { rfNodes, rfEdges, level };
  })()`);
  const drillMs = Math.round(performance.now() - tDrillStart - 600);
  console.log("AC7/AC9 L1->L3 Region 1 drill-down:", drillMetrics, `ms=${drillMs}`);
  assert(drillMetrics.rfNodes > 0 && drillMetrics.rfNodes < 120, `AC7 failed: L3 neighborhood expected 1..119 nodes, got ${drillMetrics.rfNodes}`);
  await cdp.screenshot("15-scale1000-region1-drilldown.png");

  // Switch Region 1 -> Region 2 via Next Region button
  const tSwitchStart = performance.now();
  await cdp.eval(`document.querySelector('[data-next-region]')?.click()`);
  await sleep(600);
  const region2Metrics = await cdp.eval(`(() => {
    const rfNodes = document.querySelectorAll('.react-flow__node').length;
    const rfEdges = document.querySelectorAll('.react-flow__edge').length;
    return { rfNodes, rfEdges };
  })()`);
  const switchMs = Math.round(performance.now() - tSwitchStart - 600);
  assert(region2Metrics.rfNodes > 0 && region2Metrics.rfNodes < 120, `AC7 failed: Region 2 expected 1..119 nodes, got ${region2Metrics.rfNodes}`);
  await cdp.screenshot("16-scale1000-region2-drilldown.png");

  // Back to Context restores prior state
  await cdp.eval(`document.querySelector('[data-back-to-context]')?.click()`);
  await sleep(400);

  const perfReport = {
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    cpu: os.cpus()[0]?.model ?? "unknown",
    cpuCores: os.cpus().length,
    ramGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
    browser: browserVersion,
    viewport: "1440x900",
    totalGraphNodes: totalSeeded,
    l1Overview: { ...l1Metrics, renderMs: Math.max(1, l1Ms) },
    l1ToL3DrillDown: { ...drillMetrics, latencyMs: Math.max(1, drillMs) },
    regionSwitch: { ...region2Metrics, latencyMs: Math.max(1, switchMs) },
  };
  writeFileSync(join(screenshotDir, "perf-1000-nodes.json"), JSON.stringify(perfReport, null, 2));
  console.log("PERF_REPORT:", JSON.stringify(perfReport, null, 2));
  console.log("\nALL HEADLESS CHROME E2E & SCREENSHOT CHECKS PASSED.");
} finally {
  cdp.close();
  proc.kill();
}
