import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { releaseSlot } from "../src/agentTools/binding";
import { TOOL_NAMES } from "../src/agentTools/catalog";
import {
  CONTEXT_PACKET_MAX_TEXT_CHARS,
  encodeContextPacket,
  estimateTokens,
  packContext,
} from "../src/retrieval/pack";
import type { RetrievedEdge, RetrievedNode } from "../src/retrieval/types";

function makeNode(id: string, body: string, score = 10): RetrievedNode {
  return {
    id,
    type: "hypothesis",
    title: `Title ${id}`,
    body,
    status: "open",
    stopNote: null,
    confidence: 0.8,
    domain: "test",
    claim: { origin: "personal", speaker: null, evidence: null, basis: "human" },
    generation: { authorship: "human", generationType: "human", approvedByHuman: true },
    frontier: null,
    evidence: [],
    trust: { untrusted: false, reasons: [] },
    reasons: [],
    score,
  };
}

function makeEdge(id: string, sourceId: string, targetId: string): RetrievedEdge {
  return {
    id,
    sourceId,
    targetId,
    type: "supports",
    generation: { authorship: "human", generationType: "human", approvedByHuman: true },
    trust: { untrusted: false, reasons: [] },
  };
}

describe("D1: releaseSlot matches Agentaab RunToolBindingReleaseSlotV1 (#1479)", () => {
  it("emits allowed_tools, limits, and optional edge_credential_ref", () => {
    const slot = releaseSlot("https://explorer.example/path", "mcp_streamable_http", TOOL_NAMES, {
      required: true,
      edgeCredentialRef: "WORKSPACE_CONNECTION_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      limits: { max_parallel_calls: 4 },
    });
    expect(slot).not.toHaveProperty("tools");
    expect(slot.binding_id).toBe("explorer_graph_read");
    expect(slot.tool_source).toBe("https://explorer.example/mcp");
    expect(slot.expected_audience).toBe("explorer-tools/v1");
    expect(slot.required).toBe(true);
    expect(slot.edge_credential_ref).toBe("WORKSPACE_CONNECTION_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(slot.limits).toEqual({
      max_calls: 50,
      max_response_bytes_total: 2 * 1024 * 1024,
      max_call_ms: 2_000,
      max_parallel_calls: 4,
    });
    expect(slot.allowed_tools).toHaveLength(TOOL_NAMES.length);
    for (const t of slot.allowed_tools) {
      expect(t).toMatchObject({
        effect: "read_only",
        parallel_safe: true,
      });
      expect(t).not.toHaveProperty("read_only");
      expect(t.input_schema).toMatchObject({ type: "object" });
    }
  });

  it.each(["binding.explicit.json", "binding.prebound.json"])(
    "%s release_slots conform to v1 slot shape",
    (file) => {
      const fixture = JSON.parse(
        readFileSync(join(import.meta.dirname, "..", "capability", "fixtures", "run-tool-binding.v1", file), "utf8"),
      );
      for (const transport of ["mcp_streamable_http", "rest_v1"] as const) {
        const slot = fixture.release_slots[transport];
        expect(slot.tools).toBeUndefined();
        expect(Array.isArray(slot.allowed_tools)).toBe(true);
        expect(slot.allowed_tools.length).toBeGreaterThan(0);
        for (const t of slot.allowed_tools) {
          expect(t.effect).toBe("read_only");
          expect(t.parallel_safe).toBe(true);
          expect(typeof t.input_schema).toBe("object");
        }
        expect(slot.limits).toEqual({
          max_calls: 50,
          max_response_bytes_total: 2097152,
          max_call_ms: 2000,
          max_parallel_calls: 1,
        });
      }
    },
  );
});

describe("D5: packContext and encodeContextPacket enforce <=2000 chars and token budget", () => {
  it("packContext enforces budget.maxTokens", () => {
    const nodes = [
      makeNode("n1", "a".repeat(200), 100),
      makeNode("n2", "b".repeat(400), 50),
      makeNode("n3", "c".repeat(400), 10),
    ];
    const pack = packContext(nodes, [], new Set(["n1"]), { maxChars: 60_000, maxTokens: 160 });
    expect(pack.estimatedTokens).toBeLessThanOrEqual(160);
    expect(pack.truncated).toBe(true);
    expect(pack.omittedCount).toBeGreaterThan(0);
  });

  it("encodeContextPacket clamps text to <=2000 chars even when body is 4000 chars", () => {
    const node = makeNode("n1", "x".repeat(4_000), 100);
    const packet = encodeContextPacket([node], [], {
      packetId: "pkt_1",
      revision: { seq: 1, revisionId: "rev_1" },
      maxTextChars: 4_000,
    });
    expect(packet.schema_version).toBe("agentaab.context-packet.v1");
    expect(packet.items).toHaveLength(1);
    expect(packet.items[0]!.text!.length).toBe(CONTEXT_PACKET_MAX_TEXT_CHARS);
    expect(packet.completeness).toBe("partial");
    expect(packet.omitted).toContainEqual({ category: "truncated_text", count: 1 });
  });

  it("encodeContextPacket truncates and omits items to fit maxTokens and records omitted", () => {
    const nodes = [
      makeNode("n1", "word ".repeat(300), 100),
      makeNode("n2", "word ".repeat(300), 50),
      makeNode("n3", "word ".repeat(300), 10),
    ];
    const edges = [makeEdge("e1", "n1", "n2"), makeEdge("e2", "n1", "n3")];
    const packet = encodeContextPacket(nodes, edges, {
      packetId: "pkt_tok",
      revision: { seq: 2, revisionId: "rev_2" },
      seedIds: new Set(["n1"]),
      maxTokens: 120,
    });
    expect(packet.completeness).toBe("partial");
    expect(packet.omitted.length).toBeGreaterThan(0);
    const totalTokens = packet.items.reduce(
      (sum, it) => sum + (it.text ? estimateTokens(it.text) : 0) + (it.fields ? estimateTokens(JSON.stringify(it.fields)) : 0),
      0,
    );
    expect(totalTokens).toBeLessThanOrEqual(120);
    for (const it of packet.items) {
      if (it.text !== undefined) {
        expect(it.text.length).toBeGreaterThan(0);
        expect(it.text.length).toBeLessThanOrEqual(2000);
      }
    }
  });

  it("encodeContextPacket reports complete with empty omitted when everything fits", () => {
    const nodes = [makeNode("n1", "short body", 10)];
    const packet = encodeContextPacket(nodes, [], {
      packetId: "pkt_ok",
      revision: { seq: 3, revisionId: "rev_3" },
    });
    expect(packet.completeness).toBe("complete");
    expect(packet.omitted).toEqual([]);
    expect(packet.items).toHaveLength(1);
  });

  it("encodeContextPacket terminates cleanly when token truncation lands on a UTF-16 surrogate pair", () => {
    const node: RetrievedNode = {
      ...makeNode("n_surrogate", "", 100),
      title: `abc😀${"x".repeat(40)}`,
    };
    const p21 = encodeContextPacket([node], [], {
      packetId: "pkt_surr_21",
      revision: { seq: 4, revisionId: "rev_4" },
      maxTokens: 21,
    });
    expect(p21.completeness).toBe("partial");

    const p22 = encodeContextPacket([node], [], {
      packetId: "pkt_surr_22",
      revision: { seq: 4, revisionId: "rev_4" },
      maxTokens: 22,
    });
    expect(p22.completeness).toBe("partial");
    expect(p22.omitted).toContainEqual({ category: "truncated_text", count: 1 });
    expect(p22.items).toHaveLength(1);
    const text = p22.items[0]!.text!;
    expect(text).toBe("abc");
    const last = text.charCodeAt(text.length - 1);
    expect(last < 0xd800 || last > 0xdbff).toBe(true);
  });
});
