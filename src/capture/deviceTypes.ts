/** Plain types of the device-flow read model; the web app imports these without pulling in server code. */
export interface DeviceRequestView {
  id: string;
  userCode: string;
  client: { name: string; kind: string; version?: string; verified: false };
  country: string | null;
  createdAt: string;
  expiresAt: string;
  status: "pending" | "approved" | "denied" | "expired" | "consumed";
  defaults: { ttlSeconds: number; maxUploads: number; ttlMaxSeconds: number; maxUploadsMax: number };
}

export interface GrantSummary {
  id: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  uploadsUsed: number;
  uploadsMax: number;
  state: "active" | "expired" | "revoked" | "exhausted";
}
