import { createApp } from "./app";
import { localIdentity } from "./auth/localIdentity";
import { LOCAL_USER, localToolsOptions, membershipAuthorizer } from "./auth/localTools";
import { localCaptureOptions, type CaptureApiOptions } from "./captureApi";
import { alwaysFailingAi } from "./devAi";

/**
 * Test switches for the onboarding acceptance (#95 §16.7). They arrive as Worker bindings that Vite sets in `serve` mode
 * only (vite.config.ts), and these names appear nowhere in the deployed entry (scripts/check-bundle.mjs).
 */
export const devCaptureOptions = (): CaptureApiOptions => ({
  ...localCaptureOptions(),
  authorizer: () => membershipAuthorizer({ [LOCAL_USER.principalId]: ["default"] }),
  enabled: (env) => (env as { EXPLORER_DEV_CAPTURE_API?: string }).EXPLORER_DEV_CAPTURE_API !== "off",
  deviceTtlS: (env) => Number((env as { EXPLORER_DEV_DEVICE_TTL_S?: string }).EXPLORER_DEV_DEVICE_TTL_S) || undefined,
});

/** Local development entry only (`wrangler.dev.jsonc`); it is never reachable from `worker/index.ts`. */
export default createApp(localIdentity(), { ai: alwaysFailingAi, tools: localToolsOptions(), capture: devCaptureOptions() }) satisfies ExportedHandler<Env>;
