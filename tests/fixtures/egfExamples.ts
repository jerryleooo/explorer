import { prettyCanonical } from "../../src/interchange/canonical";
import { exportSnapshot } from "../../src/interchange/export";
import { sealArtifact } from "../../src/interchange/seal";
import { GENERATOR } from "../../src/interchange/snapshot";
import { SqlGraphRepository } from "../../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../../src/storage/sqlWorkspaceStore";
import { NodeSqliteDatabase } from "../nodeSqlite";
import { seedGraphF } from "./graphF";

export const EXAMPLE_NAMESPACE = "00000000-0000-4000-8000-00000000e9f1";

/** Deterministic clock and IDs so the published examples never drift. */
function deterministic() {
  let id = 0;
  let tick = 0;
  return {
    newId: () => `id-${String(++id).padStart(5, "0")}`,
    now: () => new Date(Date.UTC(2026, 0, 1) + ++tick * 1000),
  };
}

/** The files under `docs/egf/examples/`: path (relative to the repo) -> content. */
export async function buildExamples(): Promise<Record<string, string>> {
  const db = new NodeSqliteDatabase();
  const { newId, now } = deterministic();
  const repo = new SqlGraphRepository(db, { newId, now });
  const seed = await seedGraphF(repo);
  const namespaces = new SqlNamespaceStore(db, "default", () => EXAMPLE_NAMESPACE, now);
  const deps = { repo, namespaces };

  const snapshot = await exportSnapshot(deps, { revision: "head", layout: true, deterministic: true });
  const scoped = await exportSnapshot(deps, { revision: "head", roots: [seed.ids.p!], depth: 1, deterministic: true });
  const head = await repo.getHead();

  const patch = await sealArtifact({
    format: "explorer-graph",
    formatVersion: "1.0",
    kind: "patch",
    profile: "knowledge",
    namespace: EXAMPLE_NAMESPACE,
    features: [],
    requires: [],
    generator: { ...GENERATOR },
    base: { namespace: EXAMPLE_NAMESPACE, seq: head.seq, revisionId: head.revision.id },
    sources: [],
    operations: [
      {
        opId: "op1",
        dependsOn: [],
        op: {
          kind: "add_node",
          nodeId: "$e2",
          node: {
            type: "evidence",
            title: "台积电 raised CoWoS capacity",
            body: "Supply-chain report: capacity target +20%",
            domain: "chips",
            confidence: 0.7,
            generationType: "human",
            claimAttribution: { origin: "external", speaker: "Supply Chain Report", evidence: null },
          },
        },
      },
      { opId: "op2", dependsOn: ["op1"], op: { kind: "add_edge", edgeId: "$x", sourceId: "$e2", targetId: seed.ids.a!, type: "supports" } },
      { opId: "op3", dependsOn: [], op: { kind: "update_node", nodeId: seed.ids.a!, set: { confidence: 0.7 }, expect: { confidence: 0.6 } } },
    ],
  });

  return {
    "docs/egf/examples/snapshot-graph-f.egf.json": prettyCanonical(snapshot),
    "docs/egf/examples/snapshot-scoped-boundary.egf.json": prettyCanonical(scoped),
    "docs/egf/examples/patch-example.egf.json": prettyCanonical(patch),
  };
}
