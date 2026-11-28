# Phase 1 — Open Repository & Commit Graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From the Welcome Screen the user opens a local repository into a Repository Tab and sees a fast, virtualized commit graph of all refs, a sidebar of branches/remotes/tags/stashes, and a commit detail panel with per-file diffs.

**Architecture:** All reads in `ggit-core` via gitoxide (`gix`), per ADR-0002. `src-tauri` keeps one `RepoSession` per open repository (gix handle + cached graph), exposes paged IPC. The UI fetches graph rows by index range with TanStack Query and renders a virtualized list with a canvas graph column.

**Tech Stack:** gix (reads, blob diff), similar (intra-line diff), tokio `spawn_blocking`; `@tauri-apps/plugin-dialog`, `@tanstack/react-query`, `@tanstack/react-virtual`, zustand `persist`.

**Spec:** [../SPEC.md](../SPEC.md) (§1 items 1–2, §1 performance budgets, §2 architecture, §3 design)

## Global Constraints

- Reads via gix only; no `git` CLI invocations in this phase (nothing here mutates). `ggit-core` has no `tauri` dependency.
- Performance: graph first paint < 1s for a 100k-commit repository (release build, Apple Silicon); scroll at 60fps.
- Graph order must equal `git log --all --date-order` (all local branches, remote-tracking branches, tags, HEAD; stash excluded) — this is the test oracle.
- Repository identity: `RepoId` = canonical absolute path of the working tree root (or the git dir for bare repos), as a string.
- All heavy Rust work runs in `tokio::task::spawn_blocking`; Tauri commands never block the main thread.
- UI strings via i18n keys in both `en.json` and `tr.json`; git terms untranslated. TypeScript strict, no `any`.
- Paths: `std::path` / `PathBuf`; no POSIX-only assumptions (Windows later).
- Errors cross IPC as `{ kind, message }` (same shape as `GitError`); UI shows them via toast or inline, never a blank screen.
- Commit only touched paths; Conventional Commits; trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Opening a path that is not a git repository (or a subdirectory of one) → subdirectory resolves to the repo root; non-repo shows an error toast and no tab.
2. Empty repository (no commits, unborn HEAD) → opens, graph shows an empty state, no crash.
3. Detached HEAD and multiple root commits / octopus merges → graph lays out without overlapping lanes; HEAD label shown on the commit.
4. Binary files and very large diffs in commit detail → binary shown as "binary file", diffs over 5,000 lines are truncated with a notice.
5. A repository tab restored on relaunch whose path no longer exists → tab is dropped with a toast, app still boots.

---

### Task 1.1: Test repo fixtures + repository open + refs snapshot (core)

**Files:**
- Create: `crates/ggit-core/src/repo/mod.rs`, `crates/ggit-core/src/repo/refs.rs`, `crates/ggit-core/src/testing.rs` (behind `#[cfg(any(test, feature = "testing"))]`, feature `testing` in Cargo.toml), `crates/ggit-core/tests/repo_open.rs`
- Modify: `crates/ggit-core/src/lib.rs`, `crates/ggit-core/Cargo.toml` (add `gix` with features needed for revision walk, blob diff, status later — keep `default-features = false` + explicit features if practical)

**Interfaces:**
- Produces `ggit_core::testing::TestRepo` (uses the real `git` CLI via `std::process::Command`, with `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` set from an incrementing counter so dates are deterministic, and `user.name=Test`, `user.email=test@example.com`): `new() -> TestRepo` (temp dir, `git init -b main`), `path(&self) -> &Path`, `commit(&self, file: &str, content: &str, msg: &str) -> String` (returns full SHA), `branch(&self, name: &str)`, `checkout(&self, name: &str)`, `merge(&self, name: &str, msg: &str) -> String` (`--no-ff`), `tag(&self, name: &str, annotated: bool)`, `stash(&self, file: &str, content: &str, msg: &str)`, `git(&self, args: &[&str]) -> String` (stdout, panics on failure — test helper only).
- Produces `ggit_core::repo`:
  - `pub struct Repo` (wraps `gix::ThreadSafeRepository`), `pub fn open(path: &Path) -> Result<Repo, RepoError>` — discovers upward from `path`; `pub fn id(&self) -> RepoId`; `pub fn summary(&self) -> Result<RepoSummary, RepoError>`; `pub fn refs(&self) -> Result<RefsSnapshot, RepoError>`.
  - `pub type RepoId = String`.
  - `#[derive(Serialize, TS)] RepoSummary { id: RepoId, name: String, path: String, isBare: bool, head: HeadState }`, `HeadState = Branch { name: String, target: Option<String> } | Detached { target: String } | Unborn { name: String }` (serde tag `kind`).
  - `RefsSnapshot { local: Vec<LocalBranch>, remotes: Vec<RemoteGroup>, tags: Vec<TagRef>, stashes: Vec<StashEntry> }`; `LocalBranch { name, target, upstream: Option<String>, isHead: bool }`; `RemoteGroup { remote: String, branches: Vec<RemoteBranch { name /* without remote prefix */, fullName, target }> }` (skip `<remote>/HEAD` symbolic refs); `TagRef { name, target /* peeled commit */, annotated: bool }`; `StashEntry { index: u32, message: String, target: String }` (from `refs/stash` reflog, newest = index 0). All sorted by name (stashes by index). camelCase serde, ts-rs export to `src/ipc/bindings/`.
  - `pub enum RepoError` (thiserror): `NotARepository(String)`, `Git(String)`; serializes as `{ kind, message }`.

- [ ] **Step 1: Failing tests** in `tests/repo_open.rs` (all use `TestRepo`):
  - `open_from_subdirectory_resolves_root`: create `sub/dir`, `open(path/sub/dir)` → `summary().path` == canonical repo root.
  - `open_non_repo_is_error`: plain temp dir → `Err(RepoError::NotARepository(_))`.
  - `empty_repo_has_unborn_head`: fresh repo → `head == Unborn { name: "main" }`, `refs()` all empty.
  - `refs_snapshot_lists_branches_tags_stashes`: commits on main, branch `feature` with a commit, lightweight tag `v1`, annotated tag `v2` → local = [`feature`, `main`(isHead)], tags `v1`(annotated false) and `v2`(annotated true, target = commit SHA not tag-object SHA); after two stashes → stashes `[0: newest msg, 1: older msg]`.
  - `remote_branches_grouped_and_head_skipped`: clone the TestRepo into another temp dir (`git clone`), open the clone → `remotes == [RemoteGroup { remote: "origin", branches: [main] }]` (no `HEAD`), local `main.upstream == Some("origin/main")`.
  - `detached_head_reported`: `git checkout <sha>` → `Detached { target: sha }`.
- [ ] **Step 2:** `cargo test -p ggit-core --features testing --test repo_open` → FAIL.
- [ ] **Step 3:** Implement with gix.
- [ ] **Step 4:** PASS; clippy clean.
- [ ] **Step 5:** Commit `feat(core): open repositories and read refs via gitoxide`.

### Task 1.2: Commit walk in date order + lane layout (core)

**Files:**
- Create: `crates/ggit-core/src/graph/mod.rs`, `crates/ggit-core/src/graph/walk.rs`, `crates/ggit-core/src/graph/layout.rs`, `crates/ggit-core/tests/graph.rs`

**Interfaces:**
- Consumes: `Repo`, `TestRepo` (1.1).
- Produces:
  - `pub struct CommitInfo { pub id: String, pub parents: Vec<String>, pub summary: String, pub author_name: String, pub author_email: String, pub author_time: i64 /* unix secs */ }`
  - `pub fn walk_all(repo: &Repo) -> Result<Vec<CommitInfo>, RepoError>` — tips = all local branches, remote-tracking branches, peeled tags, HEAD (not stash); order identical to `git log --all --date-order` (Kahn's topological sort with a max-heap on committer time; ties by discovery order — verify against the oracle).
  - `#[derive(Serialize, TS, Clone)] pub struct GraphRow { lane: u16, color: u8, edges: Vec<Edge> }`, `Edge { fromLane: u16, toLane: u16, color: u8, kind: EdgeKind }`, `EdgeKind = "pass" | "merge" | "branch"` — edges describe line segments from this row's center line to the next row (`pass`: continuing lane, `merge`: from this commit to a parent in another lane, `branch`: lane that started at a child above joins this commit). `color` = lane-color index `0..=7` (`lane_color = lane_index_at_allocation % 8`, stable for the lane's lifetime).
  - `pub fn layout(commits: &[CommitInfo]) -> GraphLayout { rows: Vec<GraphRow>, max_lanes: u16 }` — the standard active-lanes algorithm: each lane holds the SHA it expects next; a commit takes the leftmost lane expecting it (other lanes expecting it close into it), else the leftmost free slot; its first parent continues its lane; each additional parent goes to an existing lane already expecting that parent, else a new leftmost free slot.

- [ ] **Step 1: Failing tests** in `tests/graph.rs`:
  - `walk_matches_git_date_order` on a fixture with two branches, two merges, a tag on a side branch and a detached commit reachable only from a tag: `walk_all(..)` ids == `git log --all --date-order --format=%H` lines.
  - `linear_history_single_lane`: 5 commits → all `lane == 0`, `max_lanes == 1`.
  - `branch_and_merge_uses_two_lanes`: main ← feature merged with `--no-ff` → merge row has an `Edge { kind: merge }` to lane 1; `max_lanes == 2`; after the branch point lane 1 is closed (row below fork has only lane 0 edges).
  - `lane_reuse_after_branch_ends`: two sequential merged feature branches → `max_lanes == 2` (not 3).
  - `octopus_merge_three_parents`: `git merge a b` → merge row has 2 `merge` edges to distinct lanes.
  - `two_roots`: orphan branch → both roots laid out, no panic, `max_lanes == 2`.
  - `every_parent_edge_lands_on_parent_lane` (property-style over all fixtures above): for each commit row i and each parent p (row j > i), following the edges row by row from i reaches `rows[j].lane`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS + clippy.
- [ ] **Step 5:** Commit `feat(core): date-ordered commit walk and lane graph layout`.

### Task 1.3: Commit detail + file diff (core)

**Files:**
- Create: `crates/ggit-core/src/diff/mod.rs`, `crates/ggit-core/src/diff/intraline.rs`, `crates/ggit-core/tests/diff.rs`
- Modify: `crates/ggit-core/Cargo.toml` (`similar`)

**Interfaces:**
- Produces:
  - `pub fn commit_detail(repo: &Repo, id: &str) -> Result<CommitDetail, RepoError>`; `CommitDetail { id, parents: Vec<String>, message: String /* full */, authorName, authorEmail, authorTime: i64, committerName, committerEmail, committerTime: i64, files: Vec<ChangedFile> }`; `ChangedFile { path: String, oldPath: Option<String>, status: "added"|"modified"|"deleted"|"renamed"|"typechange", additions: u32, deletions: u32, binary: bool }`. Diff against first parent; root commit against the empty tree; rename detection on (gix default similarity).
  - `pub fn file_diff(repo: &Repo, id: &str, path: &str) -> Result<FileDiff, RepoError>`; `FileDiff { path, binary: bool, truncated: bool, hunks: Vec<Hunk> }`; `Hunk { header: String, oldStart, oldLines, newStart, newLines: u32, lines: Vec<DiffLine> }`; `DiffLine { kind: "context"|"add"|"del", oldNo: Option<u32>, newNo: Option<u32>, text: String, highlights: Vec<[u32; 2]> /* char ranges changed within the line */ }`. 3 lines of context. Truncate after 5,000 diff lines (`truncated: true`). Binary = contains NUL in the first 8000 bytes of either side.
  - `intraline::highlight(old: &str, new: &str) -> (Vec<[u32;2]>, Vec<[u32;2]>)` — word-level diff with `similar`; applied to paired del/add lines within a hunk (i-th del with i-th add of a contiguous change block). Skip highlighting when lines share < 30% characters (avoid noise).
- All ts-rs exported, camelCase.

- [ ] **Step 1: Failing tests:**
  - `detail_lists_changed_files_with_counts`: commit modifying `a.txt` (+2 −1) and adding `b.txt` (+3) → files sorted by path with exact counts and statuses.
  - `root_commit_diffs_against_empty_tree`: first commit → all files `added`.
  - `rename_detected`: `git mv a.txt c.txt` → `status renamed`, `oldPath Some("a.txt")`.
  - `file_diff_hunks_and_line_numbers`: a known 10-line file with line 5 changed → one hunk `@@ -2,7 +2,7 @@`, del line `oldNo 5`, add line `newNo 5`, context numbering correct.
  - `intraline_marks_changed_word`: `highlight("let x = 1;", "let x = 2;")` → old `[[8,9]]`, new `[[8,9]]`.
  - `binary_file_flagged`: file with NUL bytes → `binary: true`, `hunks` empty.
  - `huge_diff_truncated`: 6,000-line added file → `truncated: true`, total lines == 5,000.
  - `merge_commit_diffs_against_first_parent`.
- [ ] **Step 2:** FAIL. **Step 3:** implement (gix tree diff + blob diff). **Step 4:** PASS + clippy.
- [ ] **Step 5:** Commit `feat(core): commit detail and file diffs with intra-line highlights`.

### Task 1.4: Repository sessions + IPC (Tauri)

**Files:**
- Create: `src-tauri/src/session.rs`, `src-tauri/src/commands/repo.rs`, `src/ipc/repo.ts`, `src/ipc/repo.test.ts`
- Modify: `src-tauri/src/state.rs`, `src-tauri/src/commands/mod.rs`, `src-tauri/src/lib.rs`, `src-tauri/capabilities/default.json` (dialog plugin), `src-tauri/Cargo.toml` (`tauri-plugin-dialog`)

**Interfaces:**
- Consumes: 1.1–1.3.
- Produces Rust: `RepoSession { repo: Repo, graph: Option<Arc<CachedGraph>> }`, `CachedGraph { commits: Vec<CommitInfo>, layout: GraphLayout }`; `AppState.sessions: Mutex<HashMap<RepoId, RepoSession>>` (std or tokio Mutex; never hold across `.await` on heavy work — clone the `Arc`/`ThreadSafeRepository` out first).
- Produces Tauri commands (all `async`, heavy work in `spawn_blocking`):
  - `open_repository(path: String) -> RepoSummary` (registers/reuses session)
  - `close_repository(id: RepoId) -> ()`
  - `get_refs(id) -> RefsSnapshot`
  - `get_graph_page(id, start: u32, count: u32) -> GraphPage` where `GraphPage { total: u32, maxLanes: u16, rows: Vec<GraphPageRow> }`, `GraphPageRow { index: u32, commit: CommitSummary { id, shortId /* 7 */, parents, summary, authorName, authorEmail, authorTime }, graph: GraphRow }` — computes and caches the graph on first call; `count` clamped to 2,000.
  - `get_commit_detail(id, commitId: String) -> CommitDetail`
  - `get_file_diff(id, commitId: String, path: String) -> FileDiff`
  - `find_commit_row(id, commitId: String) -> Option<u32>` (for "jump to ref")
- Produces TS (`src/ipc/repo.ts`): `openRepository(path)`, `closeRepository(id)`, `getRefs(id)`, `getGraphPage(id, start, count)`, `getCommitDetail(id, commitId)`, `getFileDiff(id, commitId, path)`, `findCommitRow(id, commitId)`; `pickDirectory(): Promise<string | null>` (plugin-dialog `open({ directory: true })`).

- [ ] **Step 1: Failing tests:** Rust unit tests in `session.rs` using `TestRepo` (dev-dependency on `ggit-core` with feature `testing`): `graph_page_slices_and_clamps` (10 commits, `start 8, count 5` → 2 rows with indices 8, 9; `total 10`), `open_same_repo_twice_reuses_session` (sessions len 1), `find_commit_row_returns_index`. Vitest `repo.test.ts` with `mockIPC`: each wrapper invokes the right command name with camelCase args.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS; `cargo clippy --workspace --all-targets -- -D warnings`; `npm test`; typecheck.
- [ ] **Step 5:** Commit `feat(tauri): repository sessions and paged graph IPC`.

### Task 1.5: Open flow, Repository Tabs persistence, recent repositories (UI)

**Files:**
- Create: `src/features/repo/useOpenRepository.ts`, `src/features/repo/recent.ts`, tests beside them; `src/app/queryClient.ts`
- Modify: `src/app/store/tabs.ts` (persist), `src/features/welcome/WelcomeScreen.tsx`, `src/app/TabBar.tsx`, `src/App.tsx` (QueryClientProvider, restore), `src/i18n/locales/{en,tr}.json`

**Interfaces:**
- Consumes: `useTabs` (Phase 0: `openTab(path)`, `closeTab`, `activate`, `RepoTab { id, path, name }`), `toast`, IPC 1.4.
- Produces:
  - `RepoTab` gains `repoId: RepoId` (tab id stays UI-only); `openTab(summary: RepoSummary): string`. Tabs + active tab persisted with zustand `persist` (`ggit.tabs.v1`).
  - `useRecentRepos` (persisted `ggit.recent.v1`): `{ items: RecentRepo[]; add(summary): void; remove(path): void }`, `RecentRepo { path, name, openedAt: number }`, max 10, most recent first, de-duplicated by path.
  - `useOpenRepository(): (path?: string) => Promise<void>` — no path → `pickDirectory()`; cancelled → no-op; success → `openTab` + recent `add`; error → `toast(t('errors.openFailed', { message }), { kind: 'error' })`.
  - Restore on boot: for each persisted tab call `openRepository(path)`; failures drop the tab and show one toast `errors.restoreFailed` listing names.
  - Welcome: "Open Repository" works; recent list items open on click (Enter/Space too), each with a remove (×) IconButton; Clone/New stay inert (Phase 4).
  - Closing a tab calls `closeRepository`.
- [ ] **Step 1: Failing tests:** recent store (dedupe, max 10, order); `useOpenRepository` with mocked IPC: cancel → no tab; success → tab + recent; error → toast with message; restore drops missing repo and toasts once.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Commit `feat(ui): open repositories into persistent tabs with recent list`.

### Task 1.6: Commit graph view (UI)

**Files:**
- Create: `src/features/graph/{GraphView.tsx,GraphView.module.css,GraphCanvas.tsx,drawGraph.ts,useGraphRows.ts,RefBadges.tsx,formatDate.ts}`, tests beside them
- Modify: `src/app/AppShell.tsx` (main region renders `GraphView` for the active tab), i18n files

**Interfaces:**
- Consumes: `getGraphPage`, `getRefs`, tokens `--lane-0..7`, `--accent`.
- Produces:
  - `useGraphRows(repoId)`: page size 500; `getRow(index): GraphPageRow | undefined`; fetches pages lazily for the visible range ± 1 page (TanStack Query, key `['graph', repoId, pageIndex]`).
  - `drawGraph(ctx, rows: (GraphRow|undefined)[], opts: { rowHeight: number; laneWidth: number; firstIndex: number; colors: string[]; dpr: number; headRow?: number })` — pure drawing function: straight segments for `pass`, smooth cubic curves for `merge`/`branch`, filled circle nodes (radius 4), HEAD node ringed with `--accent`. Merge commits (≥2 parents) drawn as hollow nodes.
  - `GraphView`: virtualized (`@tanstack/react-virtual`), row height 28px, columns: graph (width = `min(maxLanes, 12) * 14px + 12px`), refs badges + summary, author, relative date (`Intl.RelativeTimeFormat` in current language), short SHA (monospace, tertiary). One canvas sized to the viewport redrawn on scroll/resize via `requestAnimationFrame` (not a canvas per row). Selected row highlight; ↑/↓ moves selection; Enter focuses detail. `role="grid"`/`row`, `aria-selected`.
  - Ref badges: local branch (accent tint if HEAD's branch), remote (`origin/main` muted), tag (tag icon); grouped per commit from `getRefs` → `Map<commitId, Badge[]>`.
  - Empty repository → empty state (`graph.empty`).
  - `useSelection` store: `{ selectedCommitId: string | null; select(id) }` per tab.
- [ ] **Step 1: Failing tests:** `drawGraph` against a mocked 2D context records the expected `arc` count and a `bezierCurveTo` call for a merge edge; `formatDate` returns Turkish relative strings in `tr`; `GraphView` with mocked IPC renders summaries of the first page and `aria-selected` follows ↓ key; empty repo shows the empty state text.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Launch the app, open this very repo (`/Users/orcunaltindal/codes/ggit`), screenshot into the scratchpad, look at it, fix visual issues.
- [ ] **Step 6:** Commit `feat(ui): virtualized commit graph`.

### Task 1.7: Sidebar refs + commit detail panel + diff viewer (UI)

**Files:**
- Create: `src/features/sidebar/{RefsSidebar.tsx,RefsSidebar.module.css}`, `src/features/commit-detail/{CommitDetailPanel.tsx,FileList.tsx,DiffView.tsx,*.module.css}`, tests beside them
- Modify: `src/app/AppShell.tsx`, i18n files

**Interfaces:**
- Consumes: `getRefs`, `findCommitRow`, `getCommitDetail`, `getFileDiff`, `useSelection`, graph scroll-to-index (expose `scrollToIndex(index)` from `GraphView` via a small store or ref).
- Produces:
  - Sidebar sections (collapsible, state persisted): Local (HEAD branch marked with accent dot), Remotes (grouped per remote), Tags, Stashes; counts per section; filter TextField at top filters all sections (case-insensitive substring). Clicking a ref → `findCommitRow` → graph scrolls to and selects that commit.
  - Detail panel for the selected commit: summary (title), body, author avatar initials + name + email, date (absolute, locale-formatted), SHA with copy button (toast "copied"), parents as clickable short SHAs (select parent), file list with status icon/color and +/- counts.
  - Clicking a file opens `DiffView` in the main region over the graph (with a back button and Esc to return): unified diff, old/new line-number gutters, add/del backgrounds from tokens, intra-line highlights, hunk headers, monospace; binary → `diff.binary` notice; truncated → `diff.truncated` notice. Virtualize when > 1,000 lines.
- [ ] **Step 1: Failing tests:** sidebar filter hides non-matching refs and keeps section headers with zero counts hidden; clicking a branch calls `findCommitRow` and selects the commit; detail panel renders files with counts for mocked detail; `DiffView` renders line numbers and `<mark>` for highlight ranges; binary notice.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Launch, open this repo, click a commit and a file, screenshot, fix visual issues.
- [ ] **Step 6:** Commit `feat(ui): refs sidebar, commit detail and diff viewer`.

### Task 1.8: Performance benchmark (100k commits)

**Files:**
- Create: `crates/ggit-core/examples/bench_graph.rs`, `scripts/make-bench-repo.sh` (generates a synthetic repo with `git fast-import`: 100,000 commits, ~20 long-lived branches with periodic merges, into a path given as `$1`), `docs/perf.md` (results table)

**Interfaces:**
- Consumes: `Repo::open`, `walk_all`, `layout`.
- Produces: `cargo run --release -p ggit-core --example bench_graph -- <repo>` prints `open_ms`, `walk_ms`, `layout_ms`, `total_ms`, `commits`, `max_lanes`.

- [ ] **Step 1:** Generate the repo into the scratchpad; run the bench 3×; record median.
- [ ] **Step 2:** Budget check: `total_ms` + first-page IPC serialization < 1000 ms. If over budget, profile (e.g. `cargo flamegraph` or timing spans) and optimize (parallel commit decoding, avoiding per-commit allocations, caching author strings) until within budget; record before/after in `docs/perf.md`.
- [ ] **Step 3:** Open the 100k repo in the app (release build `npm run tauri build -- --no-bundle`), measure time-to-first-rows with a `performance.now()` mark logged to the console (dev only), scroll rapidly; record observations in `docs/perf.md`.
- [ ] **Step 4:** Commit `perf: 100k-commit graph benchmark and results`.

## Dependency order
1.1 → 1.2 → 1.3 → 1.4 → 1.5 → 1.6 → 1.7 → 1.8 (strictly sequential).
