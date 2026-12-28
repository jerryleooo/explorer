import { agentaabEndUserId, GrantStore } from "../src/agentTools/grantStore";
import { LimitExceededError } from "../src/interchange/errors";
import { ImportRejectedError, UNMINTED_NAMESPACE, importArtifact, planInitialization, previewImport, rebindUnminted, type InitPlan } from "../src/interchange/importer";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { RESTORE_CONFIRMATION, restoreArchive } from "../src/interchange/archive/restore";
import { validateArchiveFiles } from "../src/interchange/archive/validate";
import { encodeZip, readZip } from "../src/interchange/archive/zip";
import { exportSnapshotText, parseSnapshotQuery } from "../src/interchange/export";
import { canonicalize, contentHashOf } from "../src/interchange/canonical";
import type { Diagnostic } from "../src/interchange/diagnostics";
import { readablePlanFor, readableProbeFor } from "../src/interchange/dsl/workspace";
import { compileEgdlForImport, DSL_API_LIMITS, locate, printEgdl, PrintError, validateEgdl, GRAMMAR_VERSION } from "../src/interchange/dsl";
import { API_LIMITS } from "../src/interchange/limits";
import { SUPPORTED_FEATURES, EGF_FORMAT, EGF_VERSION } from "../src/interchange/schema";
import { describeValidation, validateArtifact } from "../src/interchange/validate";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { ConversationError } from "../src/conversation/errors";
import { CaptureService } from "../src/capture/captureService";
import { CaptureError } from "../src/capture/errors";
import { CAPTURE_LIMITS } from "../src/capture/limits";
import { TurnService, type AiProducer } from "../src/conversation/turnService";
import type { AccessBindings, Identity } from "./auth/access";
import { ConflictError, NotFoundError, StorageIntegrityError, UnprocessableError, ValidationError } from "../src/domain/repository";
import { AgentaabAnswerer, type AiAnswerer } from "../src/conversation/aiAnswerer";
import { AgentaabPatchProducer } from "../src/conversation/aiPatcher";
import { AgentaabError, AgentaabGraphExtractor, agentaabConfigFrom } from "../src/import/agentaabExtractor";
import { configIsUsable, conversationConfigFrom } from "../src/import/agentaabRuntime";
import { exploreNextLayer } from "../src/import/exploreNext";
import type { GraphExtractor } from "../src/import/extraction";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { RetrievalError } from "../src/retrieval/errors";
import { GraphQueryService } from "../src/retrieval/service";
import type { QueryContext } from "../src/retrieval/types";
import { ProjectionService } from "../src/projection";
import { D1SqlDatabase } from "../src/storage/d1";
import { isSchemaMigrationError } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { accessSeam, type AccessContext } from "./access";
import type { VerifiedCaller } from "../src/agentTools/types";
import { ToolError } from "../src/agentTools/errors";
import { registerMcpRoute } from "./mcp";
import { registerCaptureMcpRoute } from "./captureMcp";
import { DISABLED_CAPTURE, registerCaptureApi, registerCaptureHumanRoutes, type CaptureApiOptions } from "./captureApi";
import { connectEnabled, registerCaptureConnectHumanRoutes, registerCaptureConnectRoutes } from "./captureConnect";
import { DISABLED_TOOLS, errorResponse, isToolRoute, registerToolRoutes, type ToolsOptions } from "./tools";
import {
  parseAcceptProposal,
  parseExpectedReviewSeq,
  parseAckCursor,
  parseDecideOperations,
  parseDiffFrom,
  parseDiffPart,
  parseDiffTo,
  parseAttachEvidence,
  parseEdgeRetype,
  parseEditOperation,
  parseExplore,
  parseFrontier,
  parseImport,
  parseConfirmations,
  parseMergeDecision,
  parseMergeInto,
  parseNewEdge,
  parseNewNode,
  parseLayoutBatch,
  parseNodeLayout,
  parseNodePatch,
  parseSourcePatch,
  parsePlacementQuery,
  parseProjectionQuery,
  parseNonNegativeInt,
  parsePatchProposal,
  parseRefresh,
  parseRetryTurn,
  parseSubmitTurn,
  parseTitle,
} from "./validation";

/** agentaab settings are not part of the generated Env: set with `wrangler secret put` or .dev.vars. */
export type Bindings = Env & AccessBindings & {
  AGENTAAB_API_URL?: string;
  AGENTAAB_BUSINESS_SLUG?: string;
  AGENTAAB_RUNTIME_TOKEN?: string;
  AGENTAAB_GUEST_ID?: string;
  /** #21: tool routes are off unless "1"/"true". */
  AGENT_API_ENABLED?: string;
  /** #42: the capture route class (`/capture-api/v1`) is off unless "1"/"true". */
  CAPTURE_API_ENABLED?: string;
  /** #110 slice C: persistent capture connections are off unless "1"/"true" (and need CAPTURE_API_ENABLED too). */
  CAPTURE_CONNECT_ENABLED?: string;
  /** Dev entry only (#95 §16.7), set by Vite in `serve` mode; never read by the deployed entry. */
  EXPLORER_DEV_DEVICE_TTL_S?: string;
  EXPLORER_DEV_CAPTURE_API?: string;
  /** #21: comma-separated `Origin` allowlist for `/mcp` (empty = no browser origin). */
  MCP_ALLOWED_ORIGINS?: string;
  /** Conversation capabilities (#9 §6): a business slug per capability; token, guest and URL default to the shared values. */
  AGENTAAB_PATCH_BUSINESS_SLUG?: string;
  AGENTAAB_PATCH_RUNTIME_TOKEN?: string;
  AGENTAAB_PATCH_GUEST_ID?: string;
  AGENTAAB_PATCH_RELEASE?: string;
  AGENTAAB_PATCH_TOOL_ORIGIN?: string;
  AGENTAAB_ANSWER_BUSINESS_SLUG?: string;
  AGENTAAB_ANSWER_RUNTIME_TOKEN?: string;
  AGENTAAB_ANSWER_GUEST_ID?: string;
  AGENTAAB_ANSWER_RELEASE?: string;
  AGENTAAB_ANSWER_STRUCTURED_RESULT?: string;
  AGENTAAB_EXTRACTION_STRUCTURED_RESULT?: string;
};
export type AppEnv = { Bindings: Bindings; Variables: { repo: SqlGraphRepository; identity: Identity; access: AccessContext; namespaces: SqlNamespaceStore; db: D1SqlDatabase; toolCaller: VerifiedCaller } };


/**
 * History that came from a restored archive is labelled (spec §6.6): revisions up to the archive's head were restored,
 * not independently verified here; later ones were made in this workspace. Native workspaces get no extra fields.
 */
async function restoredHistory(c: Context<AppEnv>): Promise<{ archiveDigest: string; restoredAt: string | null; archiveHeadSeq: number; notice: string } | null> {
  const row = await c.var.db.first<{ origin: string; restored_from: string | null }>(`SELECT origin, restored_from FROM workspaces WHERE workspace_id = ?`, [c.var.access.workspaceId]);
  if (row?.origin !== "restored" || !row.restored_from) return null;
  const from = JSON.parse(row.restored_from) as { contentDigest: string; restoredAt?: string; archiveHead: { seq: number } };
  return {
    archiveDigest: from.contentDigest,
    restoredAt: from.restoredAt ?? null,
    archiveHeadSeq: from.archiveHead.seq,
    notice: `History restored from archive ${from.contentDigest}${from.restoredAt ? ` on ${from.restoredAt.slice(0, 10)}` : ""}; not independently verified`,
  };
}

/** Reads a body with a hard byte cap, aborting as soon as it is exceeded (never buffers an oversized upload). */
async function readCapped(request: Request, max: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new LimitExceededError("documentBytes", max);
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new LimitExceededError("documentBytes", max);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function describeArchive(result: Awaited<ReturnType<typeof validateArchiveFiles>>) {
  return {
    valid: result.valid,
    kind: "archive-manifest",
    level: result.level,
    deferred: result.deferred,
    formatVersion: result.manifest?.formatVersion ?? null,
    namespace: result.manifest?.namespace ?? null,
    head: result.manifest?.head ?? null,
    features: result.manifest?.features ?? [],
    manifestDigest: result.manifest?.manifestDigest ?? null,
    counts: result.counts,
    diagnostics: result.diagnostics,
    ...(result.truncated ? { truncated: true, total: result.total } : {}),
  };
}

/** The whole API. The caller supplies how identity is established, so the deployed entry cannot be built without it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the auth middleware brings its own narrow env type
export function createApp(authenticate: MiddlewareHandler<any>, options: { ai?: AiProducer; answerer?: AiAnswerer; demo?: boolean; tools?: ToolsOptions; capture?: CaptureApiOptions } = {}) {
const tools = options.tools ?? DISABLED_TOOLS;
const captureApi = options.capture ?? DISABLED_CAPTURE;
const root = new Hono<AppEnv>();
const app = root.basePath("/api");

// Identity first: an unauthenticated request never reaches the database. Tool routes (#21 §3.2) have their own caller
// class (Jerry's user assertion, or in the isolated test environment one service token) and always also need a grant.
app.use(async (c, next) => {
  if (!isToolRoute(c.req.path)) return authenticate(c, next);
  if (!tools.runtime(c.env).enabled) return errorResponse(c, new ToolError("AGENT_API_DISABLED", "Tool routes are switched off."));
  const caller = await tools.resolveCaller(c);
  if (caller instanceof Response) return caller;
  c.set("toolCaller", caller);
  await next();
});

// The only place Workers/D1 bindings meet the domain: everything below talks to GraphRepository.
app.use(async (c, next) => {
  // Workspace and actor come from the access seam (#8 §13.3), never from the request body or query.
  const access = await accessSeam.resolve(c.req.raw, c.env);
  c.set("access", access);
  const db = new D1SqlDatabase(c.env.DB);
  c.set("db", db);
  c.set("repo", new SqlGraphRepository(db, { workspaceId: access.workspaceId }));
  c.set("namespaces", new SqlNamespaceStore(db, access.workspaceId));
  await next();
});

const onError = (err: Error, c: Context<AppEnv>) => {
  if (err instanceof ToolError) return errorResponse(c, err);
  if (err instanceof ImportRejectedError) return c.json({ error: err.message, code: err.diagnostics.find((d) => d.severity === "error")?.code ?? "SCHEMA_INVALID", errors: err.diagnostics.slice(0, API_LIMITS.diagnostics) }, err.status);
  if (err instanceof LimitExceededError) return c.json({ error: err.message, code: err.code, limit: err.limit, max: err.max }, 413);
  if (err instanceof RetrievalError) return c.json({ error: err.code, code: err.code, ...err.details }, err.status as 400);
  if (err instanceof ConversationError) return c.json({ error: err.message, code: err.code, ...(err.details ?? {}) }, err.status);
  if (err instanceof CaptureError) return c.json({ error: err.message, code: err.code, retryable: err.retryable, ...(err.details ? { details: err.details } : {}) }, err.status);
  if (err instanceof ValidationError) return c.json({ error: err.message }, 400);
  if (err instanceof UnprocessableError) return c.json({ error: err.message, code: err.code, ...(err.details ?? {}) }, 422);
  if (err instanceof ConflictError) return c.json({ error: err.message, code: err.code, ...(err.details ?? {}) }, 409);
  if (err instanceof StorageIntegrityError) {
    console.error(err.message, JSON.stringify(err.details ?? {}));
    return c.json({ error: err.message, code: err.code }, 500);
  }
  if (err instanceof AgentaabError) return c.json({ error: err.message, code: err.code }, err.status >= 500 ? 502 : 422);
  if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
  if (isSchemaMigrationError(err)) {
    console.error(err);
    const detail = err instanceof Error ? err.message : "missing table or column";
    return c.json(
      {
        error: `Database schema is out of date (${detail}). Run \`pnpm db:migrate:local\` (or \`pnpm db:migrate:remote\` for production).`,
        code: "SCHEMA_OUT_OF_DATE",
      },
      500,
    );
  }
  console.error(err);
  return c.json({ error: err instanceof Error ? err.message : "internal error" }, 500);
};
app.onError(onError);
root.onError(onError);

function parseDiffProjection(c: { req: { query: (name: string) => string | undefined } }) {
  const split = (raw: string | undefined) => raw?.split(",").map((part) => part.trim()).filter(Boolean);
  const limitRaw = c.req.query("limit");
  return {
    domain: c.req.query("domain"),
    kinds: split(c.req.query("kinds")),
    entityTypes: split(c.req.query("entityTypes")),
    limit: limitRaw === undefined ? undefined : parseNonNegativeInt(limitRaw, "limit"),
    cursor: c.req.query("cursor"),
  };
}

/** AI runs through the agentaab capability; without it, the no-AI structural importer is used. */
async function extractionConfig(c: Context<AppEnv>) {
  const config = agentaabConfigFrom(c.env);
  if (!config) return null;
  return {
    ...config,
    requireStructuredResult: c.env.AGENTAAB_EXTRACTION_STRUCTURED_RESULT === "1",
    ...(config.runtimeToken.startsWith("sk_app_") ? { onBehalfOf: await agentaabEndUserId(c.var.access.actor) } : {}),
  };
}

async function extractorFor(c: Context<AppEnv>, requested: "ai" | "structural" | undefined): Promise<GraphExtractor> {
  const agentaab = await extractionConfig(c);
  if (requested === "structural" || !agentaab) {
    if (requested === "ai") throw new ValidationError("AI extraction is not configured (set AGENTAAB_BUSINESS_SLUG and AGENTAAB_RUNTIME_TOKEN)");
    return new HeuristicExtractor();
  }
  return new AgentaabGraphExtractor(agentaab);
}

// `demo` is true only for the sample-workspace entry (worker/demo.ts, `pnpm demo`); the deployed entry never sets it (#29 §3.3).
app.get("/capabilities", (c) => {
  const aiPatch = aiProducerFor(c) !== undefined;
  const aiAnswer = options.answerer !== undefined || configIsUsable(conversationConfigFrom(c.env, "answer"));
  return c.json({ aiExtraction: agentaabConfigFrom(c.env) !== null, aiPatch, aiAnswer, aiConversation: aiPatch, demo: options.demo === true, captureApi: captureApi.enabled(c.env), ...(connectEnabled(c.env, captureApi) ? { captureConnect: true } : {}), workspaceId: c.var.access.workspaceId });
});

app.get("/interchange/capabilities", (c) =>
  c.json({
    formats: [{ format: EGF_FORMAT, versions: [EGF_VERSION], kinds: ["snapshot", "patch", "archive-manifest"], features: [...SUPPORTED_FEATURES] }],
    // Archives: export, full validation (structure, history replay, proposals, summaries) and restore into an empty workspace.
    // Reviewed import (Snapshot and Patch) creates a draft proposal for review; Archive-head and legacy v1 import are not available yet.
    archive: { encodings: ["zip"], export: true, validation: "full", restore: true, restoreConfirmation: RESTORE_CONFIRMATION },
    import: { kinds: ["snapshot", "patch"], options: { layout: ["keep", "ignore"], rebaseToCurrentHead: true }, explicitBase: true },
    legacy: [{ version: 1 }],
    // Optional text encoding of Snapshot and Patch (#17): the JSON stays canonical; `text/x-egdl` bodies lower to it.
    dsl: { name: "egdl", grammarVersions: [GRAMMAR_VERSION], contentType: "text/x-egdl", fileExtension: ".egdl", profiles: ["full", "readable"], export: { encoding: "egdl" }, limits: DSL_API_LIMITS },
    limits: API_LIMITS,
  }),
);

app.get("/interchange/snapshot", async (c) => {
  const params = parseSnapshotQuery(
    (name) => c.req.query(name),
    (name) => c.req.queries(name) ?? [],
  );
  if (c.req.query("readonly") === "1") params.readOnly = true;
  const encoding = c.req.query("encoding") ?? "json";
  if (encoding !== "json" && encoding !== "egdl") throw new ValidationError("encoding must be json or egdl");
  const profile = c.req.query("profile") ?? "full";
  if (profile !== "full" && profile !== "readable") throw new ValidationError("profile must be full or readable");
  if (profile === "readable" && encoding !== "egdl") throw new ValidationError("profile=readable needs encoding=egdl");
  const { snapshot, text: jsonText } = await exportSnapshotText({ repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS }, params);
  if (encoding === "egdl") {
    let text: string;
    try {
      text = printEgdl(snapshot as unknown as Record<string, unknown>, { profile, limits: DSL_API_LIMITS });
    } catch (error) {
      // the text form would exceed the EGDL document limit: JSON is the only lossless form of this graph
      if (error instanceof PrintError) return c.json({ error: error.message, code: error.code }, 413);
      throw error;
    }
    c.header("Content-Type", "text/x-egdl; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="explorer-snapshot-r${snapshot.revision.seq}.egdl"`);
    return c.body(text);
  }
  const text = jsonText;
  c.header("Content-Type", "application/json; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="explorer-snapshot-r${snapshot.revision.seq}.egf.json"`);
  return c.body(text);
});

app.get("/interchange/archive", async (c) => {
  // A deliberate-intent guard (spec §5.3), not authentication: the file holds the full text of every source.
  if (c.req.query("acknowledgeSensitive") !== "1") {
    throw new ValidationError("an archive contains the full text of every source, all drafts and review history; pass acknowledgeSensitive=1 to confirm you want it");
  }
  const deterministic = c.req.query("deterministic");
  if (deterministic !== undefined && deterministic !== "0" && deterministic !== "1") throw new ValidationError("deterministic must be 0 or 1");
  const featuresParam = c.req.query("features");
  const features = featuresParam === undefined ? undefined : featuresParam.split(",").filter(Boolean);
  const { files, manifest } = await exportArchiveFiles(
    { db: c.var.db, workspaceId: c.var.access.workspaceId, repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS },
    { deterministic: deterministic === "1", ...(features ? { features } : {}) },
  );
  const zip = encodeZip(files, API_LIMITS);
  c.header("Content-Type", "application/zip");
  c.header("Content-Disposition", `attachment; filename="explorer-archive-r${manifest.head.seq}.egf.zip"`);
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  return c.body(zip as unknown as ArrayBuffer);
});

const ZIP_TYPES = new Set(["application/zip", "application/x-zip-compressed", "application/octet-stream"]);
const EGDL_TYPE = "text/x-egdl";

/** An EGDL request body as text (UTF-8, bounded). The text is only an encoding: it is lowered to EGF before anything else sees it. */
async function readEgdlText(c: Context<AppEnv>): Promise<string> {
  const bytes = await readCapped(c.req.raw, DSL_API_LIMITS.documentBytes);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ImportRejectedError([{ code: "INVALID_UTF8", severity: "error", path: "", message: "the document is not valid UTF-8" }]);
  }
}

const pureLimit = (diagnostics: Diagnostic[]) => {
  const errors = diagnostics.filter((d) => d.severity === "error");
  return errors.length > 0 && errors.every((d) => d.code === "DSL_LIMIT" || d.code === "LIMIT_EXCEEDED");
};

type EgdlPreviewBody = Record<string, unknown> & { previewDigest?: string };

/**
 * The one preview pipeline of an EGDL body (#17 §5.5), shared by `/validate?preview=1` and the digest check of `/imports`:
 * parse → lower (a readable graph: compileReadable) → #16 compile → the #6 pending preview of the would-be proposal. Writes nothing.
 */
async function egdlPreview(c: Context<AppEnv>, text: string, options: { layout?: "keep" | "ignore"; rebase: boolean }): Promise<{ body: EgdlPreviewBody; limit: boolean }> {
  const deps = { db: c.var.db, workspaceId: c.var.access.workspaceId, repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS };
  const validated = await validateEgdl(text, { limits: API_LIMITS, readable: () => readableProbeFor(deps, { rebaseToCurrentHead: options.rebase }) });
  if (!validated.valid || !validated.lowered) {
    const body = describeValidation(validated, API_LIMITS);
    return { body: { ...body, status: "invalid", ops: [], ...(validated.unedited === undefined ? {} : { unedited: validated.unedited }) }, limit: pureLimit(validated.diagnostics) };
  }
  // The placeholder namespace of a text exported before the workspace had one means "this workspace": once a namespace exists
  // (another export minted it since), the preview binds it exactly as Create review will, so the two agree.
  let lowered = validated.lowered as Record<string, unknown>;
  if (lowered.namespace === UNMINTED_NAMESPACE) {
    const minted = await c.var.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [c.var.access.workspaceId]);
    if (minted) lowered = await rebindUnminted(lowered, minted.namespace);
  }
  const previewed = await previewImport(deps, {
    explainRemovedReferences: true,
    detail: true,
    sourceText: text,
    body: new TextEncoder().encode(canonicalize(lowered)),
    layout: options.layout,
    rebaseToCurrentHead: options.rebase,
  });
  const { detail, ...rest } = previewed;
  const located = validated.sourceMap ? locate(previewed.diagnostics, validated.sourceMap) : previewed.diagnostics;
  const ops = (detail?.ops ?? []).map((o) => ({ ...o, diagnostics: validated.sourceMap ? locate(o.diagnostics, validated.sourceMap) : o.diagnostics }));
  const body: EgdlPreviewBody = {
    ...rest,
    lossReport: [...validated.lossReport, ...previewed.lossReport],
    status: detail?.status ?? (previewed.valid ? "valid" : "invalid"),
    ...(validated.unedited === undefined ? {} : { unedited: validated.unedited }),
    diagnostics: [...validated.diagnostics.filter((d) => d.severity !== "error"), ...located],
    ops,
    ...(detail ? { diff: detail.diff, head: detail.head, compiledAgainst: { ...detail.compiledAgainst, ...(validated.compiledAgainst ? { how: validated.compiledAgainst.how } : {}) }, artifactDigest: detail.artifactDigest, ...(detail.candidateDigest ? { candidateDigest: detail.candidateDigest, previewDigest: detail.previewDigest } : {}) } : {}),
  };
  return { body, limit: pureLimit(located) };
}

/** Dry run: validates a JSON artifact or a `.egf.zip` archive and writes nothing (spec §7.5). */
app.post("/interchange/validate", async (c) => {
  const contentType = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (contentType === EGDL_TYPE) {
    const text = await readEgdlText(c);
    if (c.req.query("preview") === "1") {
      const layout = c.req.query("layout");
      if (layout !== undefined && layout !== "keep" && layout !== "ignore") throw new ValidationError("layout must be keep or ignore");
      const previewed = await egdlPreview(c, text, { layout: layout as "keep" | "ignore" | undefined, rebase: c.req.query("rebaseToCurrentHead") === "1" });
      return c.json(previewed.body, previewed.limit ? 413 : 200);
    }
    const importDeps = { db: c.var.db, workspaceId: c.var.access.workspaceId, repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS };
    const validated = await validateEgdl(text, { limits: API_LIMITS, readable: () => readableProbeFor(importDeps, { rebaseToCurrentHead: c.req.query("rebaseToCurrentHead") === "1" }) });
    const body = describeValidation(validated, API_LIMITS);
    return c.json({ ...body, ...(validated.unedited === undefined ? {} : { unedited: validated.unedited }) }, pureLimit(validated.diagnostics) ? 413 : 200);
  }
  if (c.req.query("preview") === "1") {
    // `?preview=1`: also compile what a reviewed import would propose (counts only), still writing nothing.
    const layout = c.req.query("layout");
    if (layout !== undefined && layout !== "keep" && layout !== "ignore") throw new ValidationError("layout must be keep or ignore");
    const deps = { db: c.var.db, workspaceId: c.var.access.workspaceId, repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS };
    const options = { layout: layout as "keep" | "ignore" | undefined, rebaseToCurrentHead: c.req.query("rebaseToCurrentHead") === "1" };
    if (ZIP_TYPES.has(contentType)) {
      const read = readZip(await readCapped(c.req.raw, API_LIMITS.archiveCompressedBytes), API_LIMITS);
      if (!read.files) return c.json({ valid: false, kind: null, formatVersion: null, counts: {}, diagnostics: read.diagnostics, lossReport: [] }, read.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 200);
      const previewed = await previewImport(deps, { archive: read.files, ...options });
      return c.json(previewed, previewed.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 200);
    }
    const previewed = await previewImport(deps, { body: await readCapped(c.req.raw, API_LIMITS.documentBytes), ...options });
    return c.json(previewed, previewed.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 200);
  }
  if (ZIP_TYPES.has(contentType)) {
    const bytes = await readCapped(c.req.raw, API_LIMITS.archiveCompressedBytes);
    const read = readZip(bytes, API_LIMITS);
    if (!read.files) return c.json(describeArchive({ valid: false, level: "structural", deferred: [], counts: {}, diagnostics: read.diagnostics }), read.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 200);
    const result = await validateArchiveFiles(read.files, { limits: API_LIMITS });
    return c.json(describeArchive(result), result.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 200);
  }
  const bytes = await readCapped(c.req.raw, API_LIMITS.documentBytes);
  const result = await validateArtifact(bytes, { limits: API_LIMITS });
  const body = describeValidation(result, API_LIMITS);
  return c.json(body, result.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 200);
});

/**
 * Restore (spec §6): the `.egf.zip` is the request body; the confirmation and the idempotency key travel beside it
 * (`?confirm=restore-into-empty-workspace`, `Idempotency-Key` header) because a binary body cannot carry JSON fields.
 * Access (the shared `/api/*` middleware above) is the only authorization; restore adds no machine access.
 */
app.post("/interchange/restores", async (c) => {
  const contentType = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!ZIP_TYPES.has(contentType)) throw new ValidationError("send the .egf.zip archive as the request body (Content-Type: application/zip)");
  const bytes = await readCapped(c.req.raw, API_LIMITS.archiveCompressedBytes);
  const read = readZip(bytes, API_LIMITS);
  if (!read.files) {
    const limit = read.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED");
    return c.json({ error: "the archive could not be read; nothing was written", code: read.diagnostics[0]?.code ?? "SCHEMA_INVALID", errors: read.diagnostics }, limit ? 413 : 422);
  }
  const result = await restoreArchive(
    { db: c.var.db, workspaceId: c.var.access.workspaceId, limits: API_LIMITS },
    { files: read.files, confirm: c.req.query("confirm"), idempotencyKey: c.req.header("idempotency-key") ?? c.req.query("idempotencyKey") },
  );
  return c.json(result, result.replayed ? 200 : 201);
});

/**
 * Reviewed import (spec §7.1): the artifact (a Snapshot or Patch) is the request body, or `{ artifact, idempotencyKey, options }`.
 * It creates ONE draft proposal through #6 and writes no accepted row, revision or cursor; the review is a separate step.
 * `?layout=keep|ignore`, `?rebaseToCurrentHead=1` and `Idempotency-Key` travel beside a bare artifact.
 */
app.post("/interchange/imports", async (c) => {
  const contentType = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (ZIP_TYPES.has(contentType)) {
    // An archive: only its accepted head is compiled (§7.4); history, drafts and the review log are never merged.
    const layout = c.req.query("layout");
    if (layout !== undefined && layout !== "keep" && layout !== "ignore") throw new ValidationError("layout must be keep or ignore");
    const zip = await readCapped(c.req.raw, API_LIMITS.archiveCompressedBytes);
    const read = readZip(zip, API_LIMITS);
    if (!read.files) throw new ImportRejectedError(read.diagnostics, read.diagnostics.some((d) => d.code === "LIMIT_EXCEEDED") ? 413 : 422);
    const rebaseParam = c.req.query("rebaseToCurrentHead");
    if (rebaseParam !== undefined && rebaseParam !== "0" && rebaseParam !== "1") throw new ValidationError("rebaseToCurrentHead must be 0 or 1");
    const archived = await importArtifact(
      { db: c.var.db, workspaceId: c.var.access.workspaceId, repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS },
      { archive: read.files, idempotencyKey: c.req.header("idempotency-key") ?? c.req.query("idempotencyKey") ?? undefined, layout: layout as "keep" | "ignore" | undefined, rebaseToCurrentHead: rebaseParam === "1" },
    );
    return creationResponse(c, archived);
  }
  if (contentType === EGDL_TYPE) {
    const text = await readEgdlText(c);
    const layout = c.req.query("layout");
    if (layout !== undefined && layout !== "keep" && layout !== "ignore") throw new ValidationError("layout must be keep or ignore");
    const rebase = c.req.query("rebaseToCurrentHead");
    if (rebase !== undefined && rebase !== "0" && rebase !== "1") throw new ValidationError("rebaseToCurrentHead must be 0 or 1");
    const importDeps = { db: c.var.db, workspaceId: c.var.access.workspaceId, repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS };
    const options = { layout: layout as "keep" | "ignore" | undefined, rebase: rebase === "1" };
    // The digest comparison runs first (§5.5): what the user confirmed must be what would be created, or nothing is written.
    const expected = c.req.query("expectedPreviewDigest");
    // A submission that already succeeded under this key is recovered BEFORE anything is recompiled: the first attempt was validated
    // against its digest, and a retry (a lost response, a closed and reopened panel) must get the same receipt, not a stale-preview
    // refusal that invites a second review. The identity is the exact text and the normalized options, stored with the job; the
    // same key for a different submission is refused.
    const textIdentity = { textHash: await contentHashOf(text), options: { layout: (options.layout ?? "keep") as "keep" | "ignore", rebaseToCurrentHead: options.rebase } };
    const key = c.req.header("idempotency-key") ?? c.req.query("idempotencyKey");
    const recover = async (): Promise<Response | null> => {
      if (!key) return null;
      const hit = await c.var.db.first<{ response_body: string; report: string }>(
        `SELECT r.response_body AS response_body, j.report AS report FROM interchange_jobs j
           JOIN proposal_creation_requests r ON r.workspace_id = j.workspace_id AND r.idempotency_key = j.idempotency_key
          WHERE j.workspace_id = ? AND j.idempotency_key = ? AND j.kind = 'import'`,
        [c.var.access.workspaceId, key],
      );
      const stored = hit ? (JSON.parse(hit.report) as { egdl?: typeof textIdentity }).egdl : undefined;
      if (!hit || !stored) return null;
      if (stored.textHash === textIdentity.textHash && stored.options.layout === textIdentity.options.layout && stored.options.rebaseToCurrentHead === textIdentity.options.rebaseToCurrentHead) {
        c.header("Idempotency-Replayed", "true");
        return c.json(JSON.parse(hit.response_body), 201);
      }
      return c.json({ error: "this Idempotency-Key was already used for a different submission", code: "IDEMPOTENCY_KEY_REUSED" }, 422);
    };
    const recovered = await recover();
    if (recovered) return recovered;
    if (expected !== undefined) {
      const current = await egdlPreview(c, text, options);
      if (current.body.previewDigest !== expected) {
        // an identical request may have completed while this one was being checked: it gets that receipt, not a stale refusal
        const finished = await recover();
        if (finished) return finished;
        return c.json({ error: "the preview is out of date; review the new preview and confirm again", code: "PREVIEW_STALE", preview: current.body }, 409);
      }
    }
    const compiled = await compileEgdlForImport(text, { limits: API_LIMITS, readable: (phase) => (phase === "commit" ? readablePlanFor(importDeps, { rebaseToCurrentHead: rebase === "1" }) : readableProbeFor(importDeps, { rebaseToCurrentHead: rebase === "1" })) });
    if (!compiled.artifact || compiled.diagnostics.some((d) => d.severity === "error")) {
      throw new ImportRejectedError(compiled.sourceMap ? locate(compiled.diagnostics, compiled.sourceMap) : compiled.diagnostics, pureLimit(compiled.diagnostics) ? 413 : 422, "the document was rejected; nothing was written");
    }
    // A text exported before the workspace had a namespace carries the placeholder: it means "this workspace", so it is bound to the
    // namespace this import will create (the same one the preview resolved it to) before #16 sees it.
    let artifact = compiled.artifact;
    let initialization = compiled.initialization as InitPlan | undefined;
    if (artifact.namespace === UNMINTED_NAMESPACE) {
      const minted = await c.var.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [c.var.access.workspaceId]);
      if (minted) artifact = await rebindUnminted(artifact, minted.namespace);
      else {
        initialization = initialization ?? (await planInitialization(importDeps));
        artifact = await rebindUnminted(artifact, initialization.namespace);
      }
    }
    const request = { explainRemovedReferences: true, sourceText: text, body: new TextEncoder().encode(canonicalize(artifact)), ...(compiled.reviewedArtifact ? { reviewedBody: new TextEncoder().encode(canonicalize(compiled.reviewedArtifact)) } : {}), ...(initialization ? { initialization } : {}), textIdentity, idempotencyKey: c.req.header("idempotency-key") ?? c.req.query("idempotencyKey") ?? undefined, layout: layout as "keep" | "ignore" | undefined, rebaseToCurrentHead: rebase === "1" };
    const deps = { db: c.var.db, workspaceId: c.var.access.workspaceId, repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS };
    try {
      const created = await importArtifact(deps, request);
      // what the readable compiler decided on the author's behalf (baseline, submitter, written-ID mapping) stays on the review surface
      return creationResponse(c, { ...created, lossReport: [...compiled.lossReport, ...created.lossReport] });
    } catch (error) {
      // the same request completed concurrently (its creation batch won): this one is its replay
      const finished = await recover();
      if (finished) return finished;
      if (error instanceof ImportRejectedError) {
        const diagnostics = compiled.sourceMap ? locate(error.diagnostics, compiled.sourceMap) : error.diagnostics;
        // A creating op whose reference was removed since the base: nothing was written; show what is previewed now (§5.3, §5.5).
        if (diagnostics.some((d) => d.severity === "error" && d.code === "REFERENCE_REMOVED_SINCE_BASE")) {
          const current = await egdlPreview(c, text, options);
          return c.json({ error: "a node this document points at was removed since its base; nothing was written", code: "REFERENCE_REMOVED_SINCE_BASE", diagnostics, preview: current.body }, 409);
        }
        throw new ImportRejectedError(diagnostics, error.status, error.message);
      }
      if (error instanceof ConflictError && (error.code === "REFERENCE_REMOVED_SINCE_BASE" || error.code === "PREVIEW_STALE")) {
        // lost the race against the creation batch: nothing was written; the new preview shows what the head is now
        const current = await egdlPreview(c, text, options);
        return c.json({ error: error.message, code: error.code, ...(error.code === "REFERENCE_REMOVED_SINCE_BASE" ? { diagnostics: current.body.diagnostics } : {}), preview: current.body }, 409);
      }
      throw error;
    }
  }
  const bytes = await readCapped(c.req.raw, API_LIMITS.documentBytes);
  let body: string | Uint8Array = bytes;
  let key = c.req.header("idempotency-key") ?? c.req.query("idempotencyKey") ?? undefined;
  let layout = c.req.query("layout");
  let rebase = c.req.query("rebaseToCurrentHead");
  const head = new TextDecoder().decode(bytes.subarray(0, 4096));
  if (/^\s*\{/.test(head) && !/"format"\s*:/.test(head) && /"artifact"\s*:/.test(head)) {
    let wrapper: unknown;
    try {
      wrapper = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new ValidationError("the request is not valid JSON");
    }
    const w = wrapper as { artifact?: unknown; idempotencyKey?: unknown; options?: { layout?: unknown; rebaseToCurrentHead?: unknown } };
    if (typeof w !== "object" || w === null || w.artifact === undefined) throw new ValidationError("artifact is required");
    body = JSON.stringify(w.artifact);
    if (typeof w.idempotencyKey === "string") key = w.idempotencyKey;
    if (w.options?.layout !== undefined) layout = String(w.options.layout);
    if (w.options?.rebaseToCurrentHead !== undefined) rebase = w.options.rebaseToCurrentHead === true ? "1" : "0";
  }
  if (layout !== undefined && layout !== "keep" && layout !== "ignore") throw new ValidationError("layout must be keep or ignore");
  if (rebase !== undefined && rebase !== "0" && rebase !== "1") throw new ValidationError("rebaseToCurrentHead must be 0 or 1");
  const result = await importArtifact(
    { db: c.var.db, workspaceId: c.var.access.workspaceId, repo: c.var.repo, namespaces: c.var.namespaces, limits: API_LIMITS },
    { body, idempotencyKey: key, layout: layout as "keep" | "ignore" | undefined, rebaseToCurrentHead: rebase === "1" },
  );
  return creationResponse(c, result);
});

app.get("/interchange/imports/:id", async (c) => {
  const job = await c.var.db.first<{ id: string; status: string; proposal_id: string | null; artifact_kind: string; artifact_digest: string; created_at: string; report: string }>(
    `SELECT id, status, proposal_id, artifact_kind, artifact_digest, created_at, report FROM interchange_jobs WHERE id = ? AND workspace_id = ? AND kind = 'import'`,
    [c.req.param("id"), c.var.access.workspaceId],
  );
  if (!job) throw new NotFoundError("no such import");
  return c.json({ jobId: job.id, status: job.status, proposalId: job.proposal_id, artifactKind: job.artifact_kind, artifactDigest: job.artifact_digest, createdAt: job.created_at, report: JSON.parse(job.report) });
});

/** The lineage of this workspace: where it came from when a restore wrote it (nothing is minted by reading). */
app.get("/interchange/workspace", async (c) => {
  const row = await c.var.db.first<{ namespace: string; origin: string; restored_from: string | null }>(
    `SELECT namespace, origin, restored_from FROM workspaces WHERE workspace_id = ?`,
    [c.var.access.workspaceId],
  );
  return c.json({
    workspaceId: c.var.access.workspaceId,
    namespace: row?.namespace ?? null,
    origin: row?.origin ?? "native",
    restoredFrom: row?.restored_from ? JSON.parse(row.restored_from) : null,
  });
});

app.get("/interchange/restores/:id", async (c) => {
  const job = await c.var.db.first<{ id: string; status: string; created_at: string; finished_at: string | null; report: string; verified_digest: string | null }>(
    `SELECT id, status, created_at, finished_at, report, verified_digest FROM interchange_jobs WHERE id = ? AND workspace_id = ? AND kind = 'restore'`,
    [c.req.param("id"), c.var.access.workspaceId],
  );
  if (!job) throw new NotFoundError("no such restore");
  return c.json({ jobId: job.id, status: job.status, createdAt: job.created_at, finishedAt: job.finished_at, verifiedDigest: job.verified_digest, report: JSON.parse(job.report) });
});

app.get("/graph", async (c) => {
  const revParam = c.req.query("revision");
  if (revParam !== undefined) {
    const seq = parseNonNegativeInt(revParam, "revision");
    return c.json(await c.var.repo.getGraphAt(seq));
  }
  return c.json(await c.var.repo.getGraph());
});

app.get("/revisions/head", async (c) => c.json(await c.var.repo.getHead()));
app.get("/revisions", async (c) => {
  const beforeSeqRaw = c.req.query("beforeSeq");
  const limitRaw = c.req.query("limit");
  const beforeSeq = beforeSeqRaw !== undefined ? parseNonNegativeInt(beforeSeqRaw, "beforeSeq") : undefined;
  const limit = limitRaw !== undefined ? parseNonNegativeInt(limitRaw, "limit") : undefined;
  const revisions = await c.var.repo.listGraphRevisions({ beforeSeq, limit });
  const restored = await restoredHistory(c);
  return c.json(restored ? revisions.map((r) => ({ ...r, restored: r.seq <= restored.archiveHeadSeq })) : revisions);
});
app.get("/revisions/at", async (c) => {
  const time = c.req.query("time");
  if (!time) throw new ValidationError("time is required");
  return c.json(await c.var.repo.resolveRevisionAt(time));
});
app.get("/revisions/:seq", async (c) => {
  const seq = parseNonNegativeInt(c.req.param("seq"), "seq");
  const detail = await c.var.repo.getGraphRevision(seq);
  const restored = await restoredHistory(c);
  if (!restored) return c.json(detail);
  // The notice belongs to restored revisions only; a revision made here afterwards carries no restore label at all.
  return c.json(seq <= restored.archiveHeadSeq ? { ...detail, restored: true, restoredFrom: restored } : { ...detail, restored: false });
});

app.get("/diff", async (c) => {
  const fromTime = c.req.query("fromTime");
  const toTime = c.req.query("toTime");
  if (fromTime || toTime) {
    if (!fromTime || !toTime) throw new ValidationError("fromTime and toTime are both required");
    const bounds = await c.var.repo.resolveTimeRange(fromTime, toTime);
    if (!bounds.available) return c.json(bounds);
    const diff = await c.var.repo.diffRevisions(bounds.fromSeq ?? bounds.seq, bounds.toSeq ?? bounds.seq, parseDiffProjection(c));
    // A later page is pinned to the first page's revisions by its cursor.
    const pinned = { fromSeq: diff.from.seq, toSeq: diff.to.kind === "revision" ? diff.to.seq : diff.from.seq };
    return c.json({ ...diff, ...bounds, ...pinned, empty: pinned.fromSeq === pinned.toSeq });
  }
  const from = parseDiffFrom(c.req.query("from"));
  const to = parseDiffTo(c.req.query("to"));
  return c.json(await c.var.repo.diffRevisions(from, to, parseDiffProjection(c)));
});

app.get("/comparisons/view", async (c) => {
  const compare = c.req.query("compare");
  if (!compare) throw new ValidationError("compare is required");
  const layer = c.req.query("layer");
  const part = c.req.query("part");
  const segmentRaw = c.req.query("segment");
  const fromRaw = c.req.query("from");
  const toRaw = c.req.query("to");
  return c.json(await c.var.repo.getComparisonView({
    from: fromRaw === undefined ? undefined : parseNonNegativeInt(fromRaw, "from"),
    to: toRaw === undefined ? undefined : parseNonNegativeInt(toRaw, "to"),
    compare,
    layer: layer === "accepted" || layer === "pending" || layer === "all" ? layer : undefined,
    part: part === "original" ? "original" : undefined,
    segment: segmentRaw === undefined ? undefined : parseNonNegativeInt(segmentRaw, "segment"),
  }));
});
/** The renderer-neutral read model both the map and the Compact List use (#8 §8.4). A foreign workspace is simply not found. */
app.get("/workspaces/:workspaceId/projection", async (c) => {
  const { workspaceId } = c.var.access;
  if (c.req.param("workspaceId") !== workspaceId) throw new NotFoundError("workspace not found");
  const query = parseProjectionQuery(workspaceId, c.req.query());
  return c.json(await new ProjectionService(c.var.repo, workspaceId).read(query));
});
app.get("/cursors/last_seen", async (c) => c.json(await c.var.repo.getCursor("last_seen")));
app.post("/cursors/last_seen/ack", async (c) => {
  const { revisionSeq } = parseAckCursor(await c.req.json());
  return c.json(await c.var.repo.ackCursor(revisionSeq, "last_seen"));
});

/** A replayed creation returns the stored body unchanged; only the header says it is a replay (§4.1.1). */
function creationResponse<T extends { replayed?: boolean }>(c: Context<AppEnv>, { replayed, ...body }: T) {
  if (replayed) c.header("Idempotency-Replayed", "true");
  return c.json(body, 201);
}

/** Zero bytes means "no options". Anything else must be a JSON object: a garbled request must not run unconditionally. */
async function optionalBody(c: Context<AppEnv>): Promise<unknown> {
  // Counted in bytes: decoding would already drop a byte order mark.
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength === 0) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ValidationError("request body is not valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ValidationError("expected a JSON object");
  return body;
}

const headerKey = (c: Context<AppEnv>) => ({ idempotencyKey: c.req.header("Idempotency-Key") || undefined });

app.post("/patches", async (c) => creationResponse(c, await c.var.repo.createPatchProposal(parsePatchProposal(await c.req.json()))));

app.post("/nodes", async (c) => c.json(await c.var.repo.createNode(parseNewNode(await c.req.json())), 201));
app.patch("/nodes/:id", async (c) => c.json(await c.var.repo.updateNode(c.req.param("id"), parseNodePatch(await c.req.json()))));
// Presentation store (#8): layout never writes graph revisions, node revisions, frontiers or cursors.
app.get("/layout", async (c) => c.json(await c.var.repo.getPlacements(parsePlacementQuery(c.req.query()))));
app.patch("/layout", async (c) => c.json(await c.var.repo.applyLayout(parseLayoutBatch(await c.req.json()))));
app.patch("/nodes/:id/layout", async (c) => c.json(await c.var.repo.setNodeLayout(c.req.param("id"), parseNodeLayout(await c.req.json()))));
app.post("/nodes/:id/evidence", async (c) => c.json(await c.var.repo.attachEvidence(c.req.param("id"), parseAttachEvidence(await c.req.json())), 201));
app.delete("/nodes/:id", async (c) => {
  await c.var.repo.deleteNode(c.req.param("id"), { updatedAt: c.req.query("expectedUpdatedAt"), relations: c.req.query("expectedRelations") });
  return c.body(null, 204);
});
app.post("/nodes/:id/merge", async (c) => {
  const { intoId, confirm, ...expect } = parseMergeInto(await c.req.json());
  return c.json(await c.var.repo.mergeNodes(c.req.param("id"), intoId, { confirm, ...expect }));
});
app.get("/nodes/:id/kept-separate", async (c) => c.json(await c.var.repo.listKeptSeparate(c.req.param("id"))));
app.post("/nodes/:id/explore", async (c) => {
  const { useAi } = parseExplore(await optionalBody(c));
  const agentaab = await extractionConfig(c);
  const extractor = useAi && agentaab ? new AgentaabGraphExtractor(agentaab) : null;
  return creationResponse(c, await exploreNextLayer(c.var.repo, c.req.param("id"), extractor, { ...headerKey(c), useAi }));
});
app.get("/nodes/:id/revisions", async (c) => c.json(await c.var.repo.listRevisions(c.req.param("id"))));

app.put("/nodes/:id/frontier", async (c) => c.json(await c.var.repo.setFrontier(c.req.param("id"), parseFrontier(await c.req.json()))));
app.delete("/nodes/:id/frontier", async (c) => c.json(await c.var.repo.clearFrontier(c.req.param("id"))));

app.post("/edges", async (c) => c.json(await c.var.repo.createEdge(parseNewEdge(await c.req.json())), 201));
app.patch("/edges/:id", async (c) => {
  const { type, expectedType } = parseEdgeRetype(await c.req.json());
  return c.json(await c.var.repo.updateEdge(c.req.param("id"), type, { type: expectedType }));
});
app.delete("/edges/:id", async (c) => {
  await c.var.repo.deleteEdge(c.req.param("id"));
  return c.body(null, 204);
});

app.post("/imports", async (c) => {
  const { extractor, ...request } = parseImport(await c.req.json());
  const submission = { ...request, ...headerKey(c), extractorChoice: extractor };
  return creationResponse(c, await importSource(c.var.repo, await extractorFor(c, extractor), submission));
});
app.get("/proposals", async (c) => c.json(await c.var.repo.listProposals()));
app.get("/proposals/:id", async (c) => c.json(await c.var.repo.getProposal(c.req.param("id"))));
app.get("/proposals/:id/diff", async (c) => {
  const part = parseDiffPart(c.req.query("part"));
  const diff = await c.var.repo.getProposalDiff(c.req.param("id"));
  if (!diff.available || part === "all") return c.json(diff);
  const { available, proposalId, inputBaseSeq, inputBaseKind, inputPatchHash, historyComplete } = diff;
  const bounds = { available, proposalId, inputBaseSeq, inputBaseKind, inputPatchHash, historyComplete };
  // `proposed` carries only immutable bounds; the other parts also say which head they were read at.
  if (part === "proposed") return c.json({ ...bounds, proposed: diff.proposed });
  const live = { ...bounds, reviewBaseSeq: diff.reviewBaseSeq, headSeq: diff.headSeq, resultRevisionSeqs: diff.resultRevisionSeqs };
  return c.json({ ...live, [part]: diff[part] });
});
app.patch("/proposals/:id/operations/:opId", async (c) =>
  c.json(await c.var.repo.editOperation(c.req.param("id"), c.req.param("opId"), parseEditOperation(await c.req.json()))),
);
app.post("/proposals/:id/decisions", async (c) =>
  c.json(await c.var.repo.decideOperations(c.req.param("id"), parseDecideOperations(await c.req.json()))),
);
app.post("/proposals/:id/refresh", async (c) => {
  const body = await optionalBody(c);
  return c.json(await c.var.repo.refreshProposal(c.req.param("id"), parseRefresh(body, headerKey(c).idempotencyKey)));
});
app.post("/proposals/:id/accept", async (c) => {
  const body = await optionalBody(c);
  const options = { ...headerKey(c), ...parseExpectedReviewSeq(body), ...parseConfirmations(body) };
  return c.json(await c.var.repo.acceptProposal(c.req.param("id"), parseAcceptProposal(body), options));
});
app.post("/proposals/:id/discard", async (c) => {
  const body = await optionalBody(c);
  return c.json(await c.var.repo.discardProposal(c.req.param("id"), { ...headerKey(c), ...parseExpectedReviewSeq(body) }));
});
app.post("/proposals/:id/merge-candidates", async (c) => {
  const body: unknown = await c.req.json();
  const { proposedNodeId, existingNodeId, decision, confirm } = parseMergeDecision(body);
  const options = { ...headerKey(c), ...parseExpectedReviewSeq(body), confirm };
  return c.json(await c.var.repo.resolveMergeCandidate(c.req.param("id"), proposedNodeId, existingNodeId, decision, options));
});
// ---- Conversation turns (#9 §8). A turn never writes accepted knowledge; review goes through the #6 endpoints above.
/** The AI organize producer: an injected one (dev, tests) or the agentaab `propose-graph-patch` capability from the environment. */
function aiProducerFor(c: Context<AppEnv>): AiProducer | undefined {
  if (options.ai) return options.ai;
  const config = conversationConfigFrom(c.env, "patch");
  if (!configIsUsable(config)) return undefined;
  const origin = c.env.AGENTAAB_PATCH_TOOL_ORIGIN;
  if (origin && !patchToolConfig(c)) return undefined;
  return new AgentaabPatchProducer(c.var.repo, { ...config, requireStructuredResult: !!origin });
}

function patchToolConfig(c: Context<AppEnv>) {
  const url = URL.parse(c.env.AGENTAAB_PATCH_TOOL_ORIGIN ?? "");
  const config = conversationConfigFrom(c.env, "patch");
  if (!url || url.protocol !== "https:" || url.href !== url.origin + "/" || !configIsUsable(config) || !config.runtimeToken.startsWith("sk_app_")) return undefined;
  return { store: new GrantStore(c.var.db), origin: url.origin, appSlug: config.businessSlug };
}
function answererFor(c: Context<AppEnv>): AiAnswerer | undefined {
  if (options.answerer) return options.answerer;
  const config = conversationConfigFrom(c.env, "answer");
  return configIsUsable(config) ? new AgentaabAnswerer({ ...config, requireStructuredResult: c.env.AGENTAAB_ANSWER_STRUCTURED_RESULT === "1" }) : undefined;
}
const turns = (c: Context<AppEnv>) => new TurnService(c.var.repo, {
  ai: aiProducerFor(c),
  answerer: answererFor(c),
  runtime: {
    workspaceId: c.var.access.workspaceId,
    principalId: c.var.access.actor,
    patch: options.ai ? undefined : patchToolConfig(c),
    patchDelegated: !options.ai && conversationConfigFrom(c.env, "patch")?.runtimeToken.startsWith("sk_app_"),
    answerDelegated: !options.answerer && conversationConfigFrom(c.env, "answer")?.runtimeToken.startsWith("sk_app_"),
  },
});

app.get("/conversation", async (c) => {
  const beforeSeq = c.req.query("beforeSeq");
  const limit = c.req.query("limit");
  return c.json(
    await turns(c).getThread({
      beforeSeq: beforeSeq === undefined ? undefined : parseNonNegativeInt(beforeSeq, "beforeSeq"),
      limit: limit === undefined ? undefined : parseNonNegativeInt(limit, "limit"),
    }),
  );
});
app.post("/conversation/turns", async (c) => {
  const { turn, replayed } = await turns(c).submit(parseSubmitTurn(await c.req.json()));
  return replayed ? c.json({ turn, replayed: true }, 200) : c.json({ turn }, 201);
});
app.get("/conversation/turns", async (c) => {
  const clientTurnId = c.req.query("clientTurnId");
  if (!clientTurnId) throw new ValidationError("clientTurnId is required");
  const turn = await turns(c).findTurnByClientId(clientTurnId);
  if (!turn) throw new NotFoundError(`no turn with clientTurnId ${clientTurnId}`);
  return c.json({ turn });
});
app.get("/conversation/turns/:id", async (c) => c.json({ turn: await turns(c).getTurn(c.req.param("id")) }));
app.post("/conversation/turns/:id/retry", async (c) => {
  const { attempt } = parseRetryTurn(await c.req.json());
  const { turn, replayed } = await turns(c).retry(c.req.param("id"), attempt);
  return replayed ? c.json({ turn, replayed: true }, 200) : c.json({ turn }, 201);
});
app.post("/conversation/turns/:id/cancel", async (c) => c.json({ turn: await turns(c).cancel(c.req.param("id")) }));

// ---- Agent capture (#42). A capture is received, never saved: it becomes a pending proposal in the Changes entry (K1, K7).
const captures = (c: Context<AppEnv>) => new CaptureService(c.var.db, c.var.repo, { workspaceId: c.var.access.workspaceId });

/** Processing is deterministic and never waits on a model; the response does not wait for it either, where the runtime allows. */
async function processSoon(c: Context<AppEnv>, service: CaptureService, captureId: string): Promise<void> {
  const run = service.process(captureId).then(
    () => undefined,
    (err) => console.error("capture processing failed", err instanceof Error ? err.message : err),
  );
  try {
    c.executionCtx.waitUntil(run);
  } catch {
    await run;
  }
}

app.post("/capture/manual", async (c) => {
  const contentType = (c.req.header("content-type") ?? "application/json").split(";")[0]!.trim().toLowerCase();
  if (contentType !== "application/json" && contentType !== "text/markdown") {
    throw new CaptureError("Send the capture as application/json or text/markdown.", 422, "SCHEMA_INVALID", [{ path: "(body)", reason: "unsupported_content_type" }]);
  }
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(c.req.raw, CAPTURE_LIMITS.bodyBytes);
  } catch (err) {
    if (err instanceof LimitExceededError) throw new CaptureError("This capture is over the size limit. Nothing was stored.", 413, "INPUT_TOO_LARGE", [{ path: "(body)", reason: "too_large", limit: CAPTURE_LIMITS.bodyBytes }]);
    throw err;
  }
  const allow = c.req.header("x-capture-allow-secrets");
  const service = captures(c);
  const admitted = await service.admit({
    body: new TextDecoder().decode(bytes),
    contentType,
    grantKey: "manual",
    ...(allow ? { allowSecretPaths: new Set(allow.split(",").map((p) => p.trim()).filter(Boolean)) } : {}),
  });
  if (admitted.needsProcessing) await processSoon(c, service, admitted.captureId);
  const { needsProcessing: _n, ...receipt } = admitted;
  return c.json({ receipt, capture: await service.get(admitted.captureId) }, admitted.replayed ? 200 : 202);
});
app.get("/capture/captures", async (c) => c.json({ captures: await captures(c).list(Number(c.req.query("limit") ?? 20) || 20) }));
app.get("/capture/captures/:id", async (c) => c.json({ capture: await captures(c).get(c.req.param("id")) }));
app.post("/capture/captures/:id/process", async (c) => c.json({ capture: await captures(c).process(c.req.param("id")) }));
app.post("/capture/captures/:id/discard", async (c) => c.json({ capture: await captures(c).discard(c.req.param("id")) }));

// Graph-aware retrieval (#20). The trusted context comes from the shared access seam, never from the request body.
const queryContext = (c: Context<AppEnv>): QueryContext => ({ workspaceId: c.var.access.workspaceId, principal: { kind: "user", id: c.var.access.actor } });
async function graphBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const body: unknown = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RetrievalError("INVALID_QUERY", { field: "body" });
  return body as Record<string, unknown>;
}
const graphService = (c: Context<AppEnv>) => new GraphQueryService(new D1SqlDatabase(c.env.DB), { log: (line) => console.log(JSON.stringify(line)) });
app.post("/graph/search", async (c) => c.json(await graphService(c).search(queryContext(c), (await graphBody(c)) as never)));
app.post("/graph/context", async (c) => c.json(await graphService(c).retrieveContext(queryContext(c), (await graphBody(c)) as never)));
app.post("/graph/nodes", async (c) => c.json(await graphService(c).getNodes(queryContext(c), (await graphBody(c)) as never)));
app.post("/graph/neighborhood", async (c) => c.json(await graphService(c).getNeighborhood(queryContext(c), (await graphBody(c)) as never)));
app.post("/graph/evidence", async (c) => c.json(await graphService(c).getEvidence(queryContext(c), (await graphBody(c)) as never)));

registerToolRoutes(app, tools);
registerMcpRoute(root, tools);
registerCaptureHumanRoutes(app, captureApi);
registerCaptureConnectHumanRoutes(app, captureApi);
// Before the capture class, whose catch-all answers 404 for everything else under /capture-api/v1.
registerCaptureConnectRoutes(root, captureApi);
registerCaptureMcpRoute(root, captureApi);
registerCaptureApi(root, captureApi);

app.get("/sources", async (c) => c.json(await c.var.repo.listSources()));
app.get("/sources/:id", async (c) => c.json(await c.var.repo.getSource(c.req.param("id"))));

app.patch("/sources/:id", async (c) => c.json(await c.var.repo.updateSource(c.req.param("id"), parseSourcePatch(await c.req.json()))));
app.get("/sources/:id/history", async (c) => c.json(await c.var.repo.listSourceHistory(c.req.param("id"))));

app.get("/sessions/active", async (c) => c.json(await c.var.repo.getActiveSession()));
app.post("/sessions", async (c) => c.json(await c.var.repo.startSession(parseTitle(await c.req.json())), 201));
app.post("/sessions/:id/end", async (c) => c.json(await c.var.repo.endSession(c.req.param("id"))));

app.get("/events", async (c) =>
  c.json(await c.var.repo.listEvents({ entityId: c.req.query("entityId"), sessionId: c.req.query("sessionId") })),
);

app.get("/export", async (c) => {
  const data = await c.var.repo.exportAll();
  c.header("Content-Disposition", `attachment; filename="exploration-graph-${data.exportedAt.slice(0, 10)}.json"`);
  return c.json(data);
});

app.notFound((c) => c.json({ error: "not found" }, 404));
root.notFound((c) => c.json({ error: "not found" }, 404));

return root;
}
