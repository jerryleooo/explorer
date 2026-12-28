import { DeliverAbort } from "./errors.ts";
import type { Clock } from "./http.ts";
import type { Io } from "./io.ts";
import type { ReceiptRow } from "./receipt.ts";
import type { Outgoing } from "./run.ts";
import type { DeviceGrantTransport } from "./transport.ts";

/** The approval form's choices (web/components/AgentConnect.tsx): the CLI tells the person which one to pick. */
const BUDGETS = [1, 3, 5, 10, 20];
export const budgetFor = (n: number): number => BUDGETS.find((b) => b >= n) ?? 20;

const STOP_CODES = new Set(["INSECURE_TRANSPORT", "TOOL_NOT_GRANTED", "CAPTURE_DISABLED", "GRANT_BUDGET_EXHAUSTED", "GRANT_REVOKED", "GRANT_EXPIRED"]);
const isStop = (code: string | null) => code !== null && (STOP_CODES.has(code) || code.startsWith("TOKEN_"));
const REJECTED = new Set(["SCHEMA_INVALID", "INPUT_TOO_LARGE", "IDEMPOTENCY_KEY_REUSED", "NOTHING_READABLE", "UNSUPPORTED_VERSION"]);

const STATUS_GAP_MS = 2_400; // 25 calls a minute in total; the server allows 30 per grant.
const FOLLOW_MS = 90_000;

/** Only launch `--open` when `verificationUri` is an http(s) URL with the exact same origin as `--origin`. */
export function isSameOriginUrl(uri: string, origin: string): boolean {
  try {
    const parsed = new URL(uri);
    const expected = new URL(origin);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin === expected.origin;
  } catch {
    return false;
  }
}

export interface DeliverDeps {
  transport: DeviceGrantTransport;
  io: Io;
  clock: Clock;
  open?: (url: string) => void;
  /** Registers a Ctrl-C handler for the duration of the run; returns the function that removes it. */
  onInterrupt?: (handler: () => void) => () => void;
}

const sourceOf = (o: Outgoing): NonNullable<ReceiptRow["source"]> => ({ clientCaptureId: o.clientCaptureId, projectLabel: o.projectLabel, fileName: o.fileName });

type Sent = { kind: "row"; row: ReceiptRow } | { kind: "stop"; code: string };

/** Step 9 for one memory. Dispatch is on the server's `error.code`: budget and rate limits are both 429. */
async function uploadOne(t: DeviceGrantTransport, item: Outgoing, clock: Clock): Promise<Sent & { failed?: boolean }> {
  let parallel = 0;
  let rate = 0;
  let retried = false;
  for (;;) {
    const r = await t.upload(item.json);
    if ((r.status === 202 || (r.status === 200 && r.json?.replayed === true)) && r.json && typeof r.json.captureId === "string") {
      const captureId = r.json.captureId;
      return { kind: "row", row: { title: item.title, status: r.json.duplicate === true ? "already-received" : "received", captureId } };
    }
    const code = r.code;
    if (isStop(code)) return { kind: "stop", code: code! };
    if (code === "POSSIBLE_SECRET") {
      const first = r.details[0];
      return { kind: "row", row: { title: item.title, status: "excluded", detail: first?.kind ? `possible ${first.kind} at ${first.path ?? "(body)"} (server check)` : "possible secret (server check)" } };
    }
    if (code && REJECTED.has(code)) return { kind: "row", failed: true, row: { title: item.title, status: "failed", detail: code } };
    if (code === "PARALLEL_LIMIT" && parallel < 3) {
      parallel++;
      await clock.sleep(1_000);
      continue;
    }
    if (code === "RATE_LIMITED" && rate < 5) {
      rate++;
      await clock.sleep(Math.min(Math.max(r.retryAfterSeconds ?? 5, 1), 120) * 1000);
      continue;
    }
    if (!retried) {
      retried = true;
      await clock.sleep(2_000);
      continue;
    }
    return { kind: "row", failed: true, row: { title: item.title, status: "failed", detail: code ?? (r.networkError ? "NETWORK" : `HTTP_${r.status}`) } };
  }
}

/** Step 10: follow the received captures round-robin, at most one status call every 2.4 s, for at most 90 s overall. */
async function follow(t: DeviceGrantTransport, rows: ReceiptRow[], clock: Clock): Promise<void> {
  const open = rows.filter((r) => r.status === "received" && r.captureId);
  const startedAt = clock.now();
  let at = 0;
  while (open.length && clock.now() - startedAt < FOLLOW_MS) {
    const row = open[at % open.length]!;
    const r = await t.status(row.captureId!);
    let wait = STATUS_GAP_MS;
    if (r.code === "RATE_LIMITED") wait = Math.max(wait, (r.retryAfterSeconds ?? 5) * 1000);
    else if (r.status === 200 && r.json) {
      const status = String(r.json.status);
      const done = status === "ready" ? "draft-ready" : status === "no_change" ? "nothing-new" : status === "failed" ? "failed" : status === "discarded" ? "failed" : null;
      if (done) {
        row.status = done;
        if (done === "failed") row.detail = status === "failed" ? String(r.json.statusDetail ?? "processing failed") : "discarded";
        open.splice(at % open.length, 1);
        await clock.sleep(wait);
        continue;
      }
    } else if (r.status !== 0 && r.code !== null && r.code !== "RATE_LIMITED") {
      // 404, an expired grant or anything else final: stop following that capture and report it as still organizing.
      open.splice(at % open.length, 1);
      await clock.sleep(wait);
      continue;
    }
    at++;
    await clock.sleep(wait);
  }
  for (const row of open) row.status = "organizing";
}

/** Steps 7–11. The returned rows are in the order the person confirmed. Always ends the grant. */
export function makeDeliver(deps: DeliverDeps): (batch: Outgoing[]) => Promise<ReceiptRow[]> {
  const { transport: t, io, clock } = deps;
  return async (initial) => {
    const dispose = deps.onInterrupt?.(() => void t.end());
    try {
      let batch = initial;
      const started = await t.start();
      if ("unreachable" in started) {
        const host = new URL(t.origin).hostname;
        throw new DeliverAbort(
          `This Explorer ${started.unreachable}. Nothing was sent.\nUse Capture → Upload a capture file in Explorer with ${batch.length === 1 ? "this file" : "these files"}:\n${batch.map((b) => `  ${b.projectLabel} · ${b.fileName}`).join("\n")}\nIf a sandbox or firewall blocks the host, allowlist ${host} and run the command again.`,
        );
      }
      const wanted = budgetFor(batch.length);
      if (deps.open) {
        if (isSameOriginUrl(started.verificationUri, t.origin)) deps.open(started.verificationUri);
        else io.error(`Did not open the browser: verificationUri does not match ${t.origin}.\n`);
      }
      io.write(`\nOpen ${started.verificationUri} and enter ${started.userCode}\nIn Explorer, choose "Up to ${wanted} uploads".\nCode expires in ${started.expiresIn} s. Waiting for your approval...\n`);
      const approved = await t.awaitApproval(started);

      // Step 8: never send past the approved budget, and never end half-sent because of it.
      while (approved.maxUploads < batch.length) {
        io.write(`\nYou approved ${approved.maxUploads} upload${approved.maxUploads === 1 ? "" : "s"} for ${batch.length} memories. Drop at least ${batch.length - approved.maxUploads} with "x <n>", or q to stop:\n`);
        for (const b of batch) io.write(`  ${b.n}. ${b.title}\n`);
        const answer = (await io.ask("> "))?.trim() ?? "q";
        if (/^q(uit)?$/i.test(answer)) return initial.map((b): ReceiptRow => ({ title: b.title, status: "not-sent", source: sourceOf(b) }));
        const m = /^x\s+(\d+)$/i.exec(answer);
        if (m) batch = batch.filter((b) => b.n !== Number(m[1]));
      }
      const dropped = initial.filter((b) => !batch.includes(b));

      const rows: ReceiptRow[] = [];
      let failures = 0;
      let stopped = false;
      for (const item of batch) {
        if (stopped) {
          rows.push({ title: item.title, status: "not-sent", source: sourceOf(item) });
          continue;
        }
        const out = await uploadOne(t, item, clock);
        if (out.kind === "stop") {
          stopped = true;
          io.error(`Stopped: ${out.code}. The rest were not sent.\n`);
          rows.push({ title: item.title, status: "not-sent", source: sourceOf(item) });
          continue;
        }
        rows.push({ ...out.row, source: sourceOf(item) });
        failures = out.failed ? failures + 1 : 0;
        if (failures >= 3) {
          stopped = true;
          io.error("Stopped after three failures in a row. The rest were not sent.\n");
        }
      }
      if (!stopped || rows.some((r) => r.captureId)) await follow(t, rows, clock);
      return [...rows, ...dropped.map((b): ReceiptRow => ({ title: b.title, status: "not-sent", source: sourceOf(b) }))];
    } finally {
      dispose?.();
      await t.end();
    }
  };
}
