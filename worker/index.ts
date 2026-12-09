import { createApp } from "./app";
import { accessAuth } from "./auth/access";

/** The only entry `wrangler deploy` and `vite build` use. Access is always verified; there is no skip branch. */
export default createApp(accessAuth()) satisfies ExportedHandler<Env>;
