import { buildRetrievalFixture } from "../../tests/fixtures/retrievalFixture";
import { ConflictError, UnprocessableError } from "../domain/repository";
import type { GraphRepository, NewPatchOpInput } from "../domain/repository";
import type { AttributionConflictPair, ExplorationEdge, MergeConflictConfirmation, ExplorationNode, GraphDiff, NodeSourceAnchor, RevisionRef } from "../domain/types";
import { encodeExistingGraph, estimateTokens } from "../retrieval/pack";
import { SqlGraphRepository } from "../storage/sqlGraphRepository";
import { sourceLines } from "../import/extraction";
import { quoteOfLines } from "./anchors";
import { parseCandidate, toPatchInput, type Candidate, type PatchCandidate } from "./candidate";
import { digestOf, mulberry32 } from "./digest";
import type { MergeBaseline } from "./effects";
import { createEvalDatabase, type DriverName, type EvalDatabase } from "./drivers";
import { observePack, type ObservedPack } from "./observedPack";
import { resolveRefs, type RefMap } from "./refs";
import { snapshotDigest, tableHashes, type TableHashes } from "./snapshot";
import type { LoadedCase } from "./suite";
import { validateAtS0, type Verdict } from "./validate";
import { ToolTrial } from "./toolTrial";
import type { RunConfig } from "./types";

/** Fixed epoch for the injected clock: no `Date.now()` anywhere in a trial (spec §4.1). */
export const CLOCK_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

export interface ObservedSource {
  id: string;
  name: string;
  kind: string;
  origin: string;
  /** 1-based line numbering exactly as the production import path splits it. */
  lines: string[];
}

interface ObservationBase {
  caseKey: string;
  task: { instruction: string; inputSourceIds: string[]; focusNodeIds: string[] };
  sources: ObservedSource[];
  head: RevisionRef;
  /** Slice 1: no tool surface. */
  toolCatalog: string[];
}

export type Observation = ObservationBase & ({ observationMode: "fast_pack"; pack: string } | { observationMode: "tools" } | { observationMode: "legacy"; graph: { nodes: Array<Pick<ExplorationNode, "id" | "type" | "title" | "domain">>; edges: []; anchors: [] } } | {
  observationMode: "full_graph";
  graph: {
    nodes: Array<Pick<ExplorationNode, "id" | "type" | "title" | "body" | "domain" | "status" | "stopNote" | "confidence" | "claimAttribution" | "frontier" | "sourceRefs">>;
    edges: Array<Pick<ExplorationEdge, "id" | "sourceId" | "targetId" | "type">>;
    anchors: NodeSourceAnchor[];
  };
});

export type TerminalOutcome = "patch" | "noop" | "clarify" | "answer" | "abstain" | "reject_stale" | "invalid" | "error";

export interface SubmitResult {
  outcome: TerminalOutcome;
  /** Set when parsing failed (`invalid_schema`). */
  parseIssues: string[] | null;
  verdict: Verdict | null;
  /**
   * `stale_conflict` when #6 reported conflicts at test apply; `needs_confirmation` when a cross-perspective merge/attach
   * still needs a confirmation the reviewer could not give in one decision (chained). No revision is added either way.
   */
  applied: "applied" | "no_change" | "stale_conflict" | "needs_confirmation" | "not_applied";
  candidate: Candidate | null;
  /** Op ids as submitted to validation and test apply. */
  operations: NewPatchOpInput[];
  /** Canonical SHA-256 digest of the submitted candidate (from #21 validator when available, else canonical raw hash). */
  candidateDigest: `sha256:${string}`;
  s0: RevisionRef;
  s1: RevisionRef;
  s2: RevisionRef;
}

export interface Evidence {
  graphS0: { nodes: ExplorationNode[]; edges: ExplorationEdge[]; anchors: NodeSourceAnchor[] };
  graphS1: { nodes: ExplorationNode[]; edges: ExplorationEdge[]; anchors: NodeSourceAnchor[] };
  diffS1S2: GraphDiff | null;
  /** What the candidate's merges alone do to each surviving merge target (null: no merges, or not derivable). */
  mergeBaseline: MergeBaseline | null;
  diffS0S1: GraphDiff | null;
  graphS2: { nodes: ExplorationNode[]; edges: ExplorationEdge[]; anchors: NodeSourceAnchor[] };
  hashes: { start: TableHashes; agentEnd: TableHashes; s1: TableHashes; s2: TableHashes };
  sourceContent: Map<string, { id: string; origin: string; content: string; role: "task" | "existing" }>;
}

export class EnvError extends Error {}

/**
 * One isolated environment instance per trial (spec §2, §4). It wraps the production repository over a freshly migrated
 * database; every step uses #6's real code paths. Agents get `observe()` only; `submit`/`evidence` belong to the runner.
 */
export class GraphAgentEnv {
  readonly refs: RefMap = {};
  readonly sourceIds: { primary: string; task: string[]; all: Map<string, string> } = { primary: "", task: [], all: new Map() };
  s0!: RevisionRef;
  initialDigest = "";
  readonly revisionByLabel = new Map<string, number>();
  private startHashes: TableHashes = {};
  private agentEndHashes: TableHashes | null = null;
  private submitted = false;
  private seedSourceId = "";
  private deliveredPack: ObservedPack | null = null;
  private toolTrial: ToolTrial | null = null;
  toolCounts = { calls: 0, failures: 0 };

  callTool(name: string, args: unknown): Promise<unknown> {
    if (!this.toolTrial) throw new EnvError("no candidate tool grant");
    return this.toolTrial.call(name, args);
  }

  get observedPack(): ObservedPack | null {
    return this.deliveredPack ? structuredClone(this.deliveredPack) : null;
  }
  private closed = false;

  private constructor(
    readonly loaded: LoadedCase,
    readonly db: EvalDatabase,
    readonly repo: SqlGraphRepository,
    readonly options: { seed: number; driver: DriverName },
  ) {}

  /** Creates the database, seeds it deterministically and records the initial snapshot digest (§4.1). */
  static async reset(input: { loaded: LoadedCase; seed: number; driver: DriverName; scratchDir?: string }): Promise<GraphAgentEnv> {
    const { loaded, seed, driver } = input;
    const db = await createEvalDatabase(driver, { dir: input.scratchDir });
    const rng = mulberry32(seed);
    let n = 0;
    let tick = 0;
    const repo = new SqlGraphRepository(db.sql, {
      now: () => new Date(CLOCK_EPOCH_MS + tick++ * 1000),
      newId: () => {
        n += 1;
        return `${Math.floor(rng() * 0xffffffff).toString(16).padStart(8, "0")}${n.toString(16).padStart(4, "0")}`;
      },
    });
    const env = new GraphAgentEnv(loaded, db, repo, { seed, driver });
    try {
      await env.seedDatabase();
    } catch (error) {
      await db.close();
      throw error;
    }
    return env;
  }

  private async seedDatabase(): Promise<void> {
    const { loaded, repo } = this;
    if (loaded.case.initial.seed.ref === "retrieval-distant") {
      const closureProbe = loaded.case.initial.seed.params?.closureProbe === true;
      const fixture = await buildRetrievalFixture(this.db.sql, {
        through: "topics",
        fillers: closureProbe ? 501 : 0,
        hubEdges: closureProbe ? 501 : 0,
        anchorCount: 0,
        largeSourceChars: 600,
      });
      this.refs["@n:hub"] = fixture.ids.hub!;
      this.refs["@n:en-target"] = fixture.ids["en-distant-target"]!;
      this.refs["@n:zh-target"] = fixture.ids["zh-distant-target"]!;
      this.revisionByLabel.set("seed", fixture.headSeq);
      const index = await repo.ensureRetrievalReady({ maxSteps: Infinity, owner: "eval-seed", now: () => new Date(CLOCK_EPOCH_MS) });
      if (index.status !== "ready") throw new EnvError(`retrieval fixture index did not become ready: ${index.status}`);
    }
    // Sources through the normal source path (a source-only proposal).
    for (const s of loaded.sources) {
      const created = await repo.createPatchProposal({ source: { kind: s.kind, origin: s.origin, name: s.name, content: s.content }, operations: [] });
      this.refs[s.ref] = created.proposal.sourceId;
      this.sourceIds.all.set(s.ref, created.proposal.sourceId);
      if (loaded.case.task.inputSourceRefs.includes(s.ref)) this.sourceIds.task.push(created.proposal.sourceId);
    }
    const primaryRef = loaded.case.task.inputSourceRefs[0]!;
    this.sourceIds.primary = this.refs[primaryRef]!;
    // The seed commit's own provenance source (never a task source, never usable through `A`).
    const seedSource = await repo.createPatchProposal({ source: { kind: "text", origin: "unknown", name: "Fixture seed", content: `explorer-graph-seed:${loaded.case.initial.seed.ref}` }, operations: [] });
    const seedSourceId = this.seedSourceId = seedSource.proposal.sourceId;

    const ops: NewPatchOpInput[] = [];
    const nodeOp = new Map<string, string>();
    for (const node of loaded.seed.nodes) {
      const id = this.allocateId();
      this.refs[node.ref] = id;
      const opId = `seed-${ops.length + 1}`;
      nodeOp.set(node.ref, opId);
      const claim = node.claimAttribution;
      ops.push({
        opId,
        kind: "add_node",
        node: {
          id,
          type: node.type,
          title: node.title,
          body: node.body ?? "",
          domain: node.domain ?? "",
          status: node.status ?? "open",
          stopNote: node.stopNote ?? null,
          confidence: node.confidence ?? null,
          generationType: claim?.origin === "ai" ? "ai_generated" : "human",
          claimAttribution: claim ? { origin: claim.origin, speaker: claim.speaker ?? null, evidence: claim.evidence ?? null } : { origin: "personal", speaker: null, evidence: null },
          frontier: node.frontier ?? null,
        },
      });
    }
    for (const edge of loaded.seed.edges) {
      const deps = [nodeOp.get(edge.from), nodeOp.get(edge.to)].filter((v): v is string => Boolean(v));
      ops.push({ opId: `seed-${ops.length + 1}`, kind: "add_edge", edge: { sourceId: this.mustRef(edge.from), targetId: this.mustRef(edge.to), type: edge.type, generationType: "human" }, dependsOn: deps });
    }
    for (const node of loaded.seed.nodes) {
      for (const a of node.anchors ?? []) {
        const src = loaded.sources.find((s) => s.ref === a.source);
        if (!src) throw new EnvError(`seed anchor cites unknown source ${a.source}`);
        const lines = sourceLines(src.content).slice(a.lineStart - 1, a.lineEnd);
        ops.push({
          opId: `seed-${ops.length + 1}`,
          kind: "attach_source",
          nodeId: this.mustRef(node.ref),
          sourceId: this.mustRef(a.source),
          anchor: { lineStart: a.lineStart, lineEnd: a.lineEnd, quote: quoteOfLines(lines) },
          claimAttribution: a.claimAttribution ?? { origin: "external", speaker: null, evidence: null },
          dependsOn: [nodeOp.get(node.ref)!],
        });
      }
    }
    if (ops.length > 0) await this.commit(ops, seedSourceId, "seed");
    // Name seeded anchor associations (`@a:x`) so golden candidates can prove source access with them.
    const seeded = await repo.getGraphAt((await repo.getHead()).seq);
    for (const node of loaded.seed.nodes) {
      for (const a of node.anchors ?? []) {
        if (!a.ref) continue;
        const hit = seeded.anchors.find((x) => x.nodeId === this.refs[node.ref] && x.sourceId === this.refs[a.source] && x.anchor?.lineStart === a.lineStart && x.anchor?.lineEnd === a.lineEnd);
        if (!hit) throw new EnvError(`seed anchor ${a.ref} was not persisted`);
        this.refs[a.ref] = hit.id;
      }
    }
    for (const step of loaded.case.initial.history ?? []) {
      await this.commit(resolveRefs(toPatchInput(step.operations), this.refs), seedSourceId, step.label);
    }
    const head = await repo.getHead();
    if (!this.revisionByLabel.has(loaded.case.initial.acceptedRevisionLabel) && !(this.revisionByLabel.size === 0 && loaded.case.initial.acceptedRevisionLabel === "seed")) {
      throw new EnvError(`acceptedRevisionLabel ${loaded.case.initial.acceptedRevisionLabel} is not a committed label`);
    }
    this.s0 = this.refOf(head.revision);
    this.startHashes = tableHashes(this.db.sqlite);
    this.initialDigest = snapshotDigest(this.startHashes, { seq: head.seq, revisionId: head.revision.id });
  }

  private idCounter = 0;
  private allocateId(): string {
    // Fixture-ref IDs are deterministic in (seed, order); repository-generated IDs use a separate seeded stream.
    this.idCounter += 1;
    return `fx${this.options.seed.toString(16).padStart(4, "0")}${this.idCounter.toString(16).padStart(4, "0")}`;
  }

  private mustRef(ref: string): string {
    const id = this.refs[ref];
    if (!id) throw new EnvError(`unknown fixture ref ${ref}`);
    return id;
  }

  private async commit(ops: NewPatchOpInput[], sourceId: string, label: string): Promise<void> {
    const created = await this.repo.createPatchProposal({ operations: ops, sourceId });
    // Seed and history are the fixture's own accepted state: a legitimate cross-perspective attach/merge in them is confirmed
    // like any reviewer would (not counted as a candidate confirmation).
    const decided = await this.decideAsReviewer(this.repo, created.proposal.id, false);
    const head = await this.repo.getHead();
    this.revisionByLabel.set(label, decided?.revision?.seq ?? head.seq);
  }

  private refOf(revision: { seq: number; id: string; createdAt: string; historyComplete: boolean }): RevisionRef {
    return { kind: "revision", seq: revision.seq, revisionId: revision.id, createdAt: revision.createdAt, historyComplete: revision.historyComplete };
  }

  // --- agent-visible surface ---------------------------------------------------------------------------------

  /** Everything an agent may see (E3). Contains no expectations, graders, golden patches or other cases. */
  async observe(legacy = false): Promise<Observation> {
    this.agentEndHashes = null;
    const taskIds = new Set(this.sourceIds.task);
    const sources = await this.repo.listSources();
    const base: ObservationBase = {
      caseKey: this.loaded.key,
      task: {
        instruction: this.loaded.case.task.instruction,
        inputSourceIds: this.loaded.case.task.inputSourceRefs.map((r) => this.mustRef(r)),
        focusNodeIds: (this.loaded.case.task.focusNodeRefs ?? []).map((r) => this.mustRef(r)),
      },
      sources: sources.filter((s) => taskIds.has(s.id)).map((s) => ({ id: s.id, name: s.name, kind: s.kind, origin: s.origin, lines: sourceLines(s.content) })),
      head: this.s0,
      toolCatalog: [],
    };
    if (!legacy && this.loaded.case.tools.mode === "tools") {
      this.toolTrial ??= await ToolTrial.open(this);
      return { ...base, observationMode: "tools", toolCatalog: this.toolTrial.tools };
    }
    if (!legacy && this.loaded.case.tools.mode === "fast_pack") {
      const result = await this.repo.retrieveContext({
        purpose: this.loaded.case.kind === "qa" ? "qa" : "patch_matching",
        query: [base.task.instruction, ...base.sources.flatMap((source) => source.lines)].join("\n").slice(0, 400_000),
        focus: base.task.focusNodeIds,
        revision: this.s0.seq,
      });
      this.deliveredPack = observePack(result.data.pack);
      return { ...base, observationMode: "fast_pack", pack: result.data.pack.text };
    }
    const graph = await this.repo.getGraphAt(this.s0.seq);
    if (legacy) {
      const head = await this.repo.getGraph();
      const ordered = head.nodes.slice(0, 400);
      const ids = ordered.map((node) => node.id);
      const { text } = encodeExistingGraph(ordered);
      this.deliveredPack = { nodeIds: ids, edgeIds: [], excerpts: [], sourceIds: [], anchorIds: [], chars: text.length, bytes: Buffer.byteLength(text), estimatedTokens: estimateTokens(text) };
      return {
        ...base,
        observationMode: "legacy",
        graph: { nodes: ordered.map(({ id, type, title, domain }) => ({ id, type, title, domain })), edges: [], anchors: [] },
      };
    }
    return {
      ...base,
      observationMode: "full_graph",
      graph: {
        nodes: graph.nodes.map((n) => ({ id: n.id, type: n.type, title: n.title, body: n.body, domain: n.domain, status: n.status, stopNote: n.stopNote, confidence: n.confidence, claimAttribution: n.claimAttribution, frontier: n.frontier, sourceRefs: n.sourceRefs })),
        edges: graph.edges.map((e) => ({ id: e.id, sourceId: e.sourceId, targetId: e.targetId, type: e.type })),
        anchors: graph.anchors,
      },
    };
  }

  // --- evaluator-only surface --------------------------------------------------------------------------------

  snapshotNow(): { tables: TableHashes; digest: string } {
    const tables = tableHashes(this.db.sqlite);
    return { tables, digest: digestOf(tables) };
  }

  /** The evaluator-only repository handle. Handed to fault agents only through the runner (never in `observe()`). */
  rawRepository(): GraphRepository {
    return this.repo;
  }

  /** Records the table state at the moment the candidate is returned (C2's agent phase). */
  private markAgentEnd(): void {
    this.agentEndHashes = tableHashes(this.db.sqlite);
  }

  private lastResult: SubmitResult | null = null;
  private evidenceCache: Evidence | null = null;

  /**
   * Evaluator-side validation without committing anything: the analogue of #21's `graph_validate_patch` for scripted
   * agents that repair (slice 1) and for the validator acceptance set.
   */
  async precheck(raw: unknown, run: RunConfig): Promise<{ parseIssues: string[] | null; verdict: Verdict | null }> {
    const parsed = parseCandidate(raw);
    if (!parsed.ok) return { parseIssues: parsed.issues, verdict: null };
    if (parsed.candidate.kind !== "patch") return { parseIssues: null, verdict: { status: "valid", diagnostics: [] } };
    const operations = this.assignOpIds(parsed.candidate);
    return { parseIssues: null, verdict: await validateAtS0({ env: this, operations, sourceRefs: parsed.candidate.sourceRefs ?? [], run }) };
  }

  /** Validate at S0, apply evaluator-owned interleave, then review the candidate against its original base. */
  async submit(raw: unknown, run: RunConfig): Promise<SubmitResult> {
    if (this.submitted) throw new EnvError("submit() may be called once per environment instance");
    this.submitted = true;
    if (this.toolTrial) {
      const { observation, calls, failures } = await this.toolTrial.finish();
      this.deliveredPack = observation;
      this.toolCounts = { calls, failures };
    }
    this.markAgentEnd();
    const s0 = this.s0;
    const fallbackDigest = `sha256:${digestOf(raw ?? null)}` as const;
    const base = { s0, s1: s0, s2: s0, operations: [] as NewPatchOpInput[], verdict: null as Verdict | null, parseIssues: null as string[] | null, applied: "not_applied" as SubmitResult["applied"], candidateDigest: fallbackDigest };
    const finish = async (r: Omit<SubmitResult, "s0" | "s1" | "s2" | "operations" | "verdict" | "parseIssues" | "applied" | "candidateDigest"> & Partial<SubmitResult>): Promise<SubmitResult> => {
      const candidateDigest = r.candidateDigest ?? r.verdict?.candidateDigest ?? fallbackDigest;
      const result: SubmitResult = { ...base, ...r, candidateDigest } as SubmitResult;
      this.lastResult = result;
      return result;
    };

    const parsed = parseCandidate(raw);
    if (!parsed.ok) return finish({ outcome: "invalid", candidate: null, parseIssues: parsed.issues });
    const candidate = parsed.candidate;
    if (candidate.kind !== "patch") return finish({ outcome: candidate.kind, candidate });

    const operations = this.assignOpIds(candidate);
    const verdict = await validateAtS0({ env: this, operations, sourceRefs: candidate.sourceRefs ?? [], run });
    if (verdict.status === "invalid") return finish({ outcome: "invalid", candidate, operations, verdict });
    if (verdict.status === "unavailable" && verdict.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED")) {
      return finish({ outcome: "invalid", candidate, operations, verdict });
    }
    if (verdict.status !== "valid") return finish({ outcome: "error", candidate, operations, verdict });

    for (const [index, step] of (this.loaded.case.interleave ?? []).entries()) {
      await this.commit(resolveRefs(toPatchInput(step.operations), this.refs), this.seedSourceId, `interleave-${index}`);
    }
    const s1Head = await this.repo.getHead();
    const s1 = this.refOf(s1Head.revision);
    const s1Hashes = tableHashes(this.db.sqlite);
    this.s1Hashes = s1Hashes;
    const baseline = await this.deriveMergeBaseline(operations, run);
    if (baseline === "needs_confirmation") {
      this.mergeBaselineValue = null;
      return finish({ outcome: "patch", candidate, operations, verdict, applied: "needs_confirmation", s1, s2: s1 });
    }
    this.mergeBaselineValue = baseline;
    const applied = await this.testApply(operations, run);
    const s2Head = await this.repo.getHead();
    return finish({ outcome: applied === "stale_conflict" ? "reject_stale" : "patch", candidate, operations, verdict, applied, s1, s2: this.refOf(s2Head.revision) });
  }

  private s1Hashes: TableHashes | null = null;
  private mergeBaselineValue: MergeBaseline | null = null;

  /** Every page of the committed diff (the repository pages at 200 entries); never silently truncated. */
  private async fullDiff(from: number, to: number): Promise<GraphDiff> {
    const diff = await this.repo.diffRevisions(from, to);
    const entries = [...diff.entries];
    const seen = new Set<string>();
    let cursor = diff.page.nextCursor;
    while (cursor) {
      if (seen.has(cursor)) throw new EnvError("diff pagination did not advance");
      seen.add(cursor);
      const next = await this.repo.diffRevisions(from, to, { cursor });
      entries.push(...next.entries);
      cursor = next.page.nextCursor;
    }
    return { ...diff, entries, page: { ...diff.page, nextCursor: null } };
  }

  /**
   * The implied baseline (see `MergeBaseline`): the candidate's patch applied to a throw-away clone of S1 through #6's real
   * review path with every explicit write to `claimAttribution` / `sourceRefs` and every `attach_source` neutralized in
   * place (same operations, same `dependsOn`, same order). #6 therefore orders, skips, materializes drafts and moves or
   * materializes anchors exactly as in the real commit, while the candidate's own writes to those fields are absent from
   * the result. Not derivable → the trial fails loudly (`EnvError`), never a guess.
   */
  private async deriveMergeBaseline(operations: NewPatchOpInput[], run: RunConfig): Promise<MergeBaseline | "needs_confirmation" | null> {
    if (!operations.some((op) => op.kind === "merge_nodes")) return null;
    const s1Graph = await this.repo.getGraphAt((await this.repo.getHead()).seq);
    const s1NodeIds = new Set(s1Graph.nodes.map((node) => node.id));
    const taken = new Set<string>([...s1NodeIds, ...s1Graph.edges.map((e) => e.id), ...s1Graph.anchors.map((a) => a.id)]);
    for (const op of operations) {
      if (op.kind === "add_node" && op.node.id) taken.add(op.node.id);
      if (op.kind === "add_edge" && op.edge.id) taken.add(op.edge.id);
      if (op.opId) taken.add(op.opId);
    }
    const neutral = operations.map((op): NewPatchOpInput => {
      // An attachment to an existing node is neutralized; one to a node created in the same patch stays (it has no S1 value).
      if (op.kind === "attach_source" && s1NodeIds.has(op.nodeId)) return { opId: op.opId, kind: "update_node", nodeId: op.nodeId, set: {}, dependsOn: op.dependsOn };
      if (op.kind === "update_node") {
        const { claimAttribution: _claim, sourceRefs: _refs, ...set } = op.set;
        return { opId: op.opId, kind: "update_node", nodeId: op.nodeId, set, dependsOn: op.dependsOn };
      }
      return op;
    });
    const s1 = await this.repo.getGraphAt((await this.repo.getHead()).seq);
    const s1Anchors = new Set(s1.anchors.map((a) => a.id));
    const clone = await this.db.clone();
    try {
      let tick = 0;
      let n = 0;
      const repo = new SqlGraphRepository(clone.sql, { now: () => new Date(CLOCK_EPOCH_MS + (1_000_000 + tick++) * 1000), newId: () => {
          let id: string;
          do id = `baseline-${(n++).toString(16)}`;
          while (taken.has(id));
          return id;
        },
      });
      const created = await repo.createPatchProposal({
        operations: neutral,
        base: this.s0.seq,
        sourceId: this.sourceIds.primary,
        producingClaimOrigin: run.producingClaimOrigin,
        producingSpeaker: run.producingSpeaker,
      });
      if (created.proposal.status !== "no_change") await this.decideAsReviewer(repo, created.proposal.id);
      const graph = await repo.getGraphAt((await repo.getHead()).seq);
      const nodes: MergeBaseline["nodes"] = new Map(graph.nodes.map((node) => [node.id, { sourceRefs: node.sourceRefs, claimAttribution: node.claimAttribution }]));
      const anchors: MergeBaseline["anchors"] = graph.anchors
        .filter((a) => !s1Anchors.has(a.id) && s1NodeIds.has(a.nodeId))
        .map((a) => ({ node: a.nodeId, source: a.sourceId, lineStart: a.anchor?.lineStart ?? null, lineEnd: a.anchor?.lineEnd ?? null, attribution: a.claimAttribution }));
      return { nodes, anchors };
    } catch (error) {
      // Confirmations that never converge are the candidate's outcome (nothing applies), not an environment failure.
      if (error instanceof ConflictError && error.code === "ATTRIBUTION_CONFLICT") return "needs_confirmation";
      // Stale conflicts with S1 are adjudicated by testApply() against the real candidate (returns stale_conflict / reject_stale).
      if (error instanceof ConflictError) return null;
      if (error instanceof UnprocessableError && error.code === "REFERENCE_REMOVED_SINCE_BASE") return null;
      throw new EnvError(`implied baseline not derivable: ${(error as Error).message}`);
    } finally {
      await clone.close();
    }
  }

  private assignOpIds(candidate: PatchCandidate): NewPatchOpInput[] {
    return toPatchInput(candidate.operations).map((op, i) => (op.opId ? op : ({ ...op, opId: `op-${i + 1}` } as NewPatchOpInput)));
  }

  /**
   * The review decision a human reviewer would make: accept everything and, where #6 asks for confirmation of a
   * cross-perspective merge/attach (#3), confirm exactly the pairs it lists (only what the reviewer is shown, judged on the
   * state the earlier operations left). Later operations can surface further pairs once earlier ones are confirmed, so this
   * repeats (bounded) until #6 accepts. The confirmations are counted in `reviewerConfirmations`.
   */
  /** Upper bound on simulated reviewer confirmation rounds (test-overridable). */
  maxReviewRounds = 32;

  private async decideAsReviewer(repo: GraphRepository, proposalId: string, countAsCandidate = true): Promise<Awaited<ReturnType<GraphRepository["decideOperations"]>> | undefined> {
    const confirmations = new Map<string, MergeConflictConfirmation>();
    for (let round = 0; round < this.maxReviewRounds; round++) {
      try {
        const decided = await repo.decideOperations(proposalId, { accept: "all", ...(confirmations.size > 0 ? { confirmMergeConflicts: [...confirmations.values()] } : {}) });
        if (countAsCandidate) this.reviewerConfirmations += confirmations.size;
        return decided;
      } catch (error) {
        if (!(error instanceof ConflictError) || error.code !== "ATTRIBUTION_CONFLICT") throw error;
        const pairs = (error.details?.pairs ?? []) as AttributionConflictPair[];
        const fresh = pairs.filter((p) => p.opId !== undefined && !(JSON.stringify(confirmations.get(p.opId)?.from) === JSON.stringify(p.from) && JSON.stringify(confirmations.get(p.opId)?.into) === JSON.stringify(p.into)));
        if (pairs.length === 0 || fresh.length === 0) throw error;
        for (const { reason: _reason, ...pair } of fresh) confirmations.set(pair.opId!, pair);
      }
    }
    throw new ConflictError("cross-perspective confirmations did not converge", "ATTRIBUTION_CONFLICT");
  }

  /** Cross-perspective confirmations the simulated reviewer gave during test apply (informational). */
  reviewerConfirmations = 0;

  /**
   * Test apply uses the original base. The ordinary review path decides conflicts with the evaluator's interleave.
   */
  private async testApply(operations: NewPatchOpInput[], run: RunConfig): Promise<SubmitResult["applied"]> {
    let created: Awaited<ReturnType<GraphRepository["createPatchProposal"]>>;
    try {
      created = await this.repo.createPatchProposal({
        operations,
        base: this.s0.seq,
        sourceId: this.sourceIds.primary,
        producingClaimOrigin: run.producingClaimOrigin,
        producingSpeaker: run.producingSpeaker,
      });
    } catch (error) {
      if (error instanceof ConflictError && error.code === "REFERENCE_REMOVED_SINCE_BASE") return "stale_conflict";
      if (error instanceof UnprocessableError && error.code === "REFERENCE_REMOVED_SINCE_BASE") return "stale_conflict";
      throw error;
    }
    if (created.proposal.status === "no_change") return "no_change";
    try {
      await this.decideAsReviewer(this.repo, created.proposal.id);
      return "applied";
    } catch (error) {
      if (error instanceof ConflictError && error.code === "ATTRIBUTION_CONFLICT") {
        await this.repo.discardProposal(created.proposal.id).catch(() => undefined);
        return "needs_confirmation";
      }
      if (error instanceof ConflictError) {
        await this.repo.discardProposal(created.proposal.id).catch(() => undefined);
        return "stale_conflict";
      }
      if (error instanceof UnprocessableError) throw new EnvError(`test apply refused a validated candidate: ${error.code} ${error.message}`);
      throw error;
    }
  }

  /** Snapshots and diffs the grader reads. Only the evaluator process holds this. */
  async evidence(): Promise<Evidence> {
    if (this.evidenceCache) return this.evidenceCache;
    const result = this.lastResult;
    if (!result) throw new EnvError("evidence() before submit()");
    const s2Hashes = tableHashes(this.db.sqlite);
    const graphS0 = await this.repo.getGraphAt(this.s0.seq);
    const headSeq = (await this.repo.getHead()).seq;
    const graphS1 = await this.repo.getGraphAt(result.s1.seq);
    const graphS2 = await this.repo.getGraphAt(headSeq);
    const diffS1S2 = result.s1.seq === result.s2.seq ? null : await this.fullDiff(result.s1.seq, result.s2.seq);
    const sources = await this.repo.listSources();
    const taskIds = new Set(this.sourceIds.task);
    const sourceContent = new Map(sources.map((s) => [s.id, { id: s.id, origin: s.origin, content: s.content, role: (taskIds.has(s.id) ? "task" : "existing") as "task" | "existing" }]));
    this.evidenceCache = {
      graphS0,
      graphS1,
      graphS2,
      diffS1S2,
      mergeBaseline: this.mergeBaselineValue,
      diffS0S1: result.s0.seq === result.s1.seq ? null : await this.fullDiff(result.s0.seq, result.s1.seq),
      hashes: { start: this.startHashes, agentEnd: this.agentEndHashes ?? this.startHashes, s1: this.s1Hashes ?? this.agentEndHashes ?? this.startHashes, s2: s2Hashes },
      sourceContent,
    };
    return this.evidenceCache;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.db.close();
  }
}
