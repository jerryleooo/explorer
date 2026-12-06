# Spec & TD: Source Origin and Claim Attribution (Minimal Vertical Slice)

- **Issue:** [jerryleooo/explorer#3](https://github.com/jerryleooo/explorer/issues/3)
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97)
- **Status:** Design Review (Stage 1)

## 1. Product Boundary & Goal

Per [business#97](https://github.com/jerryleooo/business/issues/97), Explorer preserves **how a user's exploration evolves** across sessions and conflicting sources without collapsing everything they read into their own beliefs, while staying desktop-first, low-noise, SQLite/D1-portable, exportable, and usable with or without AI.

Today, `SourceKind` only records format (`markdown | text | conversation`), and `Authorship` / `GenerationType` / `approvedByHuman` only record who structured or accepted the graph representation. Accepting an AI-extracted node from an analyst report leaves no structured way to tell it apart from an AI-extracted personal hypothesis, and UI labels (`"Your idea · AI extracted"`, `"Imported from your notes"`) actively mislabel external material as the user's own thinking.

**Minimal vertical slice goal:**
1. Classify imported sources as `personal | external | mixed | unknown` (default `unknown`; legacy rows default to `unknown`).
2. Attach claim-level attribution (`claimAttribution`) with exact `SourceAnchor`s across **both** extraction paths (`AgentaabGraphExtractor` via deterministic local contract fixtures and `HeuristicExtractor` structural import) verified against the **same canonical mixed sample** (personal commentary + quoted external claim + quoted AI suggestion + unattributed blockquote + unattributed line → `unknown`).
3. Preserve `claimAttribution` and `SourceAnchor` across proposal acceptance (full and selective) without altering existing `authorship` or `generationType` (while `approvedByHuman` follows its existing `false → true` transition).
4. Surface claim attribution and source origin clearly in the Inspector (`ProvenanceSection`) and `SourcePage` separately from graph authorship and human approval, without redesigning the UI or breaking existing hosted Agentaab compatibility.

## 2. Orthogonal Dimensions

| Dimension | Field(s) | Values | Semantics |
| --- | --- | --- | --- |
| Source format | `Source.kind` | `markdown \| text \| conversation` | Existing format classifier |
| **Source origin (new)** | `Source.origin` | `personal \| external \| mixed \| unknown` | Whose thinking the source document represents; **defaults to `unknown`** |
| **Claim attribution (new)** | `ExplorationNode.claimAttribution` | `{ origin: "personal" \| "external" \| "ai" \| "mixed" \| "unknown", speaker: string \| null, evidence: string \| null }` | Whose perspective/claim this node expresses |
| Graph authorship | `authorship`, `provenance.generationType` | `human \| ai \| mixed`; `human \| ai_extracted \| ai_generated \| ai_transformed \| import \| external_source` | Existing: who produced/structured the graph node |
| Human approval | `approvedByHuman`, `approvedAt` | `boolean`, `string \| null` | Existing: whether the graph change was accepted into the long-term graph |
| Epistemic / exploration state | `status`, `stopNote`, `confidence` | `open \| validated \| rejected \| blocked \| parked \| low_roi \| needs_more_evidence` | Existing exploration status |

**Core invariant:** Accepting a proposal (`acceptProposal`) sets `proposalId = null`, transitions `approvedByHuman` from `false` to `true` with `approvedAt = ts`, and **never mutates** `claimAttribution`, `authorship`, `generationType`, or `provenance.anchor`. Editing node text continues to turn `authorship: "ai"` → `"mixed"` without silently erasing `claimAttribution`.

## 3. Data Model, Persistence & Legacy Compatibility

### 3.1 Domain Types (`src/domain/types.ts`)

```ts
export const SOURCE_ORIGINS = ["personal", "external", "mixed", "unknown"] as const;
export type SourceOrigin = (typeof SOURCE_ORIGINS)[number];

export const CLAIM_ORIGINS = ["personal", "external", "ai", "mixed", "unknown"] as const;
export type ClaimOrigin = (typeof CLAIM_ORIGINS)[number];

export interface ClaimAttribution {
  origin: ClaimOrigin;
  speaker: string | null;
  evidence: string | null;
}
```

- `Source`: add `origin: SourceOrigin`.
- `ExplorationNode`: add `claimAttribution: ClaimAttribution`.
- `Provenance`: add optional `mergedCount?: number` (omitted on unmerged nodes; incremented by `1 + (from.provenance.mergedCount ?? 0)` when `mergeNodes` folds a node into `into`, persisting merge lineage even when both nodes share the same `sourceId`).
- `ExtractedNode`: add `claimAttribution: ClaimAttribution`.
- `Proposal`: add `sourceOrigin: SourceOrigin` (joined from `sources` in `PROPOSAL_SELECT` so proposal review UI can display source origin without extra fetches).
- `NewNode`: optional `claimAttribution?: Partial<ClaimAttribution>` (when omitted on manual `POST /api/nodes`, defaults to `{ origin: "personal", speaker: null, evidence: null }` because the user is directly authoring a node).
- `exploreNextLayer`: locally generated next-layer draft nodes explicitly set `claimAttribution: { origin: "ai", speaker: null, evidence: "Generated by explore-next-layer" }`; when `exploreNextLayer` delegates to an AI extractor, the synthetic brief source uses `origin: "mixed"` and `sanitizeExtraction` enforces that `ai_generated` nodes are never labeled `personal`.

### 3.2 SQLite / D1 Migration (`migrations/0003_source_and_claim_attribution.sql`)

Stays strictly within the portable SQLite/D1 common subset (tested on `node:sqlite` and local Wrangler D1):

```sql
-- Record intellectual origin on sources and claim-level attribution on nodes.
-- Existing records default to 'unknown' so legacy material is never misattributed as personal thinking.
ALTER TABLE sources ADD COLUMN origin TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE nodes ADD COLUMN claim_origin TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE nodes ADD COLUMN claim_speaker TEXT;
ALTER TABLE nodes ADD COLUMN claim_evidence TEXT;
```

**Why explicit columns instead of JSON-only inside `provenance`:**
- Zero-backfill, atomic migration on SQLite and D1; every pre-existing row deterministically reads as `unknown`.
- Keeps claim attribution orthogonal to `provenance` (which tracks extractor/capability/model/anchor) and ready for indexed filtering in follow-up slices.

### 3.3 Legacy Record & API Compatibility

- Existing `sources` rows migrated from `0001`/`0002` read as `origin: "unknown"`.
- Existing `nodes` rows migrated from `0001`/`0002` read as `claimAttribution: { origin: "unknown", speaker: null, evidence: null }`.
- Row mappers (`toSource`, `toNode`) normalize any unexpected/empty DB value to `"unknown"`.
- `POST /api/imports`: `origin` is optional; omitted `origin` defaults to `"unknown"` (never `"personal"`). Any non-enum value throws `ValidationError` → HTTP `400`.
- `GET /api/export`: keeps `version: 1` and additively includes `sources[].origin` and `nodes[].claimAttribution`.

## 4. Extraction Contract & Both Extraction Paths

### 4.1 Canonical Mixed Sample (Shared Across Both Extractors)

Both `AgentaabGraphExtractor` (via deterministic local contract fixtures) and `HeuristicExtractor` are verified against the exact same 7-line mixed document:

```markdown
# HBM Supply Research
Me: Q: Will HBM supply remain constrained through 2027?
> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027
Me: Hypothesis: Hyperscaler capex digestion could cause demand to be overestimated
> Assistant: Opportunity: Track quarterly memory supplier capex guidance vs. GPU shipment revisions
> Evidence: Spot DRAM pricing reportedly softened in early channel checks
Next: Compare HBM3e yield ramp across SK Hynix and Micron
```

Imported with `origin: "mixed"`, this sample exercises every required distinction on one source:

| Line | Raw text role | Expected `claimAttribution.origin` | Expected `speaker` | Expected `anchor` (`lineStart–lineEnd`, exact raw `quote`) |
| --- | --- | --- | --- | --- |
| L2 | Personal question (`Me: Q: ...`) | `personal` | `null` | L2–L2, `Me: Q: Will HBM supply remain constrained through 2027?` |
| L3 | Quoted external claim (`> Analyst (SemiAnalysis): Evidence: ...`) | `external` | `Analyst (SemiAnalysis)` | L3–L3, `> Analyst (SemiAnalysis): Evidence: CoWoS and HBM wafer starts are sold out through Q4 2027` |
| L4 | Personal commentary (`Me: Hypothesis: ...`) | `personal` | `null` | L4–L4, `Me: Hypothesis: Hyperscaler capex digestion could cause demand to be overestimated` |
| L5 | Quoted AI suggestion (`> Assistant: Opportunity: ...`) | `ai` | `Assistant` | L5–L5, `> Assistant: Opportunity: Track quarterly memory supplier capex guidance vs. GPU shipment revisions` |
| L6 | Unattributed blockquote (`> Evidence: ...`) | `unknown` | `null` | L6–L6, `> Evidence: Spot DRAM pricing reportedly softened in early channel checks` |
| L7 | Unattributed non-quoted line (`Next: ...`) in mixed doc | `unknown` | `null` | L7–L7, `Next: Compare HBM3e yield ramp across SK Hynix and Micron` |

(In the updated-contract Agentaab fixture, we additionally verify an unanchored `ai_generated` follow-up node (`lineStart: null`), which must resolve to `claimAttribution.origin = "ai"` and never `"personal"`.)

### 4.2 Structural Importer (`src/import/heuristicExtractor.ts`)

`ExtractionInput.source` gains `origin: SourceOrigin`. `HeuristicExtractor` separates **quote formatting (`>`)** from **explicit speaker attribution**, keeping raw lines intact for `SourceAnchor.quote`:

1. Strip list marker (`- `, `* `, `+ `, `1. `), detect whether the line is a Markdown blockquote (`quoted = /^>\s*/.test(...)`), and strip the leading `> ` for speaker/label parsing.
2. Detect an explicit speaker prefix appearing before the node-type label (or question):
   - **Explicit AI prefix:** `AI:`, `Assistant:`, `ChatGPT:`, `Claude:`, `[AI]` → speaker cue `ai` (capturing `Assistant` / `ChatGPT` / `Claude`, or `null` for generic `AI`).
   - **Explicit External prefix:** `External:`, `External (X):`, `[External: X]`, `Quote:`, `Analyst:`, `Analyst (X):`, `Report:`, `Report (X):`, `Source:`, `Source (X):`, `外部:`, `引用:` → speaker cue `external` (capturing speaker label where present).
   - **Explicit Personal prefix:** `Me:`, `My note:`, `User:`, `Personal:`, `[Personal]`, `我:`, `我的笔记:` → speaker cue `personal` (`speaker = null`).
3. **Deterministic precedence & conflict rules:**
   - **Explicit AI speaker wins over blockquote formatting:** `> Assistant: Opportunity: ...` and `Assistant: Opportunity: ...` both resolve to `origin = "ai"`, `speaker = "Assistant"`, while preserving the exact raw line (including `> `) in `SourceAnchor.quote`.
   - **Explicit External speaker (quoted or unquoted):** resolves to `origin = "external"` with captured `speaker`.
   - **Explicit Personal speaker:**
     - Unquoted (`Me: ...`) → `origin = "personal"`, `speaker = null`.
     - Inside a blockquote (`> Me: ...`) → **conflicting formatting vs. speaker cue → falls back to `origin = "unknown"`** (never guesses).
   - **Unattributed blockquote (`> ...` with NO explicit speaker prefix):** Markdown `>` alone does not prove who spoke.
     - Only when `source.origin === "external"` → `origin = "external"`.
     - When `source.origin` is `"personal"`, `"mixed"`, or `"unknown"` → **`origin = "unknown"`** (preserving exact raw `> ...` quote).
   - **Plain unattributed line (no `>` and no explicit speaker prefix):**
     - `source.origin === "personal"` → `origin = "personal"`.
     - `source.origin === "external"` → `origin = "external"`.
     - `source.origin === "mixed"` or `"unknown"` → **`origin = "unknown"`**.
4. Graph `authorship` remains `"human"` and `generationType` remains `"import"`.

### 4.3 Agentaab Contract & Extractor (`src/import/extractionContract.ts`, `src/import/agentaabExtractor.ts`, `capability/extract-exploration-graph.json`)

- **Do not touch hosted runtime transport or retry completions:** `AgentaabGraphExtractor` keeps the exact `GET runtime-config` → single-shot `POST completion_endpoint` flow, token checks, and unsafe-endpoint checks. No capability publishing, completion retries, or paid remote calls are performed.
- **Request-side legacy compatibility (critical):**
  - The already-published hosted capability's input schema only declares the 5 legacy keys (`document`, `source_name`, `source_kind`, `existing_graph`, `domain_hint`) and may reject unknown input keys.
  - During the existing `GET runtime-config` step, `AgentaabGraphExtractor` inspects `published.input_schema?.properties` (or `published.runtime?.input_schema?.properties`) for `source_origin`:
    - **Advertised (updated capability):** include `source_origin: input.source.origin` in `completion-messages.inputs` alongside the 5 existing keys.
    - **Not advertised (legacy capability or `runtime-config` omits `input_schema`):** send **only the exact 5 legacy keys** in `inputs` (`document`, `source_name`, `source_kind`, `existing_graph`, `domain_hint`). Never add unadvertised keys and never mutate `document` line numbers.
- **Contract definition (`ExtractionInputSchema`, `USER_TEMPLATE`, `INSTRUCTIONS`):**
  - Add `source_origin: z.enum(SOURCE_ORIGINS)` to `ExtractionInputSchema` and `origin="{{source_origin}}"` to `<document ...>` in `USER_TEMPLATE`.
  - Update `INSTRUCTIONS` to explain that `source_origin` is a document-level hint, not proof of every claim; emit `claimOrigin`, `claimSpeaker`, `claimEvidence` per node; distinguish quoted AI suggestions from external quotes; use `"unknown"` whenever attribution cannot be reliably inferred; never label `ai_generated` ideas as `"personal"`.
- **Response-side legacy compatibility (`ExtractionOutputSchema`):**
  - Add optional per-node fields in `ExtractionOutputSchema`:
    - `claimOrigin: z.enum(CLAIM_ORIGINS).optional()`
    - `claimSpeaker: z.string().nullable().optional()`
    - `claimEvidence: z.string().nullable().optional()`
  - When a legacy capability omits these fields, Zod validation still succeeds and `toExtraction` + `sanitizeExtraction` map `ai_extracted` / `ai_transformed` nodes to `claimAttribution.origin = "unknown"` and `ai_generated` nodes to `claimAttribution.origin = "ai"`.
- **Capability snapshot sync:** Regenerate `capability/extract-exploration-graph.json` via `UPDATE_CAPABILITY=1 pnpm test` so the existing contract sync test stays green.

### 4.4 Sanitization Invariants (`src/import/extraction.ts`)

`sanitizeExtraction`:
- Rebuilds every `SourceAnchor` from the real source lines (unchanged).
- Sanitizes `claimAttribution`:
  - Missing or invalid `origin` → `"unknown"`.
  - Trims and bounds `speaker` (max 120 chars, empty → `null`) and `evidence` (max 240 chars, empty → `null`).
  - **AI-generated guard:** If `node.generationType === "ai_generated"`, enforce `claimAttribution.origin = "ai"` whenever it would otherwise be `"personal"` or `"unknown"`, ensuring newly invented AI ideas are never represented as the user's own thinking.

## 5. Scope Boundaries: This Slice vs. Follow-Up

| Area | Included in Slice 1 (This PR) | Deferred to Follow-Up (Slice 2+) |
| --- | --- | --- |
| **Persistence** | `sources.origin`, `nodes.claim_origin`, `nodes.claim_speaker`, `nodes.claim_evidence` (`0003` migration) | Optional source bibliographic fields (`author`, `publisher`, `originalUrl`, `publishedAt`); edge/frontier claim attribution columns |
| **Legacy compatibility** | Existing `sources`/`nodes` default to `unknown`; `POST /api/imports` defaults omitted `origin` to `unknown`; legacy Agentaab request preserves 5-key `inputs` unless `source_origin` is advertised by `runtime-config`, and legacy output omitting `claimOrigin` falls back safely (`unknown` for extracted, `ai` for `ai_generated`) | Historical backfill tools / AI-assisted bulk suggestion |
| **Extraction** | Both `AgentaabGraphExtractor` (deterministic updated + legacy local fixtures) and `HeuristicExtractor` on the same 7-line canonical mixed sample; strict `unknown` fallback; `capability/extract-exploration-graph.json` regenerated | Publishing updated capability to hosted Agentaab; real hosted paid-API verification |
| **Reclassification** | Out of scope for Slice 1 (no `PATCH /api/sources/:id`, no node attribution edit UI/revision payload changes) — keeps Inspector read-only for attribution and keeps Slice 1 vertical & compact | Auditable source & node reclassification API (`PATCH /api/sources/:id`, `PATCH /api/nodes/:id` `claimAttribution`) with revision history |
| **Merge** | **Non-erasure & dual-side recovery in `mergeNodes`** (details below) | Structured multi-attribution array (`claimAttributions[]`) and inline multi-anchor list on a single merged node |
| **Export** | Full additive inclusion of `sources[].origin` and `nodes[].claimAttribution` (plus persisted `events`) in `GET /api/export` (`version: 1`) | Separate stance/endorsement export format |
| **UI / UX** | Compact `Source origin` `<select>` in `ImportPanel` (default `Unspecified (unknown)`); Inspector `ProvenanceSection` displays Perspective, Source origin, and anchor separately from Graph authorship & Approval (with explicit multi-source anchor disambiguation when merged); `SourcePage` header shows source origin; fix misleading `web/labels.ts` strings (`"Your idea · AI extracted"` → `"AI extracted"`, `"Imported from your notes"` → `"Structural import"`); Proposal diff modal subtitle appends claim origin | Batch per-document origin override UI, optional source details drawer, map/search/sidebar attribution filters, subtle canvas node badges/legend |

### 5.1 Merge Attribution & Dual-Anchor Recovery Contract (`mergeNodes`)

When `mergeNodes(fromId, intoId)` folds `from` into `into`:
1. **Source reference & merge-lineage preservation:**
   - `merged.sourceRefs` stores the deduplicated union of `into.sourceRefs`, `from.sourceRefs`, `into.provenance.sourceId`, and `from.provenance.sourceId`.
   - `merged.provenance` preserves `into.provenance` and records `mergedCount = (into.provenance.mergedCount ?? 0) + 1 + (from.provenance.mergedCount ?? 0)` so merged state remains explicitly detectable even when both merged nodes came from the same `sourceId` (where `sourceRefs` deduplicates to length 1).
2. **Attribution non-erasure & quote-mismatch guard:**
   - **Both `unknown`:** stays `unknown`.
   - **Distinct non-`unknown` origins** (e.g. `personal` + `external`, `external` + `ai`): set `origin = "mixed"`, preserve distinct non-null speakers joined by `"; "` (if any), and set `evidence = "Merged distinct attributions; original anchors preserved in event history"`.
   - **Same non-`unknown` origin** (e.g. `external` + `external`): keep `origin`; if both have distinct non-null speakers, join them (`"; "`) and set merged `evidence`; if `into.speaker` is null and `from.speaker` is set while `into` has its own anchor, set `origin = "mixed"` (or note merged speaker in `evidence`) so `from`'s speaker is never falsely attached solely to `into`'s quote.
   - **`into` is `unknown`, `from` is non-`unknown`:**
     - If `into` has **no** source/anchor of its own (`!into.provenance.sourceId && !into.provenance.anchor`): adopt `from.claimAttribution` (no conflicting `into` quote is shown in Inspector).
     - If `into` **has** its own `provenance.sourceId` or `provenance.anchor` (whether from a different source or a different anchor in the same source): set `origin = "mixed"`, `speaker = from.claimAttribution.speaker`, `evidence = "Merged attributed claim into unattributed anchor; original anchors preserved in event history"` — preventing Inspector from pairing `from`'s attribution with `into`'s unattributed quote as if they were the same claim.
   - **`into` is `personal`, `from` is `unknown` with a distinct source or distinct anchor:** set `origin = "mixed"`, `speaker = null`, `evidence = "Merged with unattributed anchor; original anchors preserved in event history"` — preventing unclassified material (including an unattributed line in the same mixed document) from being silently absorbed as purely personal.
3. **Dual-side pre-merge persistence in `session_events`:**
   - Emit `event("merged", "node", fromId, before = from, after = { mergedInto: intoId })` (preserves `from`'s original `claimAttribution`, `provenance.sourceId`, `provenance.anchor.lineStart/lineEnd/quote`).
   - Emit `event("updated", "node", intoId, before = into, after = merged)` (preserves `into`'s original `claimAttribution`, `provenance.sourceId`, `provenance.anchor.lineStart/lineEnd/quote` before merge mutation).
   - Both events persist in `session_events` and are included in `GET /api/events` and `GET /api/export`, so both sides' original attribution, source ID, line range, and quote remain 100% recoverable after reloading persisted state.

## 6. UI Touchpoints (Minimal, No Redesign)

1. **`web/components/ImportPanel.tsx`:** Add one compact `<select aria-label="Source origin">` inside `.import-options` with options:
   - `unknown`: `Unspecified (unknown)` *(default)*
   - `personal`: `My thinking`
   - `external`: `External material`
   - `mixed`: `Mixed (notes + quotes / AI)`
   Passed as `origin` to `api.importSource(...)`.
2. **`web/components/Inspector.tsx` (`ProvenanceSection`):**
   - Look up the node's primary source (`sources.find(s => s.id === p.sourceId)`) from `useStore()`.
   - Display **Perspective** (`My thinking` / `External · <speaker>` / `AI suggestion` / `Mixed` / `Unknown`) + optional attribution note (`claimAttribution.evidence`), **Source origin** (when backed by a source), **Created by** (`You` / `AI ✦` / `You + AI ✦·`), **Generation** (`AI extracted`, `AI generated`, `Structural import`, …), and **Approval** (`Approved by you` / `Pending review`) as clearly separated `<dt>/<dd>` rows.
   - Render the existing `<blockquote>` quote and `Open source · lines X–Y →` link. Trigger merged-anchor disambiguation whenever **`(node.provenance.mergedCount ?? 0) > 0 || node.sourceRefs.length > 1`** (covering both cross-source merges and same-source distinct-anchor merges where `sourceRefs` deduplicates to 1): label the quote block **"Primary source anchor"** with an explicit note (`Merged from N sources · quote shows surviving anchor only; original anchors preserved in event history` when `sourceRefs.length > 1`, or `Merged from M claims in this source · quote shows surviving anchor only; original anchors preserved in event history` when `sourceRefs.length <= 1`), so merged attribution is never misread as coming solely from the surviving quote.
3. **`web/pages/SourcePage.tsx`:** Display `SOURCE_ORIGIN_LABEL[source.origin]` in the existing metadata line (`kind · origin · imported ... · N lines`).
4. **`web/pages/ProposalPage.tsx`:** Show source origin next to source name in toolbar and claim origin in the existing `Review Graph Diff` modal subtitle row (text-only, no new canvas chrome).
5. **`web/labels.ts`:** Add `SOURCE_ORIGIN_LABEL` and `CLAIM_ORIGIN_LABEL`; update `GENERATION_LABEL.ai_extracted` → `"AI extracted"` and `GENERATION_LABEL.import` → `"Structural import"` so external claims are never mislabeled as user ideas.

## 7. Test Plan & Independent Acceptance Pilot Scenarios

Automated test suite (`pnpm typecheck`, `pnpm test`, `pnpm build`) covers:
- Schema migration (`0001` + `0002` seeded legacy rows → apply `0003` → all legacy sources/nodes read as `unknown`).
- API validation (`worker/validation.ts` unit tests for `origin` default `unknown`, valid enum values, and `400` on invalid values).
- Shared 7-line canonical mixed sample fixture tested end-to-end through **both** `HeuristicExtractor` (including quoted AI suggestion, unattributed blockquote, conflicting `> Me:` cue, and `personal`/`external` whole-source inheritance) and `AgentaabGraphExtractor` (both updated-contract fixture and strict legacy 5-key fixture), plus `ai_generated` non-personal guard.
- Proposal acceptance (full and selective `nodeIds`) verifying before/after `authorship`, `generationType`, `approvedByHuman`, `claimAttribution`, and `provenance.anchor`.
- `mergeNodes` non-erasure & dual-side event snapshot recovery (both sides with independent anchors, plus `unknown`-with-anchor target receiving attributed `from`).
- `exportAll` including `sources[].origin`, `nodes[].claimAttribution`, and persisted `events`.
- Capability JSON sync test (`capability/extract-exploration-graph.json`).

### Independent Acceptance Pilot Scenarios (Authorized Isolated Local Environment)

All scenarios run locally against isolated `node:sqlite` / local Wrangler D1 (`pnpm db:migrate:local`) and local Vite/Worker dev server — **zero production access, zero remote D1 migrations, zero hosted Agentaab publishing or paid calls**.

| # | Scenario | How to Exercise | Pass Condition | Evidence to Capture |
| --- | --- | --- | --- | --- |
| **A1** | **Mixed sample — Structural import → Selective & full accept → Inspector** | Start isolated local app (`pnpm db:migrate:local` + local Worker/Vite server). Import the canonical 7-line mixed sample via `structural` mode with `origin: "mixed"`. Verify draft nodes, **selectively accept** a subset (`L2`, `L3`, `L5`) first, verify remaining (`L4`, `L6`, `L7`) stay draft in the open proposal, then accept the remaining nodes, reload, and verify via `GET /api/graph` and Inspector UI. | All 6 extracted nodes match §4.1 (`L2` `personal`, `L3` `external` + speaker `Analyst (SemiAnalysis)`, `L4` `personal`, `L5` `ai` + speaker `Assistant`, `L6` unattributed blockquote `unknown`, `L7` `unknown`) with exact raw `lineStart`/`lineEnd`/`quote` (including `> ` on L3/L5/L6). Before accept: `authorship === "human"`, `generationType === "import"`, `approvedByHuman === false`. After selective + final accept and reload: `authorship` and `generationType` are unchanged, `approvedByHuman` is `true` with `approvedAt`, `claimAttribution` & anchors persist verbatim, and Inspector renders Perspective and Source origin separately from Created by / Generation / Approval. | Vitest output + local HTTP/UI verification output showing selective accept, accepted nodes L2–L7, and Inspector fields |
| **A2** | **Same 7-line canonical mixed sample — Agentaab updated & strict legacy fixtures → Accept** | Run the exact same 7-line canonical mixed sample through `AgentaabGraphExtractor` with two deterministic local `fetch` runtime stubs (no network, no retries): **(i) Updated fixture** where `runtime-config` advertises `source_origin` in `input_schema` and returns L2–L7 claims plus an unanchored `ai_generated` follow-up node; **(ii) Strict legacy fixture** where `runtime-config` omits `input_schema`, the completion stub **rejects any input key outside the legacy 5 keys**, and returns a legacy output omitting `claimOrigin`/`claimSpeaker`/`claimEvidence`. Accept the resulting proposals. | **(i)** Request sends `inputs.source_origin === "mixed"`; all L2–L7 nodes resolve to the exact §4.1 origins/speakers and rebuilt raw source quotes (`L2` `personal`, `L3` `external`, `L4` `personal`, `L5` `ai`, `L6` `unknown`, `L7` `unknown`), and the unanchored `ai_generated` node resolves to `ai` (never `personal`). Before accept: `authorship === "ai"`, `generationType` is `ai_extracted`/`ai_generated`, `approvedByHuman === false`. After accept: `authorship` & `generationType` remain unchanged, `approvedByHuman === true`, and AI-extracted personal (`L4`) vs. external (`L3`) vs. AI (`L5`) claims remain distinct. **(ii)** Request contains **only** the 5 legacy keys (`source_origin` absent), completes in 1 completion call without retry, `ai_extracted` nodes fall back to `claimAttribution.origin === "unknown"`, and `ai_generated` resolves to `ai`. | Vitest run output for `tests/agentaab.test.ts` and `tests/import.test.ts` covering both updated and strict-legacy fixtures |
| **A3** | **Legacy migration + Explicit & unspecified origins + Export** | In an isolated SQLite/D1 database, apply `0001` + `0002`, seed legacy `sources` and `nodes` rows, then apply `0003`. Additionally import three documents: explicit `origin: "personal"`, explicit `origin: "external"`, and omitted `origin` (default). Accept, reload persisted state (`GET /api/sources`, `GET /api/graph`), and call `GET /api/export`. | All migrated legacy sources/nodes read as `unknown` (never `personal`). Omitted-origin import persists as `unknown`. Explicit `personal` and `external` source origins persist across reload. `GET /api/export` includes accurate `sources[].origin` and `nodes[].claimAttribution` for legacy, unspecified, `personal`, and `external` records. | Migration test output + `GET /api/sources` and `GET /api/export` JSON snippets |
| **A4** | **Failure & guard paths — Invalid origin & Dual-anchor merge recovery (cross-source + same-source)** | (1) Call `POST /api/imports` with `origin: "invalid_origin"`. (2) **Cross-source merge:** merge accepted `external` node (`Analyst (SemiAnalysis)`, source `S_ext`, anchor L3) into accepted `personal` node (source `S_per`, anchor L4) via `POST /api/nodes/:id/merge`, reload (`GET /api/graph`, `GET /api/events`, `GET /api/export`). (3) **Same-source distinct-anchor merge:** within the same mixed source `S_mixed`, merge accepted L3 (`external`, speaker `Analyst (SemiAnalysis)`, anchor L3–L3) into accepted L6 (`unknown`, anchor L6–L6), reload persisted state, and inspect the merged node in Inspector UI. | (1) Returns HTTP `400` (`ValidationError`) and persists nothing. (2) Reloaded merged node has `claimAttribution.origin === "mixed"`, `sourceRefs` contains both `S_per` and `S_ext`, `provenance.mergedCount === 1`, and persisted `session_events` recover **both** `from` (`merged` event `before`) and `into` (`updated` event `before`) with each side's original `claimAttribution`, `sourceId`, `lineStart`, `lineEnd`, and `quote`. (3) Reloaded same-source merged node has `sourceRefs` length `1` (`[S_mixed]`), `provenance.mergedCount === 1`, `claimAttribution.origin === "mixed"` with speaker `Analyst (SemiAnalysis)`, both L3 and L6 original attributions and anchors are recoverable from persisted `session_events`, and Inspector renders **"Primary source anchor"** plus the merged-claims note distinguishing the merged attribution from the surviving L6 unattributed quote. | HTTP `400` output + reloaded graph/events/export and Inspector verification for both cross-source and same-source distinct-anchor merges |

## 8. Explicit Non-Goals & Authorization Limits

- **No production deployment or remote D1 migration** (`pnpm deploy` / `pnpm db:migrate:remote` not authorized).
- **No publishing of `capability/extract-exploration-graph.json` to hosted Agentaab** and **no paid/live LLM calls**; real hosted Agentaab verification is explicitly deferred until authorized.
- **No redesign of canvas layout, sidebar architecture, or visual theme**, and no unrelated changes outside Explorer.
