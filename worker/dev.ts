import { createApp } from "./app";
import { localIdentity } from "./auth/localIdentity";

/** Local development entry only (`wrangler.dev.jsonc`); it is never reachable from `worker/index.ts`. */
export default createApp(localIdentity()) satisfies ExportedHandler<Env>;
