/**
 * The one access seam (#8 spec §13.3): every `/api/*` request resolves its workspace and actor here, before any
 * read or write is planned. Handlers never take a workspace from the request body or query.
 *
 * This is deliberately not authentication. Locally the seam resolves the single development principal; deployed
 * authentication (Cloudflare Access) replaces `resolve` and is tracked as a separate release prerequisite.
 */
export interface AccessContext {
  workspaceId: string;
  actor: string;
}

export const LOCAL_ACCESS: AccessContext = { workspaceId: "default", actor: "local-dev" };

export const accessSeam: { resolve: (request: Request, env: unknown) => AccessContext | Promise<AccessContext> } = {
  resolve: () => LOCAL_ACCESS,
};
