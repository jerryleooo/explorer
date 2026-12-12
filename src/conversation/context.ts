import { RetrievalError } from "../retrieval/errors";
import type { RetrievalPurpose, RetrievedEdge, RetrievedNode } from "../retrieval/types";
import type { SqlGraphRepository } from "../storage/sqlGraphRepository";
import { ProducerError } from "./errors";
import type { ContextManifest, TurnFocus } from "./types";

/** Bounds on what a conversation turn may read from #20. Constants in code, never from the client (§4.2). */
export const CONTEXT_MAX_NODES = 120;
export const CONTEXT_MAX_CHARS = 60_000;
/** How much of the input is used as the retrieval query; #20 picks the query terms from it. */
export const CONTEXT_QUERY_CHARS = 100_000;

export interface TurnContext {
  /** #20's pack: quoted, untrusted JSON Lines with ids, behind its constant data-envelope header. */
  graphContext: string;
  manifest: ContextManifest;
  /** Accepted node IDs the producer was shown (C5): the only existing IDs its output may name. */
  allowedNodeIds: Set<string>;
  nodes: RetrievedNode[];
  edges: RetrievedEdge[];
  /** The pack text the producer was shown, so a validator can tell what was actually shown from what was merely retrieved. */
  packText: string;
}

export interface TurnContextRequest {
  purpose: Extract<RetrievalPurpose, "patch_matching" | "qa">;
  query: string;
  focus?: TurnFocus;
  /** Accepted endpoints a refined draft references, added to the seeds. */
  extraSeedIds?: readonly string[];
  /** The pinned accepted revision (`base_revision_seq`). */
  revision: number;
}

/** The ids of the edge and evidence records that are really in the serialized pack, not of everything the query reached. */
export function packedRecords(text: string): { edgeIds: Set<string>; anchorIds: Set<string>; sourceIds: Set<string> } {
  const edgeIds = new Set<string>();
  const anchorIds = new Set<string>();
  const sourceIds = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let record: { t?: unknown; id?: unknown; ref?: { anchorId?: unknown; sourceId?: unknown } };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record.t === "edge" && typeof record.id === "string") edgeIds.add(record.id);
    if (record.t === "evidence") {
      if (typeof record.ref?.anchorId === "string") anchorIds.add(record.ref.anchorId);
      if (typeof record.ref?.sourceId === "string") sourceIds.add(record.ref.sourceId);
    }
  }
  return { edgeIds, anchorIds, sourceIds };
}

/**
 * #20 §9's "#9 mapping" column. A malformed query, an over-limit request or a bad cursor is our own bug, so it is not
 * retryable and carries its own code. A revision that cannot be served, an over-large history delta and a budget that
 * cannot hold the indispensable identity will not change on a retry. Only an index that is still building, or a map
 * whose history has not been initialised yet, is worth retrying. Codes only: no content reaches the message.
 */
const RETRYABLE: ReadonlySet<RetrievalError["code"]> = new Set(["SEARCH_INDEX_UNAVAILABLE", "REVISION_HISTORY_UNINITIALIZED"]);
const BUG: ReadonlySet<RetrievalError["code"]> = new Set(["INVALID_QUERY", "LIMIT_EXCEEDED", "CURSOR_INVALID"]);

export function contextError(err: RetrievalError): ProducerError {
  if (BUG.has(err.code)) {
    return new ProducerError(`The map context request was rejected (${err.code}). Nothing was changed.`, "CONTEXT_INVALID", false, false);
  }
  const retryable = RETRYABLE.has(err.code);
  return new ProducerError(
    `The map could not be read for this turn (${err.code}). Your input was kept${retryable ? "; you can retry." : "."}`,
    "CONTEXT_UNAVAILABLE",
    retryable,
    false,
  );
}

/**
 * Thin adapter over #20 (§4.2): builds the request, applies #9's constants and turns the result into the producer's
 * `graph_context` and the turn manifest. It stores IDs and trace metadata only, never content. A #20 failure (revision
 * not servable, index unavailable, ...) fails the turn with `CONTEXT_UNAVAILABLE` and the real reason: there is no
 * fallback to head, to a full-graph read or to the structural producer.
 */
export async function readTurnContext(repo: SqlGraphRepository, req: TurnContextRequest): Promise<TurnContext> {
  const seeds = [...new Set([...(req.focus?.nodeIds ?? []), ...(req.extraSeedIds ?? [])])];
  let result: Awaited<ReturnType<SqlGraphRepository["retrieveContext"]>>;
  try {
    result = await repo.retrieveContext({
      purpose: req.purpose,
      query: req.query.slice(0, CONTEXT_QUERY_CHARS),
      ...(seeds.length ? { focus: seeds } : {}),
      budget: { maxChars: CONTEXT_MAX_CHARS },
      maxNodes: CONTEXT_MAX_NODES,
      revision: req.revision,
    });
  } catch (err) {
    if (err instanceof RetrievalError) throw contextError(err);
    throw err;
  }
  const byId = new Map(result.data.nodes.map((n) => [n.id, n]));
  const nodes = result.data.pack.nodeIds.map((id) => byId.get(id)).filter((n): n is RetrievedNode => !!n);
  const packed = packedRecords(nodes.length === 0 ? "" : result.data.pack.text);
  const manifest: ContextManifest = {
    retrieval: "graph_query",
    nodeIds: nodes.map((n) => n.id),
    edgeIds: [...packed.edgeIds],
    anchorIds: [...packed.anchorIds],
    sourceIds: [...packed.sourceIds],
    maxNodes: CONTEXT_MAX_NODES,
    maxChars: CONTEXT_MAX_CHARS,
    truncated: result.data.pack.truncated || result.truncation.length > 0,
    omittedCount: result.data.pack.omittedCount,
    revisionServed: result.revision.seq,
    traceId: result.trace.queryId,
  };
  if (result.revision.seq !== req.revision) {
    throw new ProducerError("The map could not be read at this turn's revision. Your input was kept; you can retry.", "CONTEXT_UNAVAILABLE", true, false);
  }
  return { graphContext: nodes.length === 0 ? "" : result.data.pack.text, manifest, allowedNodeIds: new Set(manifest.nodeIds), nodes, edges: result.data.edges, packText: nodes.length === 0 ? "" : result.data.pack.text };
}

/** The context of a map with nothing in it: no retrieval is run and nothing is created to run one (an Ask on a fresh workspace). */
export function emptyTurnContext(revision: number): TurnContext {
  return {
    graphContext: "",
    manifest: { retrieval: "graph_query", nodeIds: [], edgeIds: [], anchorIds: [], sourceIds: [], maxNodes: CONTEXT_MAX_NODES, maxChars: CONTEXT_MAX_CHARS, truncated: false, omittedCount: 0, revisionServed: revision },
    allowedNodeIds: new Set(),
    nodes: [],
    edges: [],
    packText: "",
  };
}
