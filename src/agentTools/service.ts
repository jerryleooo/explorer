import type { SqlDatabase } from "../storage/sql";
import { liveChecks, requireTool, type ToolsRuntime } from "./authorize";
import { LIMIT_HARD, RESPONSE_BYTES_PER_CALL, type ToolName } from "./catalog";
import { canonicalJson, sha256Hex } from "./canonical";
import { ToolError } from "./errors";
import type { CallIdentity, GrantStore } from "./grantStore";
import { returnedRefs, runReadTool, toToolError, type ReadToolName } from "./readTools";
import type { ToolGrant, Transport, VerifiedCaller } from "./types";
import { runValidatePatch } from "./validatePatchTool";

export interface ToolCallInput {
  grant: ToolGrant;
  caller: VerifiedCaller;
  transport: Transport;
  rawName: string;
  args: unknown;
  /** A malformed body: surfaces as the call's own error (the slot is already admitted, so it is counted). */
  argsError?: ToolError;
  toolCallId: string | null;
  /** Serializes the complete response body that would be sent. Its byte length is what settlement charges. */
  render: (output: unknown) => string;
}

export interface ToolServiceOptions {
  now?: () => Date;
  newCallId?: () => string;
  log?: (line: Record<string, unknown>) => void;
  /** Test hook: runs after admission and before settlement (e.g. to revoke the grant or "kill the Worker"). */
  betweenAdmitAndSettle?: (info: { callId: string }) => Promise<void> | void;
  perCallResponseBytes?: number;
  /** Test hook: runs inside the call's time limit before the tool (e.g. to hold a call past `maxCallMs`). */
  duringCall?: () => Promise<void> | void;
}

/** Runs one tool call through slot admission, the tool and atomic settlement (§7.2). */
export class ToolService {
  private readonly now: () => Date;

  constructor(
    private readonly db: SqlDatabase,
    readonly store: GrantStore,
    private readonly rt: ToolsRuntime,
    private readonly opts: ToolServiceOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Everything after run binding: tool identified → live checks → admission → tool → settlement. Returns the rendered
   * body, or throws a `ToolError` whose code is the one the response carries. Never returns a body that was not settled.
   */
  async call(input: ToolCallInput): Promise<{ body: string; output: unknown }> {
    const { grant } = input;
    const name = requireTool(grant, input.rawName);
    await liveChecks(this.store, this.rt, grant);
    const callId = this.opts.newCallId?.() ?? `cal_${crypto.randomUUID().replace(/-/g, "")}`;
    const call: CallIdentity = {
      callId,
      toolCallId: input.toolCallId,
      caller: input.caller,
      transport: input.transport,
      tool: name,
      argsDigest: await sha256Hex(canonicalJson(input.args ?? null)),
      runId: grant.runId,
    };
    await this.store.admit(grant, call);
    const started = this.now().getTime();
    const latency = () => this.now().getTime() - started;
    let output: unknown;
    let body: string;
    try {
      if (input.argsError) throw input.argsError;
      output = await this.withTimeout(grant, async () => {
        await this.opts.duringCall?.();
        return this.run(name, grant, input.args, input.toolCallId);
      });
      body = input.render(output);
      const bytes = new TextEncoder().encode(body).byteLength;
      const cap = Math.min(this.opts.perCallResponseBytes ?? RESPONSE_BYTES_PER_CALL, LIMIT_HARD.maxResponseBytesTotal);
      if (bytes > cap) throw new ToolError("RESULT_TOO_LARGE", "the result is over the per-call cap; lower limit, maxBodyChars or maxChars");
      await this.opts.betweenAdmitAndSettle?.({ callId });
      const denied = await this.store.settle(grant, call, { bytes, refs: returnedRefs(output), resultCount: resultCount(output), latencyMs: latency() });
      if (denied) throw new ToolError(denied);
      this.opts.log?.({ op: "tool_call", tool: name, status: "ok", bytes, ms: latency() });
      return { body, output };
    } catch (err) {
      let te: ToolError;
      try {
        te = toToolError(err);
      } catch (unexpected) {
        // A genuine failure (not a tool outcome): free the slot with a sanitized internal status before the 500 propagates,
        // so a live Worker never leaves a single-slot grant blocked until its lease runs out.
        this.opts.log?.({ op: "tool_call", tool: name, status: "INTERNAL_ERROR" });
        await this.store.finalizeError(call, "INTERNAL_ERROR", latency()).catch(() => undefined);
        throw unexpected;
      }
      // A slot already finalized by settlement is left alone (the UPDATE only touches `running` rows).
      await this.store.finalizeError(call, te.code, latency());
      this.opts.log?.({ op: "tool_call", tool: name, status: te.code, ms: latency() });
      throw te;
    }
  }

  private async withTimeout<T>(grant: ToolGrant, fn: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ToolError("CALL_TIMEOUT", "the call exceeded its time limit")), grant.limits.maxCallMs);
    });
    try {
      return await Promise.race([fn(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private run(name: ToolName, grant: ToolGrant, args: unknown, toolCallId: string | null): Promise<unknown> {
    const deadlineMs = Math.max(100, Math.floor(grant.limits.maxCallMs * 0.8));
    if (name === "graph_validate_patch") return runValidatePatch(this.db, grant, args, { toolCallId, deadlineMs, now: this.now, log: this.opts.log });
    return runReadTool(this.db, name as ReadToolName, grant, args, toolCallId, { deadlineMs, log: this.opts.log });
  }
}

function resultCount(output: unknown): number | null {
  const data = (output as { data?: { items?: unknown[]; nodes?: unknown[] } }).data;
  const list = data?.items ?? data?.nodes;
  return Array.isArray(list) ? list.length : null;
}
