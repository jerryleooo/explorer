import { createApp } from "./app";
import { localIdentity } from "./auth/localIdentity";
import { localToolsOptions } from "./auth/localTools";
import { localCaptureOptions } from "./captureApi";
import { alwaysFailingAi } from "./devAi";

/** Local development entry only (`wrangler.dev.jsonc`); it is never reachable from `worker/index.ts`. */
export default createApp(localIdentity(), { ai: alwaysFailingAi, tools: localToolsOptions(), capture: localCaptureOptions() }) satisfies ExportedHandler<Env>;
