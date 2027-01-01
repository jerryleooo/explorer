# Explorer — Exploration Graph

Phase 0/1 prototype for [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97):
**drop in what you've explored → get back a reasoning map → adjust it → merge it into a long-term graph → continue from the frontier.**

## What's here

- **Import first.** Drop Markdown / text files or paste notes and AI conversations. An extractor turns the source into a
  *Proposed Graph* (questions, hypotheses, evidence, experiments, findings, opportunities, typed edges, frontiers).
- **Add a document to a node.** "Add document" (node panel or right-click menu) expands a file or pasted text into nodes
  under that node, in its domain. Like any import it is a draft until you accept it (`POST /api/imports` with `attachToNodeId`).
  Files attached in the conversation panel while a node is its context expand under that node too; typed text does not.
- **AI proposes, humans decide.** Proposals are drafts (dashed) until you review them: retype, edit, delete, reconnect
  (drag between nodes), add branches, merge duplicates, then **Accept graph**. Nothing touches the long-term graph before that.
- **Whose perspective.** Each source has an origin, set per file when you import several at once. The map sidebar can
  filter to *My thinking*, *External perspectives*, *AI suggestions* or *Mixed / unknown*; search follows the filter,
  which lives in the URL (`?perspective=external,ai`) and only changes what you see.
  Wrong attribution is correctable and audited: **Correct** in the node inspector changes a node's perspective (the
  original extraction stays visible as "Originally extracted as"), and **Edit source details** on a source page sets its
  origin, author, publisher, link and date, optionally re-deriving only the nodes that merely inherited the source's
  origin. An AI-generated claim can never be relabelled as your own thinking.
- **Source anchors.** Every extracted node cites line ranges; anchors are rebuilt from the real source text, so they can't
  point at text that isn't there. "Open source" jumps to the highlighted lines.
- **Authorship ≠ approval ≠ provenance.** Nodes, edges and frontiers store `authorship` (human / ai / mixed),
  `generationType` (human, ai_extracted, ai_generated, ai_transformed, import, external_source), capability / model / trace,
  and approval separately. Accepting AI content never turns it into human content; a human rewriting AI text makes it
  `mixed`. Every node keeps a revision chain recording who changed what. UI marks: `✦` AI, `✦·` mixed.
- **Multi-document merge.** New nodes similar to existing ones (the capability's judgement plus a lexical matcher that handles
  Chinese) show up as "Possible merge" — Merge re-points the new node's edges onto the existing node.
- **Frontier home.** "Continue exploring" card (last explored, why it stopped, next step), other frontiers grouped by
  domain with filter/sort, and a zoomed-out list of explorations.
- **Focused graph.** Local neighbourhood around a node (ancestors/descendants to a depth), expand/collapse with
  "+N nodes" summaries, breadcrumbs, semantic zoom (zoomed out shows titles only), keyboard shortcuts
  (`N` add branch, `F` frontier, `↵` focus, `⌫` delete, `[`/`]` depth, `/` search).
- **Sessions & history.** Optional exploration sessions; every mutation goes to an append-only event log.
- **Map layout store.** Positions, pins and card envelopes live in `map_placements` (migration `0005`), separate from
  knowledge: `GET /api/layout` (paged obstacle snapshot + token), `PATCH /api/layout` (guarded incremental / Tidy batch),
  `PATCH /api/nodes/:id/layout` (drag, pin, unpin). Layout writes never create a graph revision. After running an older
  build against a migrated database, run `scripts/reconcile-map-placements.sql` before writing layout again.
- **Shared projection & Compact List.** `GET /api/workspaces/:workspaceId/projection` is the renderer-neutral read model
  (`src/projection/`): `scope=overview|neighborhood|detail|changes` at an accepted `revision` (or `head`), optionally over a
  #6 comparison (`compare=last_seen|rev:A..B|input:ID`, `mode=before|diff|after`, `layer`, `part`). Responses are capped
  (120 entities/groups, 240 edges, 100 changes, 20 evidence excerpts), ordered deterministically and continued with opaque
  cursors bound to workspace, scope, filters and the resolved revision; a pending view that moved is `409 STALE_PROJECTION`.
  Reads never write. `/list` is the Compact List over it: keyboard tree, typed links, evidence, change list, a review panel
  (decisions carry `expectedReviewSeq`) and the manual editing commands (edit, delete and merge send the node's
  `updatedAt` as `expectedUpdatedAt`, retype sends `expectedType`; a stale one is `409 STALE_ENTITY` and writes nothing).
  Until history exists the projection serves the live graph as revision 0 and never initializes it. `tests/projectionImports.test.ts` pins the
  dependency direction (domain/diff/import/storage never reach projection, layout, React Flow, Dagre or the UI).
- **Export.** `GET /api/export` returns the whole graph with sources, revisions, sessions and events as JSON.

## Extractors

| Extractor | When | Authorship |
| --- | --- | --- |
| `extract-exploration-graph` via agentaab (`src/import/agentaabExtractor.ts`) | `AGENTAAB_BUSINESS_SLUG` + `AGENTAAB_RUNTIME_TOKEN` are set | AI, per-node `generationType` |
| `structural-import` (`src/import/heuristicExtractor.ts`) | agentaab not configured, or toggled off | human (`import`) — picks up `Q:` / `Hypothesis:` / `Evidence:` / `Conclusion:` / `Next:` lines (also `问题：` `假设：` `结论：` `下一步：` …) and questions, nested by headings and indentation |

AI runs only through [agentaab](../agentaab): Explorer holds no model-provider SDK or key. Model choice, provider
credentials, cost accounting, quotas and run traces live in the agentaab Agent Business; Explorer calls its runtime
(`GET /app/{slug}/runtime-config`, then `POST` the published completion endpoint with an app-scoped `pk_app_` / `eu_rt_`
token) and validates the structured result against the contract. The invocation id and reported model are stored in
each node's provenance.

The capability's instructions, user template and input/output schemas live in `src/import/extractionContract.ts`;
`capability/extract-exploration-graph.json` is the generated Single Agent definition to publish in agentaab
(regenerate with `UPDATE_CAPABILITY=1 pnpm test`; a test keeps the two in sync). Pick the model in agentaab.

## Architecture

```
web/            React + React Flow UI (desktop-first)
worker/         Cloudflare Worker (Hono) — the only code that sees Workers/D1 bindings
src/domain/     types, GraphRepository port, pure graph/frontier logic
src/import/     extraction port + contract, agentaab and structural extractors, sanitising, merge matching
capability/     generated agentaab Single Agent definition for extract-exploration-graph
src/storage/    SqlGraphRepository over a tiny SqlDatabase port + D1 adapter; sqlConversationRepository for conversation turns
src/conversation/  conversation turns (docs/spec-conversation-map-ingestion.md): admission, structural producer, normalization
src/layout/     pure, deterministic map layout (docs/spec-natural-exploration-map.md); not wired to the canvas yet
prototypes/     layout candidate comparison page, run by `pnpm exec playwright test`
migrations/     plain SQLite-subset schema (D1 now, local SQLite for a future Tauri app)
```

Tests run the same repository against Node's built-in SQLite (`tests/nodeSqlite.ts`), which keeps the schema portable.

## Try it

New here? [`docs/getting-started.md`](docs/getting-started.md) walks through the first map and a second related source. `pnpm demo` opens a separate, banner-marked sample workspace on its own local database.

## Develop

```bash
pnpm install
pnpm db:migrate:local
pnpm dev            # http://localhost:5173 — runs worker/dev.ts (a fixed local identity instead of Cloudflare Access)
pnpm test
pnpm typecheck
node scripts/smoke-conversation.mjs http://localhost:5173   # structural conversation smoke, against `pnpm dev`
pnpm exec playwright test -c playwright.app.config.ts   # real app (dev entry) on a fresh local D1, incl. the conversation panel
```

Implementation status, the migration reverse script and what is blocked: `docs/conversation-ingestion-status.md`.

`pnpm dev` points the Cloudflare plugin at `wrangler.dev.jsonc` (entry `worker/dev.ts`). `wrangler deploy` and
`pnpm build` use `wrangler.jsonc` (entry `worker/index.ts`), which **always** verifies the Cloudflare Access assertion
and answers `503 AUTH_NOT_CONFIGURED` when it is not configured. Never deploy with `wrangler.dev.jsonc`.

### Graph-aware context retrieval (#20)

Import, explore-next and `POST /api/graph/{search,context,nodes,neighborhood,evidence}` read a bounded, revision-pinned
slice of the accepted graph through `src/retrieval/` (design: `docs/spec-graph-context-retrieval.md`). The lexical index
is derived data in `graph_search_*` tables (migration `0009`) and is kept current by the write paths.

```bash
pnpm search:rebuild:local              # build/refresh the index of the local wrangler D1, with no step limit
pnpm accept:retrieval [--driver node|d1shim|local-d1]   # spec §13.3 scenarios S1–S4 (+ exact bytes); artifacts/accept-retrieval/<driver>/
pnpm bench:retrieval [--driver …] [--runs 30]           # first-400 baseline vs bounded retrieval; artifacts/bench-retrieval/<driver>.json
pnpm gen:expectations                  # regenerates tests/fixtures/retrieval/expectations.v1.json from the seeded fixture
```

`local-d1` starts `wrangler dev --local` (the dev entry, fixed local identity) on a throw-away state directory; it never
touches a Cloudflare account, resource or remote database.

To enable AI extraction locally, put the agentaab runtime settings in `.dev.vars` (git-ignored):

```
AGENTAAB_API_URL=https://api.agentaab.com/api
AGENTAAB_BUSINESS_SLUG=<business serving extract-exploration-graph>
AGENTAAB_RUNTIME_TOKEN=<eu_rt_… or pk_app_… — never a creator token or provider key>
AGENTAAB_GUEST_ID=<anon:… , only with a pk_app_ token>
```

## Deploy (Cloudflare Workers + Static Assets + D1)

```bash
wrangler d1 create explorer          # copy the id into wrangler.jsonc
pnpm db:migrate:remote
wrangler secret put AGENTAAB_BUSINESS_SLUG
wrangler secret put AGENTAAB_RUNTIME_TOKEN
pnpm deploy
```

The Worker verifies the `Cf-Access-Jwt-Assertion` header on every `/api/*` request and fails closed. Set these as
Worker configuration (not in the repo):

```
ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com
ACCESS_AUD=<the Access application audience tag>
ACCESS_ALLOWED_EMAIL=<the single identity allowed to use the Worker>
```

Put the whole hostname behind a Cloudflare Access application whose policy allows only that identity, and disable
`workers.dev` and preview URLs for the Worker (they carry no assertion and are refused with `401`).

## Not yet

PDF / web page import, R2 attachments, semantic (embedding) search, reopen suggestions from new evidence,
paragraph-level provenance, restoring a prior revision from the UI, the Tauri desktop app.

**Undo / revert is not implemented.** Revision history is append-only and can be read and compared, but there is no
command that reverses a revision. When added (deferred, P1), a revert will be a new compensating revision that is
checked for conflicts with later changes; it will never rewrite or delete history.
