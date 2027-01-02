import type { buildRunToolBinding } from "../agentTools/binding";

/**
 * The shared agentaab runtime client: configuration validation, runtime-config discovery, the completion-only and
 * business-scoped endpoint guards, token handling and error mapping. Model choice, provider credentials, cost
 * accounting and traces stay in agentaab; this only sends inputs and returns the structured result.
 * Used by the extract-exploration-graph extractor and by the conversation capabilities (propose-graph-patch,
 * answer-from-graph).
 */
export const DEFAULT_TIMEOUT_MS = 180_000;

export interface AgentaabConfig {
  /** e.g. https://api.agentaab.com/api */
  apiUrl: string;
  /** The Agent Business that serves the capability. */
  businessSlug: string;
  /** App-scoped runtime token (pk_app_…, sk_app_… or eu_rt_…), never a creator token or provider key. */
  runtimeToken: string;
  /** Required with a pk_app_ token: an app-scoped anon:… guest id. */
  guestId?: string;
  onBehalfOf?: string;
  requireStructuredResult?: boolean;
  /** The Capability Release this deployment is pinned to (release id / schema version); a different one fails the turn. */
  release?: string;
}

export class AgentaabError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

/** The gateway attests the release that served an invocation in this response header; it is not in the body. */
const RELEASE_HEADER = "x-promptaas-capability-release-id";

const STATUS_MESSAGES: Record<number, string> = {
  401: "The agentaab runtime token is invalid or expired.",
  402: "agentaab quota or credits are exhausted for this business.",
  403: "agentaab denied access to this business.",
  413: "This input exceeds the agentaab runtime input limit.",
  429: "agentaab rate limit reached; wait before trying again.",
};

type Env = {
  AGENTAAB_API_URL?: string;
  AGENTAAB_BUSINESS_SLUG?: string;
  AGENTAAB_RUNTIME_TOKEN?: string;
  AGENTAAB_GUEST_ID?: string;
};

/** Reads agentaab settings from the environment; null when AI extraction is not configured. */
export function agentaabConfigFrom(env: Env): AgentaabConfig | null {
  const { AGENTAAB_API_URL, AGENTAAB_BUSINESS_SLUG, AGENTAAB_RUNTIME_TOKEN, AGENTAAB_GUEST_ID } = env;
  if (!AGENTAAB_BUSINESS_SLUG || !AGENTAAB_RUNTIME_TOKEN) return null;
  return {
    apiUrl: AGENTAAB_API_URL || "https://api.agentaab.com/api",
    businessSlug: AGENTAAB_BUSINESS_SLUG,
    runtimeToken: AGENTAAB_RUNTIME_TOKEN,
    guestId: AGENTAAB_GUEST_ID,
  };
}

export type ConversationCapability = "patch" | "answer";

/** Whether the local settings can ever work: the same checks the client constructor makes, without any network call. */
export function configIsUsable(config: AgentaabConfig | null): config is AgentaabConfig {
  if (!config) return false;
  try {
    new AgentaabRuntimeClient(config);
    return true;
  } catch {
    return false;
  }
}

/**
 * Settings for one conversation capability. The per-capability business slug is required (there is no fallback to the
 * extraction business); token, guest id and API URL default to the shared `AGENTAAB_*` values (§6). The values are
 * validated by the client constructor and never logged.
 */
export function conversationConfigFrom(
  env: Env & {
    AGENTAAB_PATCH_BUSINESS_SLUG?: string;
    AGENTAAB_PATCH_RUNTIME_TOKEN?: string;
    AGENTAAB_PATCH_GUEST_ID?: string;
    AGENTAAB_PATCH_RELEASE?: string;
    AGENTAAB_ANSWER_BUSINESS_SLUG?: string;
    AGENTAAB_ANSWER_RUNTIME_TOKEN?: string;
    AGENTAAB_ANSWER_GUEST_ID?: string;
    AGENTAAB_ANSWER_RELEASE?: string;
  },
  capability: ConversationCapability,
): AgentaabConfig | null {
  const prefix = capability === "patch" ? "AGENTAAB_PATCH_" : "AGENTAAB_ANSWER_";
  const slug = env[`${prefix}BUSINESS_SLUG` as keyof typeof env];
  const token = env[`${prefix}RUNTIME_TOKEN` as keyof typeof env] || env.AGENTAAB_RUNTIME_TOKEN;
  if (!slug || !token) return null;
  const guest = env[`${prefix}GUEST_ID` as keyof typeof env] || env.AGENTAAB_GUEST_ID;
  const release = env[`${prefix}RELEASE` as keyof typeof env];
  // A conversation capability is always pinned to a Capability Release: an unpinned deployment would record whatever
  // happens to be published as the producer of a proposal.
  if (!release) return null;
  return {
    apiUrl: env.AGENTAAB_API_URL || "https://api.agentaab.com/api",
    businessSlug: slug,
    runtimeToken: token,
    ...(guest ? { guestId: guest } : {}),
    ...(release ? { release } : {}),
  };
}

export interface PublishedRuntime {
  endpoint: URL;
  /** Input property names the published capability advertises, when it publishes a schema. */
  inputProperties: ReadonlySet<string> | null;
  /** The release the runtime reports for this capability, when it reports one. */
  release: string | null;
  /** The input/output schema version the runtime reports, when it reports one. */
  schemaVersion: string | null;
}

/** Consumer-scoped #1470 context, accepted by the synchronous gateway for a matching binding. */
export interface ContextPacketV1 {
  schema_version: "agentaab.context-packet.v1";
  packet_id: string;
  binding_id: string;
  revision: { seq: number; revisionId: string };
  completeness: "complete" | "partial";
  omitted: readonly { category: string; count: number }[];
  items: readonly {
    id: string;
    kind: string;
    text?: string;
    anchor?: string;
    fields?: Readonly<Record<string, string | number | boolean | null>>;
  }[];
}

export interface CompletionOptions {
  onBehalfOf?: string;
  idempotencyKey?: string;
  toolBindings?: readonly ReturnType<typeof buildRunToolBinding>[];
  contextPackets?: readonly ContextPacketV1[];
  requireStructuredResult?: boolean;
}

export interface RuntimeResult {
  payload: Record<string, unknown>;
  /** Structured outputs, or the parsed JSON answer of a completion capability; null when unparseable. */
  output: unknown;
  model: string | null;
  traceId: string | null;
  release: string | null;
  schemaVersion: string | null;
}

export class AgentaabRuntimeClient {
  private readonly base: URL;
  private readonly root: URL;

  constructor(
    private readonly config: AgentaabConfig,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    this.base = new URL(config.apiUrl.replace(/\/$/, "") + "/");
    const local = this.base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(this.base.hostname);
    if ((this.base.protocol !== "https:" && !local) || this.base.username || this.base.password) {
      throw new AgentaabError("AGENTAAB_API_URL must be an HTTPS URL without credentials.", 503, "invalid_configuration");
    }
    if (!/^[a-z0-9][a-z0-9-]{0,100}$/.test(config.businessSlug)) {
      throw new AgentaabError("The agentaab business slug (AGENTAAB_*_BUSINESS_SLUG) is invalid.", 503, "invalid_configuration");
    }
    if (!/^(pk_app_|sk_app_|eu_rt_)[A-Za-z0-9_-]+$/.test(config.runtimeToken)) {
      throw new AgentaabError("AGENTAAB_RUNTIME_TOKEN must be an app-scoped pk_app_, sk_app_ or eu_rt_ token.", 503, "invalid_configuration");
    }
    if (config.runtimeToken.startsWith("pk_app_") && !/^anon:[A-Za-z0-9_-]{1,100}$/.test(config.guestId ?? "")) {
      throw new AgentaabError("AGENTAAB_GUEST_ID (anon:…) is required with a pk_app_ token.", 503, "guest_identity_required");
    }
    this.root = new URL(`app/${config.businessSlug}/`, this.base);
  }

  get businessSlug(): string {
    return this.config.businessSlug;
  }

  get pinnedRelease(): string | null {
    return this.config.release ?? null;
  }

  /** Reads the business's runtime-config and returns its completion endpoint, refusing anything but a completion capability. */
  async discover(capabilityName: string): Promise<PublishedRuntime> {
    const { payload: published } = await this.request<{
      type?: string;
      interaction_mode?: string;
      schema_version?: unknown;
      /** The active Capability Release. */
      capability_release?: { id?: unknown };
      parameters?: { input_schema?: { properties?: Record<string, unknown> } };
      runtime?: { completion_endpoint?: unknown; schema_version?: unknown };
    }>(new URL("runtime-config", this.root));
    if (published.type === "workflow" || published.interaction_mode === "chat") {
      throw new AgentaabError(`Publish ${capabilityName} as a completion Single Agent.`, 422, "completion_required");
    }
    if (typeof published.runtime?.completion_endpoint !== "string") {
      throw new AgentaabError("The agentaab business has no published completion endpoint.", 502, "runtime_contract_missing");
    }
    const props = published.parameters?.input_schema?.properties;
    return {
      endpoint: this.businessUrl(published.runtime.completion_endpoint),
      inputProperties: props && typeof props === "object" ? new Set(Object.keys(props)) : null,
      release: releaseText(published.capability_release?.id),
      schemaVersion: versionText(published.schema_version ?? published.runtime?.schema_version),
    };
  }

  /** One blocking completion. Single-shot: a timed-out invocation may still have run and been charged. */
  async complete(endpoint: URL, inputs: Record<string, unknown>, signal?: AbortSignal, options: CompletionOptions = {}): Promise<RuntimeResult> {
    for (const packet of options.contextPackets ?? []) {
      const binding = options.toolBindings?.find((entry) => entry.binding_id === packet.binding_id);
      if (!binding || binding.revision.seq !== packet.revision.seq || binding.revision.revisionId !== packet.revision.revisionId) {
        throw new AgentaabError("A context packet must share its tool binding's pinned revision.", 422, "context_revision_mismatch");
      }
    }
    const onBehalfOf = options.onBehalfOf ?? this.config.onBehalfOf;
    if (onBehalfOf && !this.config.runtimeToken.startsWith("sk_app_")) {
      throw new AgentaabError("Delegated identity requires an sk_app_ token.", 422, "invalid_configuration");
    }
    const { payload, headers } = await this.request<Record<string, unknown>>(this.businessUrl(endpoint.href), {
      inputs,
      response_mode: "blocking",
      ...(this.config.runtimeToken.startsWith("pk_app_") ? { user: this.config.guestId } : {}),
      ...(options.toolBindings ? { tool_bindings: options.toolBindings } : {}),
      ...(options.contextPackets ? { context_packets: options.contextPackets } : {}),
    }, signal, {
      ...(onBehalfOf ? { "X-Promptaas-On-Behalf-Of": onBehalfOf } : {}),
      ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
    });
    const metadata = (payload.metadata ?? {}) as { model?: unknown; schema_version?: unknown };
    return {
      payload,
      output: structuredOutput(payload, options.requireStructuredResult ?? this.config.requireStructuredResult),
      model: typeof metadata.model === "string" ? metadata.model : null,
      traceId: typeof payload.id === "string" ? payload.id : null,
      release: releaseText(headers.get(RELEASE_HEADER)),
      schemaVersion: versionText(metadata.schema_version),
    };
  }

  /** A runtime-config response must never point credentials outside this business. */
  private businessUrl(path: string): URL {
    const url = new URL(path, this.base);
    if (url.origin !== this.root.origin || !url.pathname.startsWith(this.root.pathname) || url.search || url.hash || url.username || url.password) {
      throw new AgentaabError("agentaab returned an endpoint outside this business.", 502, "unsafe_runtime_endpoint");
    }
    return url;
  }

  private async request<T>(url: URL, body?: unknown, signal?: AbortSignal, headers?: Record<string, string>): Promise<{ payload: T; headers: Headers }> {
    let response: Response;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      response = await this.fetchImpl(url, {
        method: body === undefined ? "GET" : "POST",
        // Workers reject `redirect: "error"` before sending anything, so redirects are refused below instead.
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          authorization: `Bearer ${this.config.runtimeToken}`,
          accept: "application/json",
          ...headers,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new AgentaabError("Could not reach agentaab. A timed-out request may still have run; check agentaab Operations before retrying.", 503, "runtime_unavailable");
    }
    // Never followed: the token must not reach another address.
    if (response.status >= 300 && response.status < 400) {
      throw new AgentaabError("agentaab answered with a redirect, which is not followed.", 502, "unexpected_redirect");
    }
    const payload = (await response.json().catch(() => null)) as (T & { code?: unknown }) | null;
    if (!response.ok) {
      const code = typeof payload?.code === "string" ? payload.code : "runtime_error";
      throw new AgentaabError(STATUS_MESSAGES[response.status] ?? `agentaab could not complete the request (${response.status}).`, response.status, code);
    }
    if (!payload || typeof payload !== "object") throw new AgentaabError("agentaab returned an invalid response.", 502, "invalid_runtime_response");
    return { payload, headers: response.headers };
  }
}

const releaseText = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

const versionText = (v: unknown): string | null => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

/** Structured outputs, or a JSON answer (optionally fenced) from a completion capability. */
export function structuredOutput(payload: Record<string, unknown>, required = false): unknown {
  const data = payload.data as Record<string, unknown> | undefined;
  const legacyResult = payload.result ?? data?.result;
  const result = Object.hasOwn(payload, "structured_result") ? payload.structured_result
    : data && Object.hasOwn(data, "structured_result") ? data.structured_result
    : isRecord(legacyResult) && Object.hasOwn(legacyResult, "state") ? legacyResult : undefined;
  if (required || (isRecord(result) && Object.hasOwn(result, "state"))) {
    if (!isRecord(result) || (result.state !== "validated" && result.state !== "no_op") || !isRecord(result.artifact)) {
      throw new AgentaabError("agentaab did not return a validated structured artifact.", 502, "report_contract_mismatch");
    }
    if (result.state === "no_op" && isRecord(result.artifact.patch)
      && Array.isArray(result.artifact.patch.operations) && result.artifact.patch.operations.length) {
      throw new AgentaabError("agentaab returned operations in a no-op result.", 502, "report_contract_mismatch");
    }
    return result.artifact;
  }
  const outputs = data?.outputs ?? payload.outputs;
  if (outputs && typeof outputs === "object" && !Array.isArray(outputs)) return outputs;
  const answer = payload.answer ?? data?.answer;
  if (typeof answer !== "string") return null;
  try {
    return JSON.parse(answer.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
