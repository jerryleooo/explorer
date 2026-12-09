import type { CreationReceipt, GraphRepository } from "../domain/repository";
import { RetrievalError } from "../retrieval/errors";
import { encodeExistingGraph } from "../retrieval/pack";
import type { RetrievalPort } from "../retrieval/port";
import { normalizeSourceOrigin, type Extraction, type Proposal, type SourceKind, type SourceOrigin } from "../domain/types";
import { sanitizeExtraction, type GraphExtractor } from "./extraction";
import { lexicalMergeCandidates } from "./similarity";

export interface ImportRequest {
  kind: SourceKind;
  origin?: SourceOrigin;
  name: string;
  content: string;
  domain?: string;
  idempotencyKey?: string;
  /** Extraction option as submitted; part of the request identity. */
  extractorChoice?: "ai" | "structural";
}

export const MAX_SOURCE_CHARS = 400_000;

/** Import → extract → proposed graph. Nothing touches the long-term graph until the proposal is accepted. */
export async function importSource(
  repo: GraphRepository & RetrievalPort,
  extractor: GraphExtractor,
  request: ImportRequest,
): Promise<Proposal & { replayed?: boolean }> {
  const { idempotencyKey, ...submitted } = request;
  return repo.withCreationKey(idempotencyKey, { endpoint: "POST /api/imports", ...submitted }, (receipt) =>
    extractAndPropose(repo, extractor, request, receipt),
  );
}

async function extractAndPropose(
  repo: GraphRepository & RetrievalPort,
  extractor: GraphExtractor,
  request: ImportRequest,
  receipt: CreationReceipt | undefined,
): Promise<Proposal> {
  const origin = normalizeSourceOrigin(request.origin);
  const ready = await repo.ensureRetrievalReady();
  const retrievalOn = ready.status !== "unsupported" && ready.status !== "uninitialized";
  const indexReady = ready.status === "ready";
  const wantsContext = request.extractorChoice !== "structural";
  if (retrievalOn && wantsContext && !indexReady) {
    // The build continues on the retry (§5.6); the import itself is not run against a partial index.
    throw new RetrievalError("SEARCH_INDEX_UNAVAILABLE", { reason: "building" });
  }

  // The selection is read at the head this import pins as its input base; the model only sees what was packed.
  let rows: Array<{ id: string; type: string; title: string; domain: string }> = [];
  let base: number | undefined;
  if (retrievalOn) {
    base = (await repo.getHead()).seq;
    if (wantsContext) {
      const context = await repo.retrieveContext({
        purpose: "patch_matching",
        query: request.content.slice(0, MAX_SOURCE_CHARS),
        budget: { maxChars: 60_000 },
        maxNodes: 120,
        revision: base,
      });
      const byId = new Map(context.data.nodes.map((n) => [n.id, n]));
      rows = context.data.pack.nodeIds.map((id) => byId.get(id)!).map((n) => ({ id: n.id, type: n.type, title: n.title, domain: n.domain }));
    }
  }
  const sent = encodeExistingGraph(rows);
  const raw = await extractor.extract({
    source: { kind: request.kind, origin, name: request.name, content: request.content },
    existing: rows as never,
    domainHint: request.domain?.trim() ?? "",
  });
  const extraction = sanitizeExtraction(raw, request.content, sent.ids);

  const byKey = new Map(extraction.mergeCandidates.map((m) => [m.key, m]));
  let mergeUnavailable = !retrievalOn || !indexReady;
  if (!mergeUnavailable) {
    for (const node of extraction.nodes) {
      let found: Awaited<ReturnType<typeof repo.searchNodes>>;
      try {
        found = await repo.searchNodes({ query: node.title, limit: 5, revision: base });
      } catch (err) {
        if (err instanceof RetrievalError) {
          mergeUnavailable = true;
          break;
        }
        throw err;
      }
      for (const lexical of lexicalMergeCandidates([node], found.data.items)) {
        if (!byKey.has(lexical.key)) byKey.set(lexical.key, lexical);
      }
    }
  }
  const final: Extraction = mergeUnavailable
    ? { ...extraction, extractor: { ...extraction.extractor, mergeCandidates: "unavailable" } }
    : extraction;

  return repo.createProposal({
    source: { kind: request.kind, origin, name: request.name.trim() || "Untitled source", content: request.content },
    domain: request.domain?.trim() || extraction.domain,
    extraction: final,
    mergeCandidates: [...byKey.values()],
    inputKind: "import",
    ...(base !== undefined ? { expectedBaseSeq: base } : {}),
    receipt,
  });
}
