import { createApp } from "./app";
import { localIdentity } from "./auth/localIdentity";
import { alwaysFailingAi } from "./devAi";

/**
 * Sample-workspace entry (`pnpm demo`, `wrangler.demo.jsonc`), #29 §3.3. Same app as the dev entry plus `demo: true`, which
 * makes the UI show the "Sample workspace" banner. Local only: it is never reachable from `worker/index.ts`, and the demo
 * runs against its own local database.
 */
export default createApp(localIdentity(), { ai: alwaysFailingAi, demo: true }) satisfies ExportedHandler<Env>;
