import { z } from "zod";

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentaabGraphExtractor, agentaabConfigFrom } from "../src/import/agentaabExtractor";
import { AgentaabRuntimeClient } from "../src/import/agentaabRuntime";
import { encodeExistingGraph } from "../src/retrieval/pack";
import { sanitizeExtraction } from "../src/import/extraction";
import { ExtractionInputSchema, extractionCapabilityDefinition } from "../src/import/extractionContract";

const CONFIG = { apiUrl: "https://api.agentaab.com/api", businessSlug: "exploration-graph", runtimeToken: "eu_rt_abc" };
const INPUT = {
  source: { kind: "markdown" as const, origin: "mixed" as const, name: "notes.md", content: "Q: Is the spread real?\nHypothesis: thin liquidity" },
  existing: [{ id: "n1", type: "question" as const, title: "Old question", domain: "Arbitrage" }],
  domainHint: "Arbitrage",
};
const OUTPUT = {
  domain: "Arbitrage",
  nodes: [
    {
      key: "q",
      type: "question",
      title: "Is the spread real?",
      body: "",
      generationType: "ai_extracted",
      confidence: 0.9,
      lineStart: 1,
      lineEnd: 1,
      claimOrigin: "personal",
      claimSpeaker: null,
      claimEvidence: "Explicit user question",
      frontier: null,
    },
  ],
  edges: [],
  mergeCandidates: [{ key: "q", existingNodeId: "n1", likelihood: 0.7, reason: "same question" }],
};

function fakeRuntime(
  completion: { status?: number; body: unknown },
  completionEndpoint = "/api/app/exploration-graph/completion-messages",
  runtimeConfigExtra: Record<string, unknown> = {},
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/runtime-config")) {
      return Response.json({
        type: "prompt",
        interaction_mode: "completion",
        runtime: { completion_endpoint: completionEndpoint },
        ...runtimeConfigExtra,
      });
    }
    return Response.json(completion.body, { status: completion.status ?? 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("AgentaabGraphExtractor", () => {
  it("invokes the released completion capability and maps its structured answer", async () => {
    const { calls, fetchImpl } = fakeRuntime(
      { body: { id: "inv_1", answer: "```json\n" + JSON.stringify(OUTPUT) + "\n```", metadata: { model: "m-1" } } },
      undefined,
      { parameters: { input_schema: z.toJSONSchema(ExtractionInputSchema) } },
    );
    const extraction = await new AgentaabGraphExtractor(CONFIG, fetchImpl).extract(INPUT);

    expect(calls.map((c) => c.url)).toEqual([
      "https://api.agentaab.com/api/app/exploration-graph/runtime-config",
      "https://api.agentaab.com/api/app/exploration-graph/completion-messages",
    ]);
    const sent = JSON.parse(String(calls[1]!.init!.body));
    expect(sent).toMatchObject({ response_mode: "blocking", inputs: { source_name: "notes.md", source_origin: "mixed", domain_hint: "Arbitrage" } });
    expect(sent.inputs.document).toBe("L1: Q: Is the spread real?\nL2: Hypothesis: thin liquidity");
    expect(sent.inputs.existing_graph).toBe("n1\tquestion\tArbitrage\tOld question");
    expect(sent.user).toBeUndefined();
    expect((calls[1]!.init!.headers as Record<string, string>).authorization).toBe("Bearer eu_rt_abc");

    expect(extraction.extractor).toEqual({ capabilityId: "extract-exploration-graph", capabilityVersion: "agentaab:exploration-graph", model: "m-1", traceId: "inv_1" });
    expect(extraction.nodes[0]).toMatchObject({
      key: "q",
      anchor: { lineStart: 1, lineEnd: 1 },
      claimAttribution: { origin: "personal", speaker: null, evidence: "Explicit user question" },
    });
    expect(extraction.mergeCandidates).toHaveLength(1);
  });

  it("preserves the exact 5-key legacy request shape when runtime-config does not advertise source_origin", async () => {
    const legacyOutput = {
      domain: "Arbitrage",
      nodes: [
        { key: "q", type: "question", title: "Is the spread real?", body: "", generationType: "ai_extracted", confidence: 0.9, lineStart: 1, lineEnd: 1, frontier: null },
        { key: "g", type: "hypothesis", title: "AI follow-up", body: "", generationType: "ai_generated", confidence: 0.5, lineStart: null, lineEnd: null, frontier: null },
      ],
      edges: [],
      mergeCandidates: [],
    };
    const { calls, fetchImpl } = fakeRuntime({ body: { data: { outputs: legacyOutput } } });
    const extraction = await new AgentaabGraphExtractor(CONFIG, fetchImpl).extract(INPUT);

    expect(calls).toHaveLength(2);
    const sent = JSON.parse(String(calls[1]!.init!.body));
    expect(Object.keys(sent.inputs).sort()).toEqual(["document", "domain_hint", "existing_graph", "source_kind", "source_name"]);
    expect(extraction.nodes[0]?.claimAttribution).toEqual({ origin: "unknown", speaker: null, evidence: null });
    expect(extraction.nodes[1]?.claimAttribution).toEqual({ origin: "ai", speaker: null, evidence: null });
  });

  it("degrades unrecognized optional claimOrigin values to unknown (or ai for ai_generated) without failing import", async () => {
    const unknownClaimOutput = {
      domain: "Arbitrage",
      nodes: [
        {
          key: "e1",
          type: "evidence",
          title: "Spread widens during maintenance",
          body: "",
          generationType: "ai_extracted",
          confidence: 0.9,
          lineStart: 1,
          lineEnd: 1,
          claimOrigin: "third_party",
          claimSpeaker: "Desk note",
          claimEvidence: "Unrecognized enum from model",
          frontier: null,
        },
        {
          key: "g1",
          type: "hypothesis",
          title: "AI follow-up",
          body: "",
          generationType: "ai_generated",
          confidence: 0.5,
          lineStart: null,
          lineEnd: null,
          claimOrigin: "third_party",
          claimSpeaker: 123,
          claimEvidence: null,
          frontier: null,
        },
      ],
      edges: [],
      mergeCandidates: [],
    };
    const { fetchImpl } = fakeRuntime({ body: { data: { outputs: unknownClaimOutput } } }, undefined, {
      parameters: { input_schema: z.toJSONSchema(ExtractionInputSchema) },
    });
    const extraction = await new AgentaabGraphExtractor(CONFIG, fetchImpl).extract(INPUT);

    expect(extraction.nodes[0]).toMatchObject({
      key: "e1",
      anchor: { lineStart: 1, lineEnd: 1 },
      claimAttribution: { origin: "unknown", speaker: "Desk note", evidence: "Unrecognized enum from model" },
    });
    expect(extraction.nodes[1]).toMatchObject({
      key: "g1",
      claimAttribution: { origin: "ai", speaker: null, evidence: null },
    });
  });

  it("sends the guest id with a public token and accepts structured outputs", async () => {
    const { calls, fetchImpl } = fakeRuntime({ body: { data: { outputs: OUTPUT } } });
    await new AgentaabGraphExtractor({ ...CONFIG, runtimeToken: "pk_app_x", guestId: "anon:explorer" }, fetchImpl).extract(INPUT);
    expect(JSON.parse(String(calls[1]!.init!.body)).user).toBe("anon:explorer");
  });

  it("refuses endpoints outside the business and contract mismatches", async () => {
    const escaping = fakeRuntime({ body: {} }, "https://evil.example/steal");
    await expect(new AgentaabGraphExtractor(CONFIG, escaping.fetchImpl).extract(INPUT)).rejects.toMatchObject({ code: "unsafe_runtime_endpoint" });
    expect(escaping.calls).toHaveLength(1);

    const invalid = fakeRuntime({ body: { answer: '{"nodes": "nope"}' } });
    await expect(new AgentaabGraphExtractor(CONFIG, invalid.fetchImpl).extract(INPUT)).rejects.toMatchObject({ code: "report_contract_mismatch" });
  });

  it("surfaces quota errors and rejects non-runtime credentials", async () => {
    const { fetchImpl } = fakeRuntime({ status: 402, body: { code: "payment_required" } });
    await expect(new AgentaabGraphExtractor(CONFIG, fetchImpl).extract(INPUT)).rejects.toMatchObject({ status: 402, code: "payment_required" });
    expect(() => new AgentaabGraphExtractor({ ...CONFIG, runtimeToken: "sk-ant-provider-key" })).toThrow(/app-scoped/);
    expect(() => new AgentaabGraphExtractor({ ...CONFIG, runtimeToken: "pk_app_x" })).toThrow(/GUEST_ID/);
  });

  it("is configured only when a business and runtime token are set", () => {
    expect(agentaabConfigFrom({})).toBeNull();
    expect(agentaabConfigFrom({ AGENTAAB_BUSINESS_SLUG: "exploration-graph", AGENTAAB_RUNTIME_TOKEN: "eu_rt_1" })?.apiUrl).toBe("https://api.agentaab.com/api");
  });
});

describe("redirects", () => {
  it("asks for manual redirects (Workers reject \"error\") and never follows one", async () => {
    const calls: (RequestInit | undefined)[] = [];
    const client = new AgentaabRuntimeClient(CONFIG, async (_url, init) => {
      calls.push(init);
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
    });
    await expect(client.discover("extract-exploration-graph")).rejects.toMatchObject({ code: "unexpected_redirect", status: 502 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe("manual");
  });
});

describe("capability definition", () => {
  // Authoring reference for the agentaab Single Agent; regenerate with UPDATE_CAPABILITY=1 pnpm test.
  it("matches the contract in src/import/extractionContract.ts", () => {
    const definition = extractionCapabilityDefinition();
    const file = join(import.meta.dirname, "..", "capability", "extract-exploration-graph.json");
    const text = JSON.stringify(definition, null, 2) + "\n";
    if (process.env.UPDATE_CAPABILITY) writeFileSync(file, text);
    expect(readFileSync(file, "utf8")).toBe(text);
  });
});

describe("existing_graph contract (#20 §8.3 stub)", () => {
  it("is one id<TAB>type<TAB>domain<TAB>title line per packed node, in selection order", () => {
    const { text, ids } = encodeExistingGraph([
      { id: "a", type: "question", domain: "Arbitrage", title: "First" },
      { id: "b", type: "evidence", domain: "", title: "Second 中文" },
    ]);
    expect(text).toBe("a\tquestion\tArbitrage\tFirst\nb\tevidence\t-\tSecond 中文");
    expect([...ids]).toEqual(["a", "b"]);
  });

  it("is '(empty)' for an empty selection", () => {
    expect(encodeExistingGraph([]).text).toBe("(empty)");
  });

  it("the sent payload carries the packed lines and no 400-node slice", async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ id: `n${i}`, type: "question" as const, title: `Question ${i}`, domain: "D" }));
    const { calls, fetchImpl } = fakeRuntime({ body: { data: { outputs: { domain: "D", nodes: [], edges: [], mergeCandidates: [] } } } });
    await new AgentaabGraphExtractor(CONFIG, fetchImpl).extract({ ...INPUT, existing: many });
    const sent = JSON.parse(String(calls[1]!.init!.body));
    expect(sent.inputs.existing_graph.split("\n")).toHaveLength(450);
  });

  it("rejects a merge candidate whose ID the model was not shown", () => {
    const raw = { ...OUTPUT, extractor: { capabilityId: "x", capabilityVersion: "1" } } as never as Parameters<typeof sanitizeExtraction>[0];
    const node = { key: "q", type: "question", title: "T", body: "", generationType: "ai_extracted", confidence: 1, anchor: null, claimAttribution: null, frontier: null };
    const input = { ...raw, nodes: [node], edges: [], mergeCandidates: [{ key: "q", existingNodeId: "not-sent", likelihood: 0.9, reason: "r" }, { key: "q", existingNodeId: "n1", likelihood: 0.9, reason: "r" }] } as never as Parameters<typeof sanitizeExtraction>[0];
    const sent = encodeExistingGraph([{ id: "n1", type: "question", domain: "D", title: "Old" }]);
    const out = sanitizeExtraction(input, "T", sent.ids);
    expect(out.mergeCandidates.map((m) => m.existingNodeId)).toEqual(["n1"]);
  });
});
