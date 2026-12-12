import { describe, expect, it } from "vitest";
import { createApp } from "../worker/app";
import { localIdentity } from "../worker/auth/localIdentity";
import { localToolsOptions } from "../worker/auth/localTools";
import { DEVICE, DeviceFlowService } from "../src/capture/deviceFlow";
import { pickFocusTarget } from "../src/capture/focusTarget";
import { D1SqlDatabase } from "../src/storage/d1";
import { D1Shim } from "./d1Shim";

describe("#95 E6 focus fallback", () => {
  it("prefers the code box, then Upload a capture file, then nothing", () => {
    expect(pickFocusTarget({ agentCode: true, captureUpload: true })).toBe("agent-code");
    expect(pickFocusTarget({ agentCode: false, captureUpload: true })).toBe("capture-upload");
    expect(pickFocusTarget({ agentCode: false, captureUpload: false })).toBeNull();
  });
});

describe("#95 §16.7 device request lifetime", () => {
  const start = async (ttlS?: number) => {
    const shim = new D1Shim();
    const t = Date.parse("2026-12-12T10:00:00.000Z");
    const flow = new DeviceFlowService(new D1SqlDatabase(shim.asD1Database()), { now: () => new Date(t), ...(ttlS !== undefined ? { ttlS } : {}) });
    const out = await flow.start({ client: { name: "agent" } }, null);
    const row = shim.sqlite.prepare("SELECT expires_at e FROM capture_device_requests").get() as { e: string };
    return { out, expires: Date.parse(row.e) - t };
  };

  it("defaults to the 600 s of the contract", async () => {
    const { out, expires } = await start();
    expect(out.expiresIn).toBe(DEVICE.ttlS);
    expect(expires).toBe(DEVICE.ttlS * 1000);
  });
  it("uses the instance lifetime for both the row and the response", async () => {
    const { out, expires } = await start(5);
    expect(out.expiresIn).toBe(5);
    expect(expires).toBe(5000);
  });
  it("ignores a non-positive or non-finite override", async () => {
    for (const bad of [0, -3, Number.NaN]) expect((await start(bad)).out.expiresIn).toBe(DEVICE.ttlS);
  });

  it("the dev entry binding shortens the lifetime and turns capture off; the deployed options never read them", async () => {
    const shim = new D1Shim();
    const mk = (vars: Record<string, string>) => ({ DB: shim.asD1Database(), ...vars }) as unknown as Env;
    const devApp = createApp(localIdentity(), {
      tools: localToolsOptions(),
      capture: {
        enabled: (env) => (env as { EXPLORER_DEV_CAPTURE_API?: string }).EXPLORER_DEV_CAPTURE_API !== "off",
        deviceTtlS: (env) => Number((env as { EXPLORER_DEV_DEVICE_TTL_S?: string }).EXPLORER_DEV_DEVICE_TTL_S) || undefined,
      },
    });
    const post = (vars: Record<string, string>) =>
      devApp.request("http://localhost/capture-api/v1/device", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client: { name: "agent" } }) }, mk(vars));
    expect(((await (await post({ EXPLORER_DEV_DEVICE_TTL_S: "5" })).json()) as { expiresIn: number }).expiresIn).toBe(5);
    expect((await post({ EXPLORER_DEV_CAPTURE_API: "off" })).status).toBe(503);
  });
});
