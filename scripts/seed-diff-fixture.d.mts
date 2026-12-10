export type FixtureApi = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

export interface SmallSeed {
  run: string;
  ids: Record<"q" | "h" | "e1" | "r" | "x" | "y" | "u1" | "u2", string>;
  edges: Record<"qh" | "e1h" | "qr" | "hx" | "xe1" | "hy" | "u", string>;
  baseSeq: number;
  importedProposalId: string;
}

export interface SmallFixture extends SmallSeed {
  profile: "small";
  proposals: Record<"b1" | "b2" | "b3", string>;
  b3Status: string;
  headSeq: number;
  stats: { nodes: number; edges: number };
}

export interface LargeFixture {
  profile: "large";
  run: string;
  ackSeq: number;
  headSeq: number;
  proposals: Record<"accepted" | "draft", string>;
  ids: Record<"unrelated" | "branchA" | "branchB" | "shared" | "doomed", string>;
  stats: { nodes: number; edges: number; domains: number; levels: number };
}

export const SMALL: {
  domain: string;
  otherDomain: string;
  titles: Record<"q" | "h" | "hAfter" | "e1" | "e2" | "r" | "x" | "y" | "u1" | "u2", string>;
  importName: string;
  importContent: string;
  quotes: Record<"e2" | "attach", string>;
};
export const LARGE_DOMAINS: string[];
export const LARGE_CHANGE_TITLES: Record<"addA" | "addB" | "removed" | "shared" | "sharedAfter" | "draftA" | "draftB", string>;
export function largeTitle(domainIndex: number, level: number, index: number): string;
export function fixtureTitles(): string[];
export function httpApi(base: string): FixtureApi;
export function createPatch(api: FixtureApi, patch: unknown): Promise<any>;
export function acceptAll(api: FixtureApi, proposalId: string, key: string): Promise<any>;
export function seedSmallBase(api: FixtureApi, run?: string): Promise<SmallSeed>;
export function smallB1(seed: SmallSeed): { operations: any[]; [key: string]: unknown };
export function smallB2(seed: SmallSeed): { operations: any[]; [key: string]: unknown };
export function seedSmall(api: FixtureApi, run?: string): Promise<SmallFixture>;
export function seedLarge(api: FixtureApi, run?: string): Promise<LargeFixture>;
