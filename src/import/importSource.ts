import type { CreationReceipt, GraphRepository } from "../domain/repository";
import { normalizeSourceOrigin, type Proposal, type SourceKind, type SourceOrigin } from "../domain/types";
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
  repo: GraphRepository,
  extractor: GraphExtractor,
  request: ImportRequest,
): Promise<Proposal & { replayed?: boolean }> {
  const { idempotencyKey, ...submitted } = request;
  return repo.withCreationKey(idempotencyKey, { endpoint: "POST /api/imports", ...submitted }, (receipt) =>
    extractAndPropose(repo, extractor, request, receipt),
  );
}

async function extractAndPropose(
  repo: GraphRepository,
  extractor: GraphExtractor,
  request: ImportRequest,
  receipt: CreationReceipt | undefined,
): Promise<Proposal> {
  const graph = await repo.getGraph();
  const existingIds = new Set(graph.nodes.map((n) => n.id));
  const origin = normalizeSourceOrigin(request.origin);
  const raw = await extractor.extract({
    source: { kind: request.kind, origin, name: request.name, content: request.content },
    existing: graph.nodes.map(({ id, type, title, domain }) => ({ id, type, title, domain })),
    domainHint: request.domain?.trim() ?? "",
  });
  const extraction = sanitizeExtraction(raw, request.content, existingIds);

  const byKey = new Map(extraction.mergeCandidates.map((m) => [m.key, m]));
  for (const lexical of lexicalMergeCandidates(extraction.nodes, graph.nodes)) {
    if (!byKey.has(lexical.key)) byKey.set(lexical.key, lexical);
  }

  return repo.createProposal({
    source: { kind: request.kind, origin, name: request.name.trim() || "Untitled source", content: request.content },
    domain: request.domain?.trim() || extraction.domain,
    extraction,
    mergeCandidates: [...byKey.values()],
    inputKind: "import",
    receipt,
  });
}
