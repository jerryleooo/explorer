import type { ExtractorInfo } from "../domain/types";
import { AgentaabError, AgentaabRuntimeClient, type AgentaabConfig, type CompletionOptions } from "../import/agentaabRuntime";
import { ANSWER_CAPABILITY_ID, ANSWER_SCHEMA_VERSION, AnswerInputSchema, type AnswerOutput } from "./answerContract";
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
  runtime?: CompletionOptions;
  /** On a retry, the release and schema version the first attempt started on (§6.1). */
  expectedRelease?: string;
  expectedSchemaVersion?: string;
}

export interface AnswerProduction {
  output: AnswerOutput;
  producer: Partial<ExtractorInfo>;
}

/** Port: the agentaab-backed answerer plugs in here. Without one, an AI ask turn is refused. */
export interface AiAnswerer {
  /** The capability and release this answerer will invoke, recorded on the turn before the first call. */
  readonly capability?: { id: string; release: string | null; schemaVersion?: string };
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

  get capability(): { id: string; release: string | null; schemaVersion: string } {
    return { id: ANSWER_CAPABILITY_ID, release: this.config.release ?? null, schemaVersion: this.config.requireStructuredResult ? "2" : ANSWER_SCHEMA_VERSION };
  }

  async answer(request: AnswerRequest): Promise<AnswerProduction> {
    let client: AgentaabRuntimeClient;
    try {
      client = new AgentaabRuntimeClient(this.config, this.fetchImpl);
    } catch (err) {
      if (err instanceof AgentaabError) throw new ProducerError(err.message, err.code, false, false);
      throw err;
    }
    const inputs = AnswerInputSchema.parse({ question: request.question, graph_context: request.graphContext, draft_context: request.draftContext, language: request.language });
    // The deployment is pinned to one Capability Release and schema version; discovery and the completion must both report them.
    const pinned = client.pinnedRelease;
    if (!pinned) throw new ProducerError("This deployment has no pinned capability release (AGENTAAB_ANSWER_RELEASE).", "invalid_configuration", false, false);
    if (request.expectedRelease && request.expectedRelease !== pinned) {
      throw new ProducerError(`This turn was started on capability release ${request.expectedRelease}, but this deployment is now pinned to ${pinned}. Ask again as a new turn.`, "CAPABILITY_RELEASE_MISMATCH", false, false);
    }
    const schema = request.expectedSchemaVersion ?? this.capability.schemaVersion;
    if (schema !== this.capability.schemaVersion) {
      throw new ProducerError(`This turn was started on schema version ${schema}, but this deployment speaks ${this.capability.schemaVersion}. Ask again as a new turn.`, "CAPABILITY_RELEASE_MISMATCH", false, false);
    }
    let runtime: Awaited<ReturnType<AgentaabRuntimeClient["discover"]>>;
    try {
      runtime = await client.discover(ANSWER_CAPABILITY_ID);
    } catch (err) {
      // Nothing has been invoked yet, so nothing can have been charged.
      if (err instanceof AgentaabError) throw new ProducerError(err.message, err.code, err.status >= 500 || err.status === 429, false);
      throw err;
    }
    if (runtime.release !== pinned) throw releaseMismatch(pinned, runtime.release, false);
    if (runtime.schemaVersion !== null && runtime.schemaVersion !== schema) throw schemaMismatch(schema, runtime.schemaVersion, false);
    if (!runtime.inputProperties) throw new ProducerError(`The published ${ANSWER_CAPABILITY_ID} capability does not publish its input schema, so it cannot be verified.`, "capability_schema_unverified", false, false);
    const missing = Object.keys(inputs).filter((k) => !runtime.inputProperties!.has(k));
    if (missing.length) throw new ProducerError(`The published ${ANSWER_CAPABILITY_ID} capability does not accept: ${missing.join(", ")}. Publish the current definition.`, "capability_out_of_date", false, false);
    let result: Awaited<ReturnType<AgentaabRuntimeClient["complete"]>>;
    try {
      result = await client.complete(runtime.endpoint, inputs, request.signal, request.runtime);
    } catch (err) {
      if (err instanceof AgentaabError) {
        const retryable = err.status >= 500 || err.status === 429 || err.code === "runtime_unavailable";
        // Once the POST left, a timeout, a 5xx or an unreadable response may still have run (and been charged).
        throw new ProducerError(err.message, err.code, retryable, err.status >= 500 || err.code === "runtime_unavailable");
      }
      throw err;
    }
    if (result.release !== pinned) throw releaseMismatch(pinned, result.release, true);
    if (result.schemaVersion !== null && result.schemaVersion !== schema) throw schemaMismatch(schema, result.schemaVersion, true);
    return {
      output: toAnswerOutput(result.output),
      producer: {
        capabilityId: ANSWER_CAPABILITY_ID,
        capabilityVersion: pinned,
        schemaVersion: schema,
        ...(result.model ? { model: result.model } : {}),
        ...(result.traceId ? { traceId: result.traceId } : {}),
      },
    };
  }
}

function releaseMismatch(pinned: string, reported: string | null, charged: boolean): ProducerError {
  return new ProducerError(
    reported ? `The AI service reports capability release ${reported}, but this deployment is pinned to ${pinned}.` : `The AI service did not report a capability release, but this deployment is pinned to ${pinned}.`,
    "CAPABILITY_RELEASE_MISMATCH",
    false,
    charged,
  );
}

function schemaMismatch(expected: string, reported: string, charged: boolean): ProducerError {
  return new ProducerError(`The AI service reports schema version ${reported}, but this turn expects ${expected}.`, "CAPABILITY_RELEASE_MISMATCH", false, charged);
}
