import { createApp } from "./app";
import { accessAuth } from "./auth/access";
import { deployedToolsOptions } from "./auth/deployedTools";
import { deployedCaptureOptions } from "./captureApi";

/** The only entry `wrangler deploy` and `vite build` use. Access is always verified; there is no skip branch. */
export default createApp(accessAuth(), { tools: deployedToolsOptions(), capture: deployedCaptureOptions() }) satisfies ExportedHandler<Env>;
