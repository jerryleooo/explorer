# Spec & TD: Git Interoperability Extension — Portable Knowledge History, Backup and Reviewed External Changes

- **Issue:** [jerryleooo/explorer#18](https://github.com/jerryleooo/explorer/issues/18) (P2, body confirmed 2026-12-08)
- **Depends on (designs):** [`docs/spec-open-graph-format.md`](./spec-open-graph-format.md) (#16: EGF Snapshot/Patch/Archive, deterministic serialization, restore, reviewed import, Access auth §13), [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (#6: revisions, change rows, patch/commit). Optional: [`docs/spec-graph-dsl.md`](./spec-graph-dsl.md) (#17, merged) for DSL renderings and `.egdl` patches. All three designs are merged on `main`; the #6 implementation is merged (PR #14, `15e073e`).
- **Related:** #7 (review UI), #8 (layout is view state), #9 (conversations are archived by #16)
- **Status:** Design Review (Stage 1)

## 1. Product Boundary & Goal

Developers and agents want Explorer knowledge in Git: readable files, a commit history they can browse, an off-site backup, and a way to propose edits from their editor. Explorer's own revision engine (#6) and SQLite/D1 stay **the single authority**. Git is an **optional, replaceable adapter** built entirely on #16:

- **Out:** a deterministic **mirror** of accepted knowledge into a Git repository, one Git commit per native revision (or per explicit export), with the native revision identity in every commit.
- **In (later phase):** edits made in the repository are turned into a #16 artifact, imported as a #6 **draft proposal** against the recorded export base, and reviewed in #7. Git never writes Explorer state directly.

**Binding decisions:** no dual authority; Git is never required for core operation; a failed Git write or push never changes or rolls back accepted knowledge and is never reported as a successful backup; no automatic overwrite, forced push, silent merge or deletion-by-omission; Git author fields grant no authority; revert is a native compensating #6 commit; no hooks or repository code is ever executed; no default publication.

## 2. Core Concepts

| Concept | Definition |
| --- | --- |
| **Mirror repository** | A Git repository the user explicitly chose (local path; optionally a remote they configured in that repository) |
| **Mirror branch** | The branch Explorer writes (default `explorer/mirror`). Only the exporter commits to it |
| **Mirror layout** | Deterministic file tree describing one accepted revision (§3) |
| **Checkpoint** | The native revision a mirror commit represents, recorded as Git commit **trailers** (`Explorer-Namespace`, `Explorer-Revision-Seq`, `Explorer-Revision-Id`, `Explorer-Layout-Version`). The branch's trailers are the source of truth for "what has been mirrored" |
| **Export base** | For external edits: the mirror commit (and its checkpoint revision) the edited files were derived from |
| **External proposal** | A #6 draft proposal created from repository changes via #16 reviewed import |

**Invariants**

- **G1 – Native authority.** Explorer state changes only through #6 commands. Export reads; import creates a draft; only #6 decisions commit.
- **G2 – Git failure is isolated.** No Git operation is inside, or can roll back, a knowledge write. Mirror status is derived from Git trailers and reported honestly (committed locally / pushed / failed with reason).
- **G3 – Idempotent mirror.** Mirroring revision `r` twice produces no second commit. Re-exporting an unchanged revision creates no commit.
- **G4 – Deterministic bytes.** The tree for revision `r` is a pure function `buildTree(r)` of the state at `r` as defined in §3.1 (+ declared options); timestamps of the export run never appear in files. Per-revision and snapshot mode both write `buildTree(r)`, so they cannot drift.
- **G5 – No authority from Git.** Commit authors, signatures, branch names, file metadata, trailers in user commits or claimed approvals never mark anything approved or human-authored.
- **G6 – Nothing executes.** No hooks, filters, fsmonitor, submodule recursion, LFS fetch, credential prompts initiated by Explorer, or symlink following.

## 3. Mirror Layout (`layoutVersion 1`)

```
.explorer/mirror.json                    # EGF envelope-style manifest: namespace, layoutVersion, checkpoint RevisionRef, features, contentDigest — a pure function of r (no export-mode data)
graph/nodes/<id>.json                    # one file per accepted node: #16 NodeRecord (knowledge profile), canonical pretty JSON
graph/edges/<id>.json                    # one file per accepted edge (parallel edges = separate files)
graph/frontiers/<nodeId>.json
graph/anchors/<id>.json
sources/<id>.json                        # #16 SourceRecord metadata (origin, kind, name, contentHash)
sources/content/<sha256-hex>.txt         # exact source text, deduplicated by hash only (identity stays in sources/<id>.json)
history/revisions/<seq zero-padded 9>.json   # one file per native revision: #6 revision metadata + its change rows (before/after)
README.md                                # generated, explains the layout and that edits become reviewed proposals
views/graph.egdl                         # optional, derived (#17 `readable`), regenerated each export, never imported
```

- **Stable filenames** are entity IDs (validated against the #16 ID syntax, so they are safe path segments). Domain or title changes never rename files, so Git shows them as content edits.
- **Canonical content:** #16 pretty canonical JSON (§4.3 of #16), sorted keys, trailing newline. No layout (`x/y`) in `graph/` files — #6 updates layout in place without change rows, so it is not a function of `r`. `--with-layout` writes a separate derived `views/layout.json` with the layout **at export time** (historical-hint semantics, #16 §4.2.1); it is outside `buildTree(r)`, never imported, and not part of the determinism/equality checks. It is written only into a commit that is created anyway for a new revision, so a layout-only change never creates a commit (G3).
- `history/revisions/*.json` makes native history **browsable only**; a knowledge mirror never restores native history (§4.4). Only a lossless backup (§4.5) restores history. Each history file is written once and never changes.
- **Knowledge mirror only.** The mirror branch is the `knowledge` profile plus revision history; `mirror.json` lists what is excluded (drafts, review log, conversations, placements, legacy audit) as `unavailable`. Lossless backup is a **separate mode on a separate branch** (§4.5), because the #16 Archive is a single read of the current workspace, takes no revision, and drafts, review log, conversations and layout change without moving head; it can therefore never be embedded in, or checkpointed by, a per-revision tree.
- Secrets are never in the database, so never in the mirror (#16 §5.4). Excluded tables of #16 stay excluded.

### 3.1 State at revision `r` (`buildTree(r)`)

- **Graph files:** `graphAt(r)` and the anchors at `r` (#6 replay, exactly what #16 §5.1 step 2 exports for a past revision). Only fields reconstructable by that replay are written; fields #6 updates in place without change rows (e.g. `frontier.lastExploredAt`, layout) are omitted from `graph/` files. The omitted-field list is generated from the #16 schemas and asserted by a coverage test.
- **Sources:** `sources/<id>.json` exists at `r` iff the source is referenced at `r` — by a node's `sourceRefs` or `provenance.sourceId` in `graphAt(r)`, or by an anchor at `r` (the same "referenced" set #16 §5.1 collects). Source rows are immutable; their **metadata at `r`** is the row's initial metadata with every `source_metadata_changes` entry whose `head_at_write < r` applied in `seq` order (`head_at_write` is the head read before the correction batch; a correction that also wrote a manual revision has `graph_revision_seq = head_at_write + 1 ≤ r`). A correction made while head is `h` therefore first appears in the tree of revision `h + 1`, and `buildTree(r)` never changes after `r` exists. `sources/content/<hash>.txt` exists iff some source present at `r` has that hash.
- **History:** `history/revisions/<s>.json` for every `1 ≤ s ≤ r`, regardless of when the mirror started, so `buildTree(r)` stays a pure function of `r`. The #6 baseline (`seq 0`) has no history file; the first checkpoint's tree simply contains the history files up to its `r`.
- **Per-commit file changes** therefore are: files of entities touched by `r`'s change rows; source files that become (un)referenced at `r` or whose metadata changed (entries with `head_at_write = r − 1`); content files following them; and `history/revisions/r.json`.

### 3.2 Filenames on case-insensitive and Windows filesystems

#16 IDs are case-sensitive `[A-Za-z0-9._:-]`. Entity files are named by an **escaped** form of the ID that is injective and safe on case-insensitive filesystems (macOS/Windows defaults) and on Windows: each uppercase letter `X` → `^x`, `:` → `^3a`, `^` never appears in IDs; names ending in `.` or equal to a Windows reserved name (`CON`, `NUL`, …, case-insensitive) get a `^_` suffix. The file content carries the real ID; `propose` maps names back with the inverse function and rejects names that are not in its image (`UNEXPECTED_PATH`). **Length bound:** if the escaped name plus its extension exceeds 200 bytes (a 128-character uppercase ID escapes to 256 bytes), the file is named `~<first 40 hex of sha256(id)>` plus the extension instead; `~` never appears in IDs or escaped names, so both forms stay disjoint. For every file, `propose` reads the ID from the content and requires `name == fileName(id)` (inverse lookup through the content, not the name), otherwise `UNEXPECTED_PATH`. Reserved-name handling applies to the part before the extension (`con.json` → `con^_.json`). Because the mapping is injective onto lowercase-only names (hash collisions aside, which the defensive check below also catches), no two IDs collide; a defensive check still stops export with `MIRROR_PATH_COLLISION` if two paths in one tree compare equal case-folded.

## 4. One-Way Export (phase 1)

### 4.1 Where it runs

Workers cannot run Git, and Explorer must not hold Git credentials. Mirroring therefore runs in the **local CLI** (`scripts/egf.ts`, #16 §7.6) on the user's machine:

- **Local database:** `egf git export --db <sqlite file> --repo <path>`.
- **Production (later):** `egf git export --remote https://<explorer host> --access-token-file <file> --repo <path>` reads `GET /api/interchange/snapshot?revision=…` and `GET /api/revisions…` through Jerry's own Cloudflare Access identity (#16 §13.1: `cloudflared access login`, single HTTPS origin, no cross-origin redirects, token never stored or logged). This is within "only Jerry" and needs no new credential.
- **Unattended/scheduled mirroring** of production (cron, CI) is **not offered**: Jerry decided (#16 §13.2) that production gets no machine access — Access service tokens are used only for tool paths in an isolated test environment. Mirroring production is always an interactive run under Jerry's own login.

### 4.2 Algorithm

1. Open the repository with safe settings (§6). **All writes are plumbing only** — `git hash-object -w --no-filters --stdin`, `git mktree`, `git commit-tree`, `git update-ref` with the expected old value (or the library equivalents). No checkout, no `git add`, no worktree, so `.gitattributes` filters and the user's checkout are never involved.
2. Read the mirror branch tip; parse its trailers → last checkpoint `c` (namespace, seq, revisionId). If the namespace differs → stop (`MIRROR_NAMESPACE_MISMATCH`). If `graphAt` reports a different `revisionId` for `c.seq` → stop (`MIRROR_DIVERGED`: the database is not the one this mirror came from).
3. Read head `h`. If `h == c.seq` → nothing to do (G3).
4. **Per-revision mode** (default): for each `r` in `(c.seq, h]`, write `buildTree(r)` (§3.1). The implementation may build it incrementally from the previous tree using `r`'s change rows and source metadata entries, but the result must be byte-identical to a full `buildTree(r)` (asserted in AC1). Entities that left the accepted graph at `r` lose their files (the native revision recorded the removal; this is not deletion-by-omission). Commit with:
   - message `explorer: rev <r> (<kind>) <summary>` and the trailers;
   - author/committer `Explorer Mirror <mirror@explorer.invalid>` and dates = the revision's `createdAt`, so the same database exported into two empty repositories produces **identical commit SHAs** (deterministic).
   - A revision whose net file changes are empty (e.g. coalesced no-op) still gets its `history/revisions/r.json`, so every revision maps to exactly one commit.
5. **Snapshot mode** (`--squash` or explicit `--revision r`): write `buildTree(r)` and one commit with trailers for `r`. `buildTree(r)` includes `history/revisions/s.json` for **every** skipped `s`, so after `--squash` each revision still has its history file, but not its own commit. How a checkpoint was produced is **export-mode metadata, kept out of the tree**: the squash commit carries a trailer `Explorer-Squashed: <a+1>..<r>`, and `egf git status` derives the squashed ranges from trailers; `mirror.json` holds nothing mode-dependent, so the squash tree for `r` is byte-identical to the per-revision tree for `r`. "One commit per revision" holds only outside squashed ranges. Allowed only forward (`r > c.seq`); explicit export of an older revision goes to a **separate branch** `explorer/at-r<r>` so the mirror branch stays monotonic.
6. Optional `--push`: `git push <remote> explorer/mirror` **without force**, to the one remote the user names explicitly (a configured remote name or a path/URL on the command line). This is the only Git command run with `protocol.file.allow=user` instead of `never` (§6), so a local bare remote works while submodule or other implicit `file://` transports stay blocked. Non-fast-forward → stop with `REMOTE_DIVERGED` and the commands to inspect; nothing is rewritten.

### 4.3 Failure, retry, reconcile

- Crash between writing objects and updating the branch ref → orphaned objects only; next run starts from the branch trailers again.
- Crash after the ref update → next run sees the new checkpoint; nothing is committed twice.
- Git error mid-range → branch stays at the last successful revision; the CLI prints `mirrored through rev N of H; failed at rev N+1: <reason>` and exits non-zero. Explorer data is untouched (G2).
- Push failure → `committed locally through rev H; push failed: <reason>`; `egf git status` shows local vs remote checkpoint. The mirror is reported as "pushed through rev H" only when the remote `explorer/mirror` trailers equal head. The mirror never claims to be a backup; whether a backup is current is decided only by the §4.5 manifest-digest rule.
- Remote ahead with unknown commits (someone else pushed) → `REMOTE_DIVERGED`; the user resolves in Git; Explorer never merges or rebases the mirror branch.

### 4.4 Restore from Git

- **Native history and full state** are restored only from a lossless backup: `egf restore <repo>@explorer/backup --db …` reads `archive/` at that commit and runs #16 §6 (verified, atomic, empty workspace only).
- **Knowledge mirror** → `egf import` of the tree as an EGF Snapshot into a workspace → #16 reviewed import. This restores no history (none is fabricated); `history/revisions` is reference only. The restore guide in `README.md` explains both and their limits.

### 4.5 Lossless backup (separate mode)

`egf git backup --db <file> | --remote <url> --repo <path> [--push]` writes branch `explorer/backup`, independent of `explorer/mirror`:

- Each run fetches **one** #16 Workspace Archive of the current workspace (local DB: #16 archive export; remote: `GET /api/interchange/archive?acknowledgeSensitive=1&deterministic=1` — the parameters the merged route in `worker/app.ts` accepts; without `acknowledgeSensitive=1` it returns 400 — under Jerry's own Access login, §4.1). **Separate scope confirmation:** whenever the repository has no `explorer/backup` branch yet — even if a knowledge mirror already exists there — `backup` first prints its own scope (counts of sources with full text, drafts, review-log entries, conversations, placements) and the history-retention warning, and requires `--confirm-backup-scope` (or an interactive yes); without it, nothing is written and **no archive request is made** (locally no archive read). `acknowledgeSensitive=1` is sent only after that confirmation and writes a commit whose tree is only `archive/` (the #16 directory form with checksums and `manifestDigest`) plus a generated `README.md`. Writes are plumbing only (§4.2 step 1). **What is confirmed before the first request:** with a local database the scope preview shows exact counts (sources with full text, drafts, review-log entries, conversations, placements), read locally. With `--remote` no existing endpoint returns those counts, and the archive itself must not be fetched before confirmation, so the preview lists the **data categories** an archive always contains (every source's full text, all drafts, review history, conversations, placements) and the history-retention warning. Exact counts are printed from the downloaded archive's manifest (`counts`) after confirmation and before anything is written to Git; the CLI then asks once more (`--yes` skips this), and on "no" it discards the in-memory archive and writes nothing.
- **Checkpoint:** trailers `Explorer-Backup-Manifest-Digest: sha256:…` (the #16 `manifestDigest`, which excludes `generatedAt` and covers everything that changes a restore) and `Explorer-Backup-Head: <seq>/<revisionId>`. A run is a no-op **iff** the new `manifestDigest` equals the tip's trailer; a change to drafts, review log, conversations or layout with head unchanged therefore creates a new backup commit, while an unchanged workspace creates none.
- Never backfilled: the backup branch only ever records the state at the time of a run; there is no backup of past revisions. Commit dates are the run time (the backup branch makes no identical-SHA promise; G4 applies to the mirror branch).
- `egf git status` reports both checkpoints separately (`mirror through rev N`, `backup at rev H, manifest …, <time>`); "backup complete" requires the remote `explorer/backup` tip digest to equal the digest just computed.

## 5. External Edits → Reviewed Proposals (phase 2, after phase 1 is validated)

### 5.1 What counts as an external change

`egf git propose --repo <path> [--from <commit>] --db <file> | --remote <url>` compares the user's commit (default `HEAD` of the current branch) with its **export base**: the most recent ancestor carrying mirror trailers. No such ancestor → `NO_EXPORT_BASE` (the files were not derived from this workspace). Trailers are only a hint (G5); the candidate is **verified** before use: its trailer `revisionId` must match the database at that seq (else `MIRROR_DIVERGED`), and its tree, restricted to `buildTree` paths (`.explorer/mirror.json`, `graph/`, `sources/`, `history/`), must equal `buildTree(seq)` recomputed from the database byte for byte. A mismatch → `EXPORT_BASE_UNVERIFIED` for the whole run, zero writes; the CLI does **not** skip to an older candidate, so a forged trailer commit cannot silently change the comparison baseline. (Being reachable from the local `explorer/mirror` ref is reported as extra evidence but is not required, since a fresh clone may lack it.)

Recognized changes:

| Change | Becomes |
| --- | --- |
| Modified `graph/nodes/<id>.json`, `edges/…`, `frontiers/…`, `anchors/…` | three-way field diff of the file record against the record in `graphAt(base)` (the same rule as #17 §5.3 readable compile): only fields the user changed become `update_*` ops with `set` and `expect` = base value; later native changes are not reverted; overlaps become `conflict` (#6) |
| New file in `graph/*/` with a new ID, or `$temp`-named | `add_*` op (IDs minted per #16) |
| New `sources/content/<hash>.txt` + `sources/<id>.json` | new source (hash verified; identity from the metadata file, #16 §7.1) |
| Modified or deleted **existing** `sources/<id>.json` or `sources/content/*.txt` | rejected (`READ_ONLY_PATH`): sources are immutable and #6 has no "modify source" op; metadata corrections go through the existing #3 correction path in the app, not through Git |
| Files under `patches/*.egf.json` or `patches/*.egdl` (#17) | EGF/DSL Patch documents → #16 §7.4 (explicit `remove`, `merge`, etc.) |
| **Deleted** entity file | **not** a removal (no deletion-by-omission). Reported as `DELETION_IGNORED`; the user must write a `remove` op in `patches/` |
| Changes to `history/`, `archive/`, `views/`, `.explorer/`, `README.md` | rejected (`READ_ONLY_PATH`) — derived or native-history files |
| Any other path | rejected (`UNEXPECTED_PATH`) |

**One canonical Patch per run.** The CLI never submits a Snapshot here; it assembles a single EGF Patch with `base` = the verified export base, and submits it once through #16 import (`/api/interchange/imports` or the local repository). The result is one #6 draft proposal reviewed in #7. Nothing is applied without explicit decisions (G1). Assembly (pure, deterministic):

1. **File-derived ops:** the three-way diffs above, plus `add_*` ops for new entity files and new sources, ordered by type (sources, nodes, edges, anchors, frontiers) then by path.
2. **Patch files:** each `patches/*` document, sorted by path, is parsed (EGF JSON, or #17 `parse → lower` for `.egdl`) to a Patch. Its `base` must equal the export base or be omitted (then it is set to it); any other base → `PATCH_BASE_MISMATCH`, whole run rejected. Its temp IDs are **file-local**: a reference to another file's temp ID → `UNKNOWN_TEMP_ID`. Patch files may reference new entity files by the ID declared in the file (repo-level IDs) and existing entities by canonical ID.
3. **Merge:** ops concatenated in that order (file-derived first, then patch files by path, ops in document order); the same new entity ID declared twice (two files, or a file and a patch `add_*`) → `DUPLICATE_ID`; the merged Patch passes full #16 validation (§4.2.2) and the #17/§5.3 reference check before any write.
4. **Rewrite to valid, bounded IDs.** Paths never appear in the artifact. The assembler assigns op IDs `o1…oN` in merge order (#16 op ID: `[A-Za-z0-9._:-]{1,64}`) and temp IDs `$t1…$tM` (#16 `TEMP_ID_PATTERN`), following the #16 schema (`src/interchange/schema.ts`) slot by slot:
   - **New nodes and edges** (new entity files and each patch file's temp IDs) get `$tN` in their created slot (`add_node.nodeId`, `add_edge.edgeId`).
   - **Slots that accept a temp ID** (#16 `refSchema`: `add_edge` endpoints, `update_node`, `merge_nodes` from/into, `attach_source.nodeId`, `set_frontier`, `clear_frontier`, `set_status`) are rewritten to the `$tN` of a same-Patch new node. So a new anchor file on a new node, or a new frontier file for it, becomes `attach_source`/`set_frontier` on `$tN`.
   - **Canonical-only slots** (`remove_node.nodeId`, `update_edge.edgeId`, `remove_edge.edgeId`, `possibleDuplicateOf.nodeId`, `sourceRefs`, `attach_source.sourceId`, `provenance.sourceId`) cannot name a same-Patch new node or edge. Such a reference is rejected with `CANONICAL_ID_REQUIRED` at the file/op, with zero writes; for example, a patch file that removes a node added by a new node file in the same run.
   - **New sources** have no creating op in #6/#16. A new `sources/<id>.json` + content file goes into `Patch.sources` under its **plain** ID (identity and dedup per #16 §7.1), and every reference to it (`sourceRefs`, `attach_source.sourceId`, `provenance.sourceId`) keeps that plain ID. It gets no temp ID and no `dependsOn`, and the head-existence check (§5.3) skips IDs declared in `Patch.sources`.

   All original `dependsOn` entries are rewritten to the new op IDs. It then adds the **explicit** `dependsOn` #16 requires (`DEPENDENCY_REQUIRED`, `src/interchange/validate.ts`): each op that uses a temp ID depends on the op that creates it, deduplicated and in merge order. A sidecar map `{ opId → (path, original opId), tempId → (path, written ID) }` stays in the CLI and the job report only, and translates every #16/#6 diagnostic back to file and line. The CLI runs the **real** #16 `validateArtifact` on the rewritten Patch locally (same code as the server) before submitting.

### 5.2 Provenance

The proposal's interchange source records `{ kind: "git", repoLabel (user-supplied, no URL credentials), commit, exportBase, changedPaths }`. Created entities carry `provenance.interchange` (#16 §7.3) plus `generationType: import` and `claim` as declared in the file (with #3's guard: never `personal` for AI-declared content). Git author name/email are stored only as display metadata in the job report, never as authorship or approval (G5). Direct UI edits stay manual revisions with their own provenance; the same entity can show both, distinguishably.

### 5.3 Stale or conflicting base

- Export base older than head → #6 explicit-base proposal; overlapping native changes in `(base, head]` show as `conflict`; the reviewer refreshes explicitly (#6 §4.5).
- Two proposals from the same base touching the same entity → the second to be accepted conflicts; no silent merge.
- An export base whose trailer revision ID does not match the database → `MIRROR_DIVERGED`; nothing imported.
- A **new** edge or anchor file (or `add_*` op in `patches/`) that references an entity removed or merged away in `(base, head]` cannot be stored as a #6 conflict draft (draft `edges`/anchor rows have FKs to current `nodes`). It is rejected for the whole run with `REFERENCE_REMOVED_SINCE_BASE` and zero writes, using the same check and the same FK-failure mapping as #17 §5.3, so Git, DSL and JSON imports behave alike.

## 6. Safety

- **No code execution.** Use a Git library that does not execute hooks or filters (e.g. `isomorphic-git`) or the `git` binary with `-c core.hooksPath=/dev/null -c core.fsmonitor= -c protocol.file.allow=never` -c submodule.recurse=false -c core.symlinks=false` (`protocol.file.allow=never` on every command except the explicit push of §4.2 step 6, which uses `user`) and `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`; never invoke clean/smudge/diff/merge drivers (read blobs and write objects via plumbing only, §4.2 step 1; never checkout or `git add`); never fetch LFS or submodules. The choice is an implementation detail; the tests in §9 AC4 are the contract.
- **Paths.** Only the §3 layout paths; IDs validated before use as filenames; reject `..`, absolute paths, symlinks, gitlinks (submodules), case-colliding names, and files over #16 limits; total changed bytes bounded by #16 Snapshot/Patch limits.
- **Credentials.** Explorer never stores Git credentials; pushes use the user's existing Git credential setup. No tokens in commit messages, trailers, files or logs. Repo labels are user-supplied text; remote URLs are never printed with embedded credentials.
- **Opt-in & disclosure.** The first export to a repository prints a scope preview — counts, which sources (with origin) will be written, whether the backup mode (§4.5) is used, which includes drafts/conversations — and the warning: *"Git history keeps everything ever committed. Removing knowledge later does not remove it from this repository's history or from any remote it was pushed to."* It requires `--confirm-scope` (or an interactive yes). This confirms the knowledge mirror only; the backup mode needs its own `--confirm-backup-scope` (§4.5). No default remote, no implicit push.
- **Deletion limits** (documented in `README.md`): to erase data from a mirror the user must rewrite Git history themselves (e.g. `git filter-repo`) and force-push manually, and copies may already exist elsewhere. Explorer never does this.

## 7. Data Model & Migration

**No D1 migration.** Mirror checkpoints live in Git trailers (G2); external proposals use #16 interchange jobs and #6 proposals (`sources.kind = interchange` from #16; the job report stores the Git metadata). No Git-specific types enter `src/domain`: the adapter lives in `src/interchange/git/` (pure tree building, trailer parsing, change classification) and `scripts/egf.ts` (I/O). Rollback is code-only.

## 8. Implementation Order & Dependencies

1. **Prerequisites on `main`:** #6 implementation (PR #14) — merged (`15e073e`); #16 Phase A (canonical serialization, Snapshot/Archive export, CLI) — required for phase 1; #16 Phase B (restore) for the backup-mode restore tests (AC1b); #16 Phase C (reviewed import) for phase 2. #17 only for `views/graph.egdl` and `patches/*.egdl` (optional; JSON works without it).
2. **Phase 1 — one-way mirror:** tree builder from change rows, trailers, per-revision and snapshot modes, status/reconcile, safe Git access, the separate backup mode (§4.5), `--push` (no force). Validated by AC1, AC1b, AC2 + AC4 (export side) before phase 2 starts.
3. **Phase 2 — external edits:** change classification, artifact assembly, #16 import, provenance, stale-base handling. Its UI acceptance uses #7 review (same capability gate as #16 AC5).
4. Remote (`--remote`) mode only after the production deployment exists (#16 §13); local-DB mode is the acceptance target until then.

All CodingAda implementation scope, in this order. P2 priority: native revision management and visual editing never wait on it.

## 9. ACCEPTANCE CONTRACT

### 9.1 Global gates

| Check | Command |
| --- | --- |
| Types / tests / build | `pnpm typecheck`, `pnpm test`, `pnpm build` |
| Real Git integration | `pnpm test -- tests/gitMirror*.test.ts` (creates temporary repositories in the OS temp dir with real Git objects; no network) |
| Migration | none (`git diff --stat main -- migrations/` empty) |
| Evidence | `git log --format=fuller`, `git show --stat`, restore output and `egf git status` pasted in the PR |

Fixture: #16 Graph F persisted through the repository (typed nodes/edges, sources, frontier, conflicting claims, historical merges/deletions, Unicode).

### 9.2 Mapping to issue #18 acceptance criteria

**AC1 — Deterministic export, mapping, restore.** Mirror Graph F per revision into an empty repo: one commit per revision with correct trailers; file changes per commit equal §3.1's per-commit set (touched entity files, newly referenced/unreferenced sources, sources whose metadata changed, history file) — with a fixture where a source's metadata is corrected while head is `h` (appears first in commit `h+1`) and one where a source is first referenced by an anchor; for every `r`, the per-revision tree equals the snapshot-mode `buildTree(r)` byte for byte, including revisions where #6 changed `lastExploredAt`/layout in place; after `--squash` over `(a, b]` every `history/revisions/s.json` for `s` in that range exists the squash commit carries `Explorer-Squashed: a+1..b`, its tree equals the per-revision tree for `b` byte for byte (including `mirror.json`), and `egf git status` reports the range; IDs `n_A` and `n_a` and an ID containing `:` export to distinct escaped filenames, check out on a case-insensitive filesystem without loss and round-trip through `propose` as `no_change`; a second run creates no commit; exporting into a second empty repo yields identical commit SHAs; no mirror commit contains `archive/`; a 128-character uppercase ID and IDs whose base name is a Windows reserved name (`con`, `nul.x`) export to bounded (≤ 255-byte) distinct names that round-trip through `propose`; the knowledge-only mirror re-imports as `no_change` into the source workspace. Verified by `tests/gitMirror.test.ts -t "AC1"`.

**AC1b — Lossless backup.** `egf git backup` on Graph F writes `explorer/backup` with only `archive/` + `README.md`; restoring that commit through #16 into a fresh database yields equal `contentDigest`, IDs, sources, history, drafts, review log and conversations; a second run with nothing changed creates no commit; a draft created, a review decision recorded, a conversation added and a node dragged — each with head unchanged — each produce exactly one new backup commit with a new `Explorer-Backup-Manifest-Digest`, while `explorer/mirror` gets no commit; the mirror branch is never written by `backup` and vice versa; the remote variant, against the real merged route on a local server, sends exactly `acknowledgeSensitive=1&deterministic=1` and succeeds, while the same request without `acknowledgeSensitive=1` is rejected with 400 and the repository is unchanged. Verified by `tests/gitBackup.test.ts -t "AC1b"`.

**AC2 — Interruptions and divergence.** A draft is created with head unchanged after a pushed backup: `egf git status` reports the backup as **not current** (manifest digest differs) while the mirror stays "pushed through rev H"; after `backup --push` the backup is current again. Inject failures (after object write, after ref update, mid-range, push rejection, remote ahead, mirror from a different database): canonical graph deep-equal before/after; no duplicate commits on retry; status messages never claim backup success when the remote lacks head; core app tests pass with Git integration absent. Verified by `tests/gitMirrorFailure.test.ts -t "AC2"`.

**AC3 — External edits are proposals.** In a real repo: edit a node file, add a node file and a source, add a `patches/` remove op; `egf git propose` yields exactly **one** interchange job and **one** draft proposal (asserted by row counts) whose #6 preview shows exactly those changes, in the §5.1 merge order, with a patch file referencing a new node file by its repo-level ID resolved as a dependency; a patch file with a different `base` → `PATCH_BASE_MISMATCH`, a cross-file temp reference → `UNKNOWN_TEMP_ID`, and the same new ID in a file and a patch → `DUPLICATE_ID`, each with zero writes; the merged artifact has op IDs `o1…oN`, temp IDs `$t1…$tM`, explicit `dependsOn` for every temp-ID use (including a patch op on a new node file's entity), passes the real #16 `validateArtifact`, and a #16 diagnostic on a patch op is reported with its original file, op ID and line; patch files with a long path and long op IDs still yield valid IDs; a run adding a new source file, a new node file citing it in `sourceRefs` and a new anchor file on that node from that source → `Patch.sources` holds the source under its plain ID, the anchor becomes `attach_source { nodeId: $tN, sourceId: <plain> }` depending on the node's op, `validateArtifact` passes and one draft is created; a patch file with `remove_node` on a node added by a new file in the same run → `CANONICAL_ID_REQUIRED`, zero writes; after `export --squash` over `(a, b]`, `propose` on a user edit atop that squash commit verifies the base and creates the proposal; a user commit with **forged mirror trailers** (real seq and `revisionId`, but a tree differing from `buildTree(seq)`) as nearest candidate → `EXPORT_BASE_UNVERIFIED`, no proposal, even though an older genuine mirror commit exists; accepted graph/head/cursor unchanged until decisions; a deleted file yields `DELETION_IGNORED`; an edit to an existing `sources/<id>.json` or content file → `READ_ONLY_PATH`; stale base → `conflict`; a new edge file between an existing node and one removed at head after the export → `REFERENCE_REMOVED_SINCE_BASE`, no proposal and unchanged row counts; malformed refs, edits under `history/`, symlinks, `..` paths, a gitlink, oversized files, a commit claiming approval in its message/trailers, and secret-looking material in a new source file (flagged by the #16 scope warning, not silently uploaded) are rejected or flagged with no mutation; Git author never becomes authorship. Verified by `tests/gitPropose.test.ts -t "AC3"`.

**AC4 — Safety and opt-in.** A repository with a malicious `post-commit`/`pre-push` hook, a `filter` driver in `.git/config` + `.gitattributes`, and `core.fsmonitor` set: export, propose and push run and none of them execute (sentinel files absent); export performs no checkout (the working tree and index are byte-identical before/after); a repository with a `file://` submodule is not recursed (no transport used), while `--push` to an explicitly named local bare remote succeeds. First export without `--confirm-scope` writes nothing and prints the scope and history-retention warning. In a repository that already has a confirmed knowledge mirror, the first `backup` without `--confirm-backup-scope` prints the backup scope, writes nothing (no `explorer/backup` ref, no objects) and makes no archive request (local server request log empty). With `--remote`, the same first backup lists the data categories (no counts) and makes no request; after `--confirm-backup-scope` it fetches once, prints the manifest `counts`, and answering "no" at the second prompt writes nothing to Git. No credentials or tokens appear in any file, commit or log (grep over the repo and captured output). Verified by `tests/gitSafety.test.ts -t "AC4"`.

**AC5 — Working CLI with real evidence.** Reproducible commands in the PR: export, backup, status (both checkpoints), push both branches to a local bare remote (no force), restore from `explorer/backup`, propose → #7 review → accept one op → mirror the new revision. Actual `git log`/diff and restore output attached; no simulated Git success. When #7 review capabilities are not yet on `main`, the propose leg is shown via #6 API decisions and the UI leg is recorded as blocked.

### 9.3 Independent acceptance pilot scenarios

| # | Scenario | Pass | Evidence |
| --- | --- | --- | --- |
| P1 | Mirror Graph F twice into two empty repos | identical SHAs; second run no-op | both `git log` outputs |
| P2 | Kill the export mid-range, rerun | branch continues from last trailer; no duplicate commit; graph unchanged | logs, `egf git status` |
| P3 | Hostile repo (hooks/filters/symlink/`..`) with an edit | sentinels absent; rejected paths reported; no proposal for rejected content | sentinel check, CLI output |
| P4 | Edit + propose + partial accept | one draft; only selected op committed; mirror shows the new revision | proposal diff JSON, new commit |

## 10. Deployment, Credentials & Decisions for Jerry

- Production target is #16 §13: new `explorer` Worker + D1 behind Cloudflare Access (only Jerry), deployed after all issues pass acceptance; nothing is created now. Phase 1/2 are verified locally against local databases and local/bare repositories only.
- Remote CLI mode uses Jerry's own Access identity (`cloudflared access login`), interactively. No new credential.
- **Decided by Jerry (#16 §13.2):** no unattended or scheduled mirroring of production (no production service token); no shared or public mirror or any access beyond Jerry.
- **Pending Jerry's decision (not designed as available):** pushing to a **hosted remote** (GitHub/GitLab etc.): which remote, private visibility owned by Jerry only, and that a private repository is acceptable as a long-lived copy of all source text (history retention). Until decided, documentation and tests use local bare remotes only.
- Authorization limits: no production deployment or remote migration, no Cloudflare resources, no hosted Git repository creation, no pushes outside temporary local repositories, no `.github/workflows` changes, no paid/live LLM calls.
