import { artifactDigest } from "./canonical";

/** Adds the `contentDigest` of an artifact body (spec §4.3). Authoring helper for patches and fixtures. */
export async function sealArtifact<T extends Record<string, unknown>>(body: T): Promise<T & { contentDigest: string }> {
  return { ...body, contentDigest: await artifactDigest(body) };
}
