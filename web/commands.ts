import { api } from "./api";

/**
 * The application commands every renderer calls (§8.4). They are the established HTTP routes: the server derives
 * workspace and actor, validates, and commits each edit as one #6 `manual` revision. Review commands live in
 * `diff/useReview`, which sends `expectedReviewSeq` with every decision.
 */
export const commands = {
  createNode: api.createNode,
  branch: (parentId: string, input: { type: Parameters<typeof api.createNode>[0]["type"]; title: string; domain?: string; edgeType?: NonNullable<Parameters<typeof api.createNode>[0]["parent"]>["edgeType"] }) =>
    api.createNode({ type: input.type, title: input.title, domain: input.domain, parent: { nodeId: parentId, edgeType: input.edgeType ?? "led_to" } }),
  editNode: api.updateNode,
  deleteNode: api.deleteNode,
  mergeNode: api.mergeNode,
  attachEvidence: api.attachEvidence,
  connect: api.createEdge,
  retype: api.updateEdge,
  disconnect: api.deleteEdge,
  markFrontier: api.setFrontier,
  resolveFrontier: api.clearFrontier,
};
