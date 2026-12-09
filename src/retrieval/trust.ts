import type { Authorship, ClaimAttribution, SourceOrigin } from "../domain/types";
import type { TrustInfo, TrustReason } from "./types";

function claimReasons(claim: ClaimAttribution | null | undefined): TrustReason[] {
  switch (claim?.origin) {
    case "external":
      return ["external_claim"];
    case "ai":
      return ["ai_claim"];
    case "personal":
      return [];
    default:
      return ["mixed_or_unknown_claim"];
  }
}

function trust(reasons: TrustReason[]): TrustInfo {
  return { untrusted: reasons.length > 0, reasons };
}

/** Node trust comes only from the node's own claim and authorship (§7.2). */
export function nodeTrust(claim: ClaimAttribution | null | undefined, authorship: Authorship): TrustInfo {
  const reasons = claimReasons(claim);
  if (authorship === "ai" || authorship === "mixed") reasons.push("ai_generated");
  return trust(reasons);
}

/** Excerpt trust: the as-extracted claim (else the node's), plus the document's origin at r. */
export function evidenceTrust(extracted: ClaimAttribution | null, nodeClaim: ClaimAttribution, documentOrigin: SourceOrigin): TrustInfo {
  const reasons = claimReasons(extracted ?? nodeClaim);
  if (documentOrigin === "external") reasons.push("external_document");
  else if (documentOrigin !== "personal") reasons.push("mixed_or_unknown_document");
  return trust(reasons);
}

export function edgeTrust(authorship: Authorship): TrustInfo {
  return trust(authorship === "human" ? [] : ["edge_not_human"]);
}
