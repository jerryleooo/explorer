import type { ExtractorInfo } from "../domain/types";
import { AgentaabError, AgentaabRuntimeClient, type AgentaabConfig } from "../import/agentaabRuntime";
import { ANSWER_CAPABILITY_ID, AnswerInputSchema, type AnswerOutput } from "./answerContract";
import { toAnswerOutput } from "./answerValidation";
import { ProducerError } from "./errors";

export interface AnswerRequest {
  question: string;
  /** #20's pack for purpose `qa`, at the turn's pinned revision. */
  graphContext: string;
  /** Labelled pending drafts; empty unless the turn set `includeDrafts`. */
  draftContext: string;
  language: "en" | "zh";
  signal: AbortSignal;
}

export interface AnswerProduction {
  output: AnswerOutput;
  producer: Partial<ExtractorInfo>;
}

/** Port: the agentaab-backed answerer plugs in here. Without one, an AI ask turn is refused. */
export interface AiAnswerer {
  answer(request: AnswerRequest): Promise<AnswerProduction>;
}

const CJK = /[㐀-鿿豈-﫿]/;
export const languageOf = (text: string): "en" | "zh" => (CJK.test(text) ? "zh" : "en");

/**
 * The agentaab `answer-from-graph` answerer: one completion over the pre-retrieved context (the single-completion path
 * of §6.1; the read-tool path needs #21 and agentaab #1472/#1473 and is not simulated). It returns what the model
 * said; `validateAnswer` decides what the user sees.
 */
export class AgentaabAnswerer implements AiAnswerer {
  constructor(
    private readonly config: AgentaabConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async answer(request: AnswerRequest): Promise<AnswerProduction> {
    let client: AgentaabRuntimeClient;
    try {
      client = new AgentaabRuntimeClient(this.config, this.fetchImpl);
    } catch (err) {
      if (err instanceof AgentaabError) throw new ProducerError(err.message, err.code, false, false);
      throw err;
    }
    const inputs = AnswerInputSchema.parse({ question: request.question, graph_context: request.graphContext, draft_context: request.draftContext, language: request.language });
    try {
      const runtime = await client.discover(ANSWER_CAPABILITY_ID);
      const pinned = client.pinnedRelease;
      if (pinned && runtime.release && runtime.release !== pinned) throw releaseMismatch(pinned, runtime.release);
      if (runtime.inputProperties) {
        const missing = Object.keys(inputs).filter((k) => !runtime.inputProperties!.has(k));
        if (missing.length) throw new ProducerError(`The published ${ANSWER_CAPABILITY_ID} capability does not accept: ${missing.join(", ")}. Publish the current definition.`, "capability_out_of_date", false, false);
      }
      const result = await client.complete(runtime.endpoint, inputs, request.signal);
      if (pinned && result.release && result.release !== pinned) throw releaseMismatch(pinned, result.release);
      return {
        output: toAnswerOutput(result.output),
        producer: {
          capabilityId: ANSWER_CAPABILITY_ID,
          capabilityVersion: result.release ?? runtime.release ?? "1",
          ...(result.model ? { model: result.model } : {}),
          ...(result.traceId ? { traceId: result.traceId } : {}),
        },
      };
    } catch (err) {
      if (err instanceof ProducerError) throw err;
      if (err instanceof AgentaabError) {
        const retryable = err.status >= 500 || err.status === 429 || err.code === "runtime_unavailable";
        throw new ProducerError(err.message, err.code, retryable, err.code === "runtime_unavailable");
      }
      throw err;
    }
  }
}

function releaseMismatch(pinned: string, reported: string): ProducerError {
  return new ProducerError(`The AI service reports capability release ${reported}, but this deployment is pinned to ${pinned}.`, "CAPABILITY_RELEASE_MISMATCH", false, false);
}
