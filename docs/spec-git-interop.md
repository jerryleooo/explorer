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
- **G4 – Deterministic bytes.** The tree for revision `r` is a pure function of `graphAt(r)` (+ declared options); timestamps of the export run never appear in files.
- **G5 – No authority from Git.** Commit authors, signatures, branch names, file metadata, trailers in user commits or claimed approvals never mark anything approved or human-authored.
- **G6 – Nothing executes.** No hooks, filters, fsmonitor, submodule recursion, LFS fetch, credential prompts initiated by Explorer, or symlink following.

## 3. Mirror Layout (`layoutVersion 1`)

```
.explorer/mirror.json                    # EGF envelope-style manifest: namespace, layoutVersion, checkpoint RevisionRef, features, contentDigest
graph/nodes/<id>.json                    # one file per accepted node: #16 NodeRecord (knowledge profile), canonical pretty JSON
graph/edges/<id>.json                    # one file per accepted edge (parallel edges = separate files)
graph/frontiers/<nodeId>.json
graph/anchors/<id>.json
sources/<id>.json                        # #16 SourceRecord metadata (origin, kind, name, contentHash)
sources/content/<sha256-hex>.txt         # exact source text, deduplicated by hash only (identity stays in sources/<id>.json)
history/revisions/<seq zero-padded 9>.json   # one file per native revision: #6 revision metadata + its change rows (before/after)
README.md                                # generated, explains the layout and that edits become reviewed proposals
archive/                                 # optional (--lossless): #16 Workspace Archive directory form, incl. drafts, review log, conversations, placements
views/graph.egdl                         # optional, derived (#17 `readable`), regenerated each export, never imported
```

- **Stable filenames** are entity IDs (validated against the #16 ID syntax, so they are safe path segments). Domain or title changes never rename files, so Git shows them as content edits.
- **Canonical content:** #16 pretty canonical JSON (§4.3 of #16), sorted keys, trailing newline. No layout (`x/y`) in `graph/` files by default — layout churn would create noise; `--with-layout` adds a `layout` block (historical-hint semantics, #16 §4.2.1).
- `history/revisions/*.json` makes native history browsable and lets a restore rebuild history; each file is written once and never changes.
- **Lossless option:** `--lossless` writes `archive/` (the #16 directory form with checksums and `manifestDigest`), which can be restored through #16 §6 with no Git-specific logic. Without it, the mirror is the `knowledge` profile plus revision history; `mirror.json` lists what is excluded (drafts, review log, conversations, placements, legacy audit) as `unavailable` in that profile.
- Secrets are never in the database, so never in the mirror (#16 §5.4). Excluded tables of #16 stay excluded.

## 4. One-Way Export (phase 1)

### 4.1 Where it runs

Workers cannot run Git, and Explorer must not hold Git credentials. Mirroring therefore runs in the **local CLI** (`scripts/egf.ts`, #16 §7.6) on the user's machine:

- **Local database:** `egf git export --db <sqlite file> --repo <path>`.
- **Production (later):** `egf git export --remote https://<explorer host> --access-token-file <file> --repo <path>` reads `GET /api/interchange/snapshot?revision=…` and `GET /api/revisions…` through Jerry's own Cloudflare Access identity (#16 §13.1: `cloudflared access login`, single HTTPS origin, no cross-origin redirects, token never stored or logged). This is within "only Jerry" and needs no new credential.
- **Unattended/scheduled mirroring** of production (cron, CI) is **not offered**: Jerry decided (#16 §13.2) that production gets no machine access — Access service tokens are used only for tool paths in an isolated test environment. Mirroring production is always an interactive run under Jerry's own login.

### 4.2 Algorithm

1. Open the repository with safe settings (§6). Require a clean worktree for the mirror branch (use a dedicated `git worktree` or a bare-repo plumbing write so the user's checkout is untouched).
2. Read the mirror branch tip; parse its trailers → last checkpoint `c` (namespace, seq, revisionId). If the namespace differs → stop (`MIRROR_NAMESPACE_MISMATCH`). If `graphAt` reports a different `revisionId` for `c.seq` → stop (`MIRROR_DIVERGED`: the database is not the one this mirror came from).
3. Read head `h`. If `h == c.seq` → nothing to do (G3).
4. **Per-revision mode** (default): for each `r` in `(c.seq, h]`, apply that revision's #6 change rows to the tree — rewrite only the files of touched entities, delete files of entities that left the accepted graph at `r` (the native revision recorded the removal; this is not deletion-by-omission), add `history/revisions/r.json`. Commit with:
   - message `explorer: rev <r> (<kind>) <summary>` and the trailers;
   - author/committer `Explorer Mirror <mirror@explorer.invalid>` and dates = the revision's `createdAt`, so the same database exported into two empty repositories produces **identical commit SHAs** (deterministic).
   - A revision whose net file changes are empty (e.g. coalesced no-op) still gets its `history/revisions/r.json`, so every revision maps to exactly one commit.
5. **Snapshot mode** (`--squash` or explicit `--revision r`): write the full tree for `graphAt(r)` and one commit with trailers for `r`. Allowed only forward (`r > c.seq`); explicit export of an older revision goes to a **separate branch** `explorer/at-r<r>` so the mirror branch stays monotonic.
6. Optional `--push`: `git push <remote> explorer/mirror` **without force**. Non-fast-forward → stop with `REMOTE_DIVERGED` and the commands to inspect; nothing is rewritten.

### 4.3 Failure, retry, reconcile

- Crash between writing objects and updating the branch ref → orphaned objects only; next run starts from the branch trailers again.
- Crash after the ref update → next run sees the new checkpoint; nothing is committed twice.
- Git error mid-range → branch stays at the last successful revision; the CLI prints `mirrored through rev N of H; failed at rev N+1: <reason>` and exits non-zero. Explorer data is untouched (G2).
- Push failure → `committed locally through rev H; push failed: <reason>`; `egf git status` shows local vs remote checkpoint. Never "backup complete" unless the remote ref's trailers equal head.
- Remote ahead with unknown commits (someone else pushed) → `REMOTE_DIVERGED`; the user resolves in Git; Explorer never merges or rebases the mirror branch.

### 4.4 Restore from Git

- `archive/` present → `egf restore <repo>/archive --db …` (#16 §6, verified, atomic).
- Knowledge mirror only → `egf import` of the tree as an EGF Snapshot (§5.2) into a workspace → #16 reviewed import (no history fabricated; `history/revisions` is shown as reference only). The restore guide in `README.md` explains both and their limits.

## 5. External Edits → Reviewed Proposals (phase 2, after phase 1 is validated)

### 5.1 What counts as an external change

`egf git propose --repo <path> [--from <commit>] --db <file> | --remote <url>` compares the user's commit (default `HEAD` of the current branch) with its **export base**: the most recent mirror commit that is an ancestor (found by trailers). No ancestor mirror commit → `NO_EXPORT_BASE` (the files were not derived from this workspace).

Recognized changes:

| Change | Becomes |
| --- | --- |
| Modified `graph/nodes/<id>.json`, `edges/…`, `frontiers/…`, `anchors/…`, `sources/<id>.json` | the record in an EGF Snapshot (same lineage, `revision` = export base checkpoint) → #16 three-way compile: only fields the user changed become ops with `expect` from the base revision; later native changes are not reverted; overlaps become `conflict` (#6) |
| New file in `graph/*/` with a new ID, or `$temp`-named | `add_*` op (IDs minted per #16) |
| New `sources/content/<hash>.txt` + `sources/<id>.json` | new source (hash verified; identity from the metadata file, #16 §7.1) |
| Files under `patches/*.egf.json` or `patches/*.egdl` (#17) | EGF/DSL Patch documents → #16 §7.4 (explicit `remove`, `merge`, etc.) |
| **Deleted** entity file | **not** a removal (no deletion-by-omission). Reported as `DELETION_IGNORED`; the user must write a `remove` op in `patches/` |
| Changes to `history/`, `archive/`, `views/`, `.explorer/`, `README.md` | rejected (`READ_ONLY_PATH`) — derived or native-history files |
| Any other path | rejected (`UNEXPECTED_PATH`) |

The CLI assembles one artifact per run and submits it through #16 import (`/api/interchange/imports` or the local repository). The result is a #6 draft proposal reviewed in #7. Nothing is applied without explicit decisions (G1).

### 5.2 Provenance

The proposal's interchange source records `{ kind: "git", repoLabel (user-supplied, no URL credentials), commit, exportBase, changedPaths }`. Created entities carry `provenance.interchange` (#16 §7.3) plus `generationType: import` and `claim` as declared in the file (with #3's guard: never `personal` for AI-declared content). Git author name/email are stored only as display metadata in the job report, never as authorship or approval (G5). Direct UI edits stay manual revisions with their own provenance; the same entity can show both, distinguishably.

### 5.3 Stale or conflicting base

- Export base older than head → #6 explicit-base proposal; overlapping native changes in `(base, head]` show as `conflict`; the reviewer refreshes explicitly (#6 §4.5).
- Two proposals from the same base touching the same entity → the second to be accepted conflicts; no silent merge.
- An export base whose trailer revision ID does not match the database → `MIRROR_DIVERGED`; nothing imported.
- A **new** edge or anchor file (or `add_*` op in `patches/`) that references an entity removed or merged away in `(base, head]` cannot be stored as a #6 conflict draft (draft `edges`/anchor rows have FKs to current `nodes`). It is rejected for the whole run with `REFERENCE_REMOVED_SINCE_BASE` and zero writes, using the same check and the same FK-failure mapping as #17 §5.3, so Git, DSL and JSON imports behave alike.

## 6. Safety

- **No code execution.** Use a Git library that does not execute hooks or filters (e.g. `isomorphic-git`) or the `git` binary with `-c core.hooksPath=/dev/null -c core.fsmonitor= -c protocol.file.allow=never -c submodule.recurse=false -c core.symlinks=false` and `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`; never invoke clean/smudge/diff/merge drivers (read blobs via plumbing, not checkout); never fetch LFS or submodules. The choice is an implementation detail; the tests in §9 AC4 are the contract.
- **Paths.** Only the §3 layout paths; IDs validated before use as filenames; reject `..`, absolute paths, symlinks, gitlinks (submodules), case-colliding names, and files over #16 limits; total changed bytes bounded by #16 Snapshot/Patch limits.
- **Credentials.** Explorer never stores Git credentials; pushes use the user's existing Git credential setup. No tokens in commit messages, trailers, files or logs. Repo labels are user-supplied text; remote URLs are never printed with embedded credentials.
- **Opt-in & disclosure.** The first export to a repository prints a scope preview — counts, which sources (with origin) will be written, whether `--lossless` includes drafts/conversations — and the warning: *"Git history keeps everything ever committed. Removing knowledge later does not remove it from this repository's history or from any remote it was pushed to."* It requires `--confirm-scope` (or an interactive yes). No default remote, no implicit push.
- **Deletion limits** (documented in `README.md`): to erase data from a mirror the user must rewrite Git history themselves (e.g. `git filter-repo`) and force-push manually, and copies may already exist elsewhere. Explorer never does this.

## 7. Data Model & Migration

**No D1 migration.** Mirror checkpoints live in Git trailers (G2); external proposals use #16 interchange jobs and #6 proposals (`sources.kind = interchange` from #16; the job report stores the Git metadata). No Git-specific types enter `src/domain`: the adapter lives in `src/interchange/git/` (pure tree building, trailer parsing, change classification) and `scripts/egf.ts` (I/O). Rollback is code-only.

## 8. Implementation Order & Dependencies

1. **Prerequisites on `main`:** #6 implementation (PR #14) — merged (`15e073e`); #16 Phase A (canonical serialization, Snapshot/Archive export, CLI) — required for phase 1; #16 Phase B (restore) for `--lossless` restore tests; #16 Phase C (reviewed import) for phase 2. #17 only for `views/graph.egdl` and `patches/*.egdl` (optional; JSON works without it).
2. **Phase 1 — one-way mirror:** tree builder from change rows, trailers, per-revision and snapshot modes, status/reconcile, safe Git access, `--lossless`, `--push` (no force). Validated by AC1–AC2 + AC4 (export side) before phase 2 starts.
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

**AC1 — Deterministic export, mapping, restore.** Mirror Graph F per revision into an empty repo: one commit per revision with correct trailers; file diffs per commit equal the revision's change rows (touched entity files only); a second run creates no commit; exporting into a second empty repo yields identical commit SHAs; `--lossless` archive restores through #16 into a fresh database with equal `contentDigest`, IDs, sources and history; the knowledge-only mirror re-imports as `no_change` into the source workspace. Verified by `tests/gitMirror.test.ts -t "AC1"`.

**AC2 — Interruptions and divergence.** Inject failures (after object write, after ref update, mid-range, push rejection, remote ahead, mirror from a different database): canonical graph deep-equal before/after; no duplicate commits on retry; status messages never claim backup success when the remote lacks head; core app tests pass with Git integration absent. Verified by `tests/gitMirrorFailure.test.ts -t "AC2"`.

**AC3 — External edits are proposals.** In a real repo: edit a node file, add a node file and a source, add a `patches/` remove op; `egf git propose` yields one draft proposal whose #6 preview shows exactly those changes; accepted graph/head/cursor unchanged until decisions; a deleted file yields `DELETION_IGNORED`; stale base → `conflict`; a new edge file between an existing node and one removed at head after the export → `REFERENCE_REMOVED_SINCE_BASE`, no proposal and unchanged row counts; malformed refs, edits under `history/`, symlinks, `..` paths, a gitlink, oversized files, a commit claiming approval in its message/trailers, and secret-looking material in a new source file (flagged by the #16 scope warning, not silently uploaded) are rejected or flagged with no mutation; Git author never becomes authorship. Verified by `tests/gitPropose.test.ts -t "AC3"`.

**AC4 — Safety and opt-in.** A repository with a malicious `post-commit`/`pre-push` hook, a `filter` driver in `.git/config` + `.gitattributes`, and `core.fsmonitor` set: export and propose run and none of them execute (sentinel files absent). First export without `--confirm-scope` writes nothing and prints the scope and history-retention warning. No credentials or tokens appear in any file, commit or log (grep over the repo and captured output). Verified by `tests/gitSafety.test.ts -t "AC4"`.

**AC5 — Working CLI with real evidence.** Reproducible commands in the PR: export, status, push to a local bare remote (no force), restore, propose → #7 review → accept one op → mirror the new revision. Actual `git log`/diff and restore output attached; no simulated Git success. When #7 review capabilities are not yet on `main`, the propose leg is shown via #6 API decisions and the UI leg is recorded as blocked.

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
