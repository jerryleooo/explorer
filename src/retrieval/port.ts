import type { EnsureOptions, EnsureResult } from "./searchIndex";
import type { ContextData, ContextQuery, NeighborhoodQuery, SearchQuery } from "./service";
import type { QueryResult, RetrievedEdge, RetrievedNode } from "./types";

/**
 * What import and explore-next need from retrieval (§10.3). Implemented by `SqlGraphRepository`; kept out of the
 * `GraphRepository` port so the web bundle never sees retrieval code.
 */
export interface RetrievalPort {
  /** Write-path helper: advances the search index by at most `maxSteps` (§5.6). */
  ensureRetrievalReady(opts?: EnsureOptions): Promise<EnsureResult>;
  retrieveContext(query: ContextQuery): Promise<QueryResult<ContextData>>;
  searchNodes(query: SearchQuery): Promise<QueryResult<{ items: RetrievedNode[] }>>;
  getNeighborhood(query: NeighborhoodQuery): Promise<QueryResult<{ nodes: RetrievedNode[]; edges: RetrievedEdge[] }>>;
}
