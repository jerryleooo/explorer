import { normalizeSourceOrigin, type Extraction, type ExtractorInfo } from "../domain/types";
import { AgentaabError, AgentaabRuntimeClient, agentaabConfigFrom, type AgentaabConfig } from "./agentaabRuntime";
import { encodeExistingGraph } from "../retrieval/pack";
import { numberLines, type ExtractionInput, type GraphExtractor } from "./extraction";
import {
  CAPABILITY_ID,
  RuntimeExtractionOutputSchema,
  toExtraction,
  type ExtractionCapabilityInput,
  type LegacyExtractionCapabilityInput,
} from "./extractionContract";

export { AgentaabError, agentaabConfigFrom, type AgentaabConfig };

/**
 * Runs graph extraction through a released agentaab capability. Model choice, provider
 * credentials, cost accounting and traces stay in agentaab; this client only sends inputs
 * and validates the structured result.
 */
export class AgentaabGraphExtractor implements GraphExtractor {
  readonly info: ExtractorInfo;
  private readonly client: AgentaabRuntimeClient;

  constructor(
    config: AgentaabConfig,
    fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.client = new AgentaabRuntimeClient(config, fetchImpl);
    this.info = { capabilityId: CAPABILITY_ID, capabilityVersion: `agentaab:${config.businessSlug}` };
  }

  async extract(input: ExtractionInput): Promise<Extraction> {
    const published = await this.client.discover("extract-exploration-graph");
    const legacyInputs: LegacyExtractionCapabilityInput = {
      document: numberLines(input.source.content),
      source_name: input.source.name,
      source_kind: input.source.kind,
      // The selection is already packed (#20 §8.3): exactly these rows are sent, and these ids are the ones the model may cite.
      existing_graph: encodeExistingGraph(input.existing).text,
      domain_hint: input.domainHint,
    };
    // Only send `source_origin` when the published capability's runtime-config explicitly advertises it.
    const acceptsSourceOrigin = published.inputProperties?.has("source_origin") === true;
    const inputs: ExtractionCapabilityInput | LegacyExtractionCapabilityInput = acceptsSourceOrigin
      ? { ...legacyInputs, source_origin: normalizeSourceOrigin(input.source.origin) }
      : legacyInputs;
    const result = await this.client.complete(published.endpoint, inputs);

    const parsed = RuntimeExtractionOutputSchema.safeParse(result.output);
    if (!parsed.success) {
      throw new AgentaabError("The capability returned a graph that does not match the extraction contract.", 422, "report_contract_mismatch");
    }
    return toExtraction(parsed.data, {
      ...this.info,
      ...(result.model ? { model: result.model } : {}),
      ...(result.traceId ? { traceId: result.traceId } : {}),
    });
  }
}
