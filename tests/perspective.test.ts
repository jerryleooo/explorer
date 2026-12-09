import { beforeEach, describe, expect, it } from "vitest";
import {
  PERSPECTIVE_BUCKETS,
  formatPerspectiveFilter,
  matchesPerspective,
  parsePerspectiveFilter,
  perspectiveBucket,
  sourcePerspectiveBucket,
  togglePerspective,
  type PerspectiveBucket,
} from "../src/domain/attribution";
import { CLAIM_ORIGINS, SOURCE_ORIGINS, type ClaimAttribution, type ExplorationNode, type SourceOrigin } from "../src/domain/types";
import { filterView, searchNodes } from "../src/domain/viewFilter";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { NodeSqliteDatabase } from "./nodeSqlite";

const claim = (origin: ClaimAttribution["origin"]): ClaimAttribution => ({ origin, speaker: null, evidence: null });

describe("perspective buckets", () => {
  it("maps every claim and source origin, folding mixed and unknown into one bucket", () => {
    expect(CLAIM_ORIGINS.map((o) => [o, perspectiveBucket(claim(o))])).toEqual(
      CLAIM_ORIGINS.map((o) => [o, o === "mixed" || o === "unknown" ? "other" : o]),
    );
    expect(Object.fromEntries(SOURCE_ORIGINS.map((o) => [o, sourcePerspectiveBucket(o)]))).toEqual({
      personal: "personal",
      external: "external",
      mixed: "other",
      unknown: "other",
    });
  });

  it("matches everything without a filter and combines selected buckets with OR", () => {
    for (const o of CLAIM_ORIGINS) expect(matchesPerspective(claim(o), null)).toBe(true);
    const filter = new Set<PerspectiveBucket>(["external", "ai"]);
    expect(CLAIM_ORIGINS.filter((o) => matchesPerspective(claim(o), filter)).sort()).toEqual(["ai", "external"]);
  });

  it("round-trips the URL value, ignoring unknown entries", () => {
    expect(formatPerspectiveFilter(parsePerspectiveFilter("ai,bogus,external,ai"))).toBe("external,ai");
    expect(parsePerspectiveFilter(null)).toBeNull();
    expect(parsePerspectiveFilter("")).toBeNull();
    expect(parsePerspectiveFilter("bogus")).toBeNull();
    expect(formatPerspectiveFilter(togglePerspective(null, "ai"))).toBe("ai");
    expect(togglePerspective(new Set<PerspectiveBucket>(["ai"]), "ai")).toBeNull();
  });
});

describe("C2: filtering the accepted canonical sample", () => {
  const MIXED = [
    "# HBM Supply Research",
    "Me: Q: Will HBM supply remain constrained through 2027?",
    "> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027",
    "Me: Hypothesis: Hyperscaler capex digestion could cause demand to be overestimated",
    "> Assistant: Opportunity: Track quarterly memory supplier capex guidance vs. GPU shipment revisions",
    "> Evidence: Spot DRAM pricing reportedly softened in early channel checks",
    "Next: Compare HBM3e yield ramp across SK Hynix and Micron",
  ].join("\n");

  let repo: SqlGraphRepository;
  let nodes: ExplorationNode[];
  let all: Set<string>;

  beforeEach(async () => {
    repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-09T10:00:00.000Z") });
    const add = async (name: string, origin: SourceOrigin, content: string) => {
      const proposal = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", origin, name, content });
      await repo.acceptProposal(proposal.id);
    };
    await add("hbm-mixed.md", "mixed", MIXED);
    await add("personal-note.md", "personal", "Hypothesis: HBM demand may be overestimated");
    await add("report.md", "external", "Evidence: HBM supply will be constrained");
    nodes = (await repo.getGraph()).nodes;
    all = new Set(nodes.map((n) => n.id));
  });

  /** Node ids named by source and line, so assertions read like the sample. */
  const label = (id: string) => {
    const n = nodes.find((node) => node.id === id)!;
    const line = n.provenance.anchor!.lineStart;
    // Only the two single-line notes anchor on line 1.
    return line === 1 ? n.title : `L${line}`;
  };
  const shown = (ids: ReadonlySet<string>) => [...ids].map(label).sort();
  const view = (buckets: PerspectiveBucket[] | null, selectedId: string | null = null) =>
    filterView(nodes, all, { onlyFrontiers: false, perspective: buckets && new Set(buckets), selectedId });

  it("shows exactly the nodes of each bucket and of combinations", () => {
    expect(view(null).visible.size).toBe(8);
    expect(shown(view(["personal"]).visible)).toEqual(["HBM demand may be overestimated", "L2", "L4"]);
    expect(shown(view(["external"]).visible)).toEqual(["HBM supply will be constrained", "L3"]);
    expect(shown(view(["ai"]).visible)).toEqual(["L5"]);
    expect(shown(view(["other"]).visible)).toEqual(["L6", "L7"]);
    expect(shown(view(["external", "ai"]).visible)).toEqual(["HBM supply will be constrained", "L3", "L5"]);
    expect(view([...PERSPECTIVE_BUCKETS]).visible.size).toBe(8);
  });

  it("keeps the selected node visible and lays out the same nodes whatever the filter", () => {
    const l2 = nodes.find((n) => n.provenance.anchor?.quote.startsWith("Me: Q:"))!.id;
    const filtered = view(["ai"], l2);
    expect(shown(filtered.visible)).toEqual(["L2", "L5"]);
    expect(filtered.laidOut).toEqual(view(null).laidOut);
  });

  it("applies after the frontier filter", () => {
    const result = filterView(nodes, all, { onlyFrontiers: true, perspective: new Set<PerspectiveBucket>(["other"]), selectedId: null });
    expect(shown(result.visible)).toEqual(["L7"]);
    expect([...result.laidOut].every((id) => nodes.find((n) => n.id === id)!.frontier !== null)).toBe(true);
  });

  it("follows the filter in search and counts the matches left outside", () => {
    const everything = searchNodes(nodes, "HBM", null);
    expect(everything.outsideFilter).toBe(0);
    const external = searchNodes(nodes, "HBM", new Set<PerspectiveBucket>(["external"]));
    expect(external.results.every((n) => perspectiveBucket(n.claimAttribution) === "external")).toBe(true);
    expect(external.results.length).toBeGreaterThan(0);
    expect(external.outsideFilter).toBe(everything.results.length - external.results.length);
    const none = searchNodes(nodes, "overestimated", new Set<PerspectiveBucket>(["ai"]));
    expect(none).toMatchObject({ results: [], outsideFilter: 2 });
    expect(searchNodes(nodes, "  ", null)).toEqual({ results: [], outsideFilter: 0 });
  });
});
