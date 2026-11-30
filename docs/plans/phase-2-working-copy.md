# Phase 2 — Working Copy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user sees live working-copy changes, stages/unstages whole files or single hunks, discards changes safely, and commits (or amends) — every write running through the real `git` CLI with a Command Preview and a Command Log entry, and the graph/refs/HEAD refreshing automatically.

**Architecture:** Reads stay in gix (status, diffs). Writes are `GitInvocation` plans executed by `GitCli` under a per-repo write lock (ADR-0002); plans are produced by the backend first so the Command Preview shows the exact commands, and the UI can only ask the backend to run a plan it issued (by `planId`). A filesystem watcher and every write funnel into one invalidation path: backend `Sessions::invalidate` (new generation, re-opened gix handle, graph cache reset) → `repo-changed` event → UI `invalidateRepo(repoId)`.

**Tech Stack:** gix status, notify + notify-debouncer-full, tokio (process, sync), similar; React + TanStack Query + zustand, @tanstack/react-virtual.

**Spec:** [../SPEC.md](../SPEC.md) §1 items 3, 9, 12, 13; performance budgets; ADR-0002.

## Global Constraints

- Every mutating operation goes through `GitCli` with args as a vector (never a shell), under the repo's write lock, and is recorded in the Command Log. No writes through gix.
- Reads (status, diffs) via gix. Status must agree with `git status --porcelain=v2 -z --untracked-files=all` (test oracle).
- Performance: status refresh < 300 ms for a 50k-file working tree (release); idle CPU ≈ 0 (watcher, no polling).
- Risky Actions (discard file/hunk) require `RiskyActionDialog` stating exactly what will be lost.
- Command Preview setting (default **on**): before any write, show the exact `git …` command lines; Run/Cancel.
- `ggit-core` has no `tauri` dependency. Heavy Rust work in `spawn_blocking`; never hold a std lock across `.await`.
- Errors cross IPC as `{ kind, message }`; TS has a union type of all kinds.
- UI strings via i18n (en + tr, natural Turkish, git terms untranslated). TS strict, no `any`.
- Paths via `std::path`; Windows-ready (`CREATE_NO_WINDOW` under `cfg(windows)`), no POSIX-only assumptions in product code.
- Commit only touched paths; Conventional Commits; commit trailer exactly as in the implementer contract.

## Review Focus

1. Unborn HEAD (fresh `git init`): staging, unstaging (`git rm --cached`) and the first commit all work.
2. Paths with spaces, unicode (Turkish `ç ğ ı İ ö ş ü`), leading dashes, and files inside new untracked directories — staged/unstaged/discarded correctly (always `--` before paths).
3. Hunk staging on files with CRLF line endings, no trailing newline, and adjacent hunks — `git apply` accepts the generated patch; the result matches `git diff --cached`.
4. A write while the fs watcher fires (self-triggered events) → no refresh storm, no stale graph/HEAD, no mixed generations.
5. git missing / still probing / identity unset → write actions disabled or fail with a clear translated explanation — never silently.

---

### Task 2.1: Git environment — login-shell PATH, re-runnable probe, CLI hardening (core + shell)

**Files:**
- Create: `crates/ggit-core/src/cli/env.rs`, `crates/ggit-core/tests/cli_env.rs`
- Modify: `crates/ggit-core/src/cli/mod.rs`, `crates/ggit-core/src/cli/log.rs`, `src-tauri/src/state.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/commands/app.rs`, `src/ipc/commands.ts`

**Interfaces:**
- `ggit_core::cli::env`:
  - `pub fn resolve_login_path(shell: Option<&Path>, timeout: Duration) -> Option<OsString>` — Unix: runs `<shell> -l -c 'printf "\n__GGIT_PATH__%s__GGIT_PATH__" "$PATH"'` (login, non-interactive), extracts between markers, timeout 3 s, `None` on any failure; Windows: `None`.
  - `pub fn effective_path(inherited: Option<OsString>, login: Option<OsString>) -> OsString` — login entries first, then inherited, then fallbacks (`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin` on Unix); de-duplicated preserving first occurrence.
- `GitCli` additions: `with_env(git: PathBuf, path_env: OsString, sink)` (children get `PATH = path_env`); `discover_in(path_env: &OsStr, sink)` (`which::which_in`); `pub struct GitInvocation { pub args: Vec<String>, pub stdin: Option<Vec<u8>> }`; `pub async fn run_invocation(&self, cwd: &Path, inv: &GitInvocation, repo_id: Option<&str>) -> Result<CommandOutput, GitError>`; default timeout 120 s (`GitError::Timeout`), `with_timeout(Duration)`; `cfg(windows)` `CREATE_NO_WINDOW`.
- `CommandLogEntry` gains `repoId: Option<String>`, `stdoutTruncated: bool`, `stderrTruncated: bool`; logged copies capped at 64 KiB each (returned `CommandOutput` stays complete).
- `AppState` git readiness becomes re-runnable: a `watch` channel of `GitStatusState = Probing | Missing | Ready(ReadyGit)`; `probe_git(&self)` (resolves the login PATH once at startup and caches it; discover + `--version`); `wait_git_ready() -> Option<ReadyGit>`; Tauri command `reprobe_git() -> AppInfo`.

- [ ] **Step 1: Failing tests:** `effective_path` ordering/dedup; `resolve_login_path` with a fake shell script (temp `#!/bin/sh` printing the marker format) returns the path; a fake shell sleeping 5 s → `None` within ~3 s; `run_invocation` with stdin: `git hash-object --stdin` of `"hello\n"` == `ce013625030ba8dba906f756967f9e9ca394464a`; timeout via a slow fake git script + `with_timeout(200ms)` → `GitError::Timeout`; log truncation at 64 KiB with flags set; `repoId` recorded; state: probe with a PATH lacking git → `Missing`, reprobe with git on PATH → `Ready`.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; `check:bindings`.
- [ ] **Step 5:** Commit `feat(core): login-shell PATH, re-runnable git probe, CLI stdin/timeout/log truncation`.

### Task 2.2: Session invalidation, generations, write lock, uniform errors (shell)

**Files:**
- Modify: `src-tauri/src/session.rs`, `src-tauri/src/commands/repo.rs`, `crates/ggit-core/src/repo/mod.rs`, `crates/ggit-core/src/repo/refs.rs`, `src/ipc/repo.ts`, `src/ipc/errors.ts`, `src/ipc/events.ts`
- Create: `src-tauri/src/events.rs`

**Interfaces:**
- `RepoSession`: `generation: AtomicU64` (starts at 1); `repo: RwLock<Arc<Repo>>` (re-opened on refs/config invalidation, ~0.4 ms); `graph: tokio::sync::Mutex<Option<Arc<CachedGraph>>>` built under the async mutex and tagged with the generation it was built for (a build that finishes for an older generation is discarded); `write_lock: tokio::sync::Mutex<()>`.
- `Sessions::invalidate(id, scope: InvalidateScope) -> Result<u64, AppError>`; `InvalidateScope { refs, worktree, config: bool }` — `refs || config` → re-open handle + drop graph; `worktree` only → bump generation.
- `GraphPage` gains `generation: u64`. `RefsSnapshot` gains `head: HeadState`.
- `AppError` gains `Git(GitError)` (keeps GitError's kinds). Event `repo-changed` payload `RepoChanged { repoId, generation, refs, worktree, config }` emitted after every invalidate.
- TS: `IpcErrorKind` string union in `src/ipc/errors.ts` covering every backend kind (later tasks extend it); `onRepoChanged(cb)`; `refreshRepository(id)` wrapper (full invalidate).

- [ ] **Step 1: Failing tests (session.rs):** `refs` invalidate → generation +1 and the next graph includes a commit made via TestRepo after open; an in-flight build for an old generation is not served after invalidate (test-only build hook); `get_refs().head` reflects a checkout after open; `config` invalidate makes a new remote/upstream visible; close during build doesn't panic; 8 concurrent `get_graph_page` after an invalidate build once (test counter).
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat(tauri): resettable repo sessions with generations and invalidation`.

### Task 2.3: Working-tree status (core)

**Files:**
- Create: `crates/ggit-core/src/status/mod.rs`, `crates/ggit-core/tests/status.rs`, `crates/ggit-core/examples/bench_status.rs`, `scripts/make-bench-worktree.sh`

**Interfaces:**
- `pub fn status(repo: &Repo) -> Result<WorkingStatus, RepoError>`:
  - `WorkingStatus { head: HeadState, upstream: Option<String>, ahead: u32, behind: u32, staged, unstaged, untracked, conflicted: Vec<StatusEntry>, isClean: bool }`.
  - `StatusEntry { path, oldPath: Option<String>, kind: "added"|"modified"|"deleted"|"renamed"|"typechange"|"untracked"|"conflicted" }`; a file changed in index and worktree appears in both `staged` and `unstaged`; lists sorted by path.
  - Untracked lists individual files (like `--untracked-files=all`), respecting `.gitignore`, `.git/info/exclude`, `core.excludesFile`.
  - `ahead/behind` vs upstream via merge-base; 0/0 without upstream.
  - Bare repo → `RepoError::Bare` (kind `bare`).

- [ ] **Step 1: Failing tests (oracle `git status --porcelain=v2 -z --untracked-files=all`):** clean; unstaged modify; staged add; staged + modified again (both lists); deleted (index / worktree); `git mv` rename; untracked file in a new nested dir; ignored excluded (`.gitignore` + `info/exclude`); unicode/space/leading-dash names; unborn HEAD with staged files; ahead/behind on a clone; merge conflict → conflicted; bare → `Bare`; exec-bit change (`#[cfg(unix)]`).
- [ ] **Step 2–4:** FAIL → implement (gix status: tree↔index + index↔worktree) → PASS; clippy.
- [ ] **Step 5:** Perf on a generated 50k-file tree; record in `docs/perf.md`; must be < 300 ms release (optimize if not).
- [ ] **Step 6:** Commit `feat(core): working-tree status via gitoxide`.

### Task 2.4: Working-copy diffs (core)

**Files:**
- Create: `crates/ggit-core/src/diff/worktree.rs`, `crates/ggit-core/tests/worktree_diff.rs`; Modify: `crates/ggit-core/src/diff/mod.rs`

**Interfaces:**
- `pub fn worktree_diff(repo: &Repo, path: &str, side: DiffSide) -> Result<FileDiff, RepoError>`; `DiffSide = "staged" (HEAD or empty tree → index) | "unstaged" (index → worktree) | "untracked" (empty → worktree)`. Same `FileDiff` shape and limits as commit diffs (8 MiB, 1.5 s, 5,000 lines, binary sniff, CRLF/no-newline, intra-line). Raw bytes; filters/autocrlf not applied (documented).
- `FileDiff` gains `noNewlineAtEof: { old: bool, new: bool }`.

- [ ] **Step 1: Failing tests (oracle `git diff` / `git diff --cached` -U3 headers + numstat):** unstaged modify; staged modify; staged in unborn repo; untracked; no trailing newline (flags); CRLF; deleted in worktree; binary.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy.
- [ ] **Step 5:** Commit `feat(core): staged, unstaged and untracked file diffs`.

### Task 2.5: Write operations as previewable plans (core)

**Files:**
- Create: `crates/ggit-core/src/ops/{mod.rs,index.rs,commit.rs,patch.rs}`, `crates/ggit-core/tests/ops.rs`

**Interfaces:**
- `pub struct OpPlan { pub invocations: Vec<GitInvocation>, pub risky: Option<RiskyConsequence> }`; UI-facing view `OpPlanView { planId, commands: Vec<CommandView { args: Vec<String>, stdinPreview: Option<String> /* first 20 lines, ≤ 4 KiB */ }>, risky }`; `RiskyConsequence = discardChanges { paths } | discardHunk { path, lines: u32 }`.
- Builders:
  - `plan_stage(paths)` → `git add -- <paths>` (covers deletions).
  - `plan_unstage(repo, paths)` → `git restore --staged -- <paths>`; unborn HEAD → `git rm --cached -r --quiet -- <paths>`.
  - `plan_stage_hunk(diff, hunk_index)` → `git apply --cached --whitespace=nowarn -` with a patch on stdin from `patch::build_patch(path, &hunk, no_newline, reverse=false)`; untracked file → full new-file patch (`new file mode 100644`).
  - `plan_unstage_hunk(staged_diff, hunk_index)` → `git apply --cached --reverse -`.
  - `plan_discard(repo, paths)` → tracked: `git restore --worktree -- <paths>`; untracked: `git clean -f -- <paths>`; `risky` set.
  - `plan_discard_hunk(unstaged_diff, hunk_index)` → `git apply --reverse -`; `risky` set.
  - `plan_commit(message, amend)` → `git commit --file=- [--amend]`, message on stdin; empty → `RepoError::EmptyMessage` (kind `emptyMessage`).
- `execute(cli, cwd, repo_id, &OpPlan) -> Result<Vec<CommandOutput>, GitError>` — sequential, stops at first failure.
- `classify_error(stderr) -> Option<&'static str>`: "Please tell me who you are" → `identityMissing`; "nothing to commit"/"no changes added" → `nothingToCommit`; `git apply` errors → `patchFailed`.

- [ ] **Step 1: Failing tests (real TestRepo; verify with porcelain v2 / `git diff --cached`):** stage/unstage incl. `-dash.txt`, `with space.txt`, `çalışma.txt`, nested untracked; unstage in unborn repo; stage hunk 2 of 3 → `git diff --cached` shows only it; same on CRLF and no-trailing-newline files; unstage hunk reverses exactly; stage hunk of an untracked file; discard file (tracked + untracked) and hunk; commit with a multi-line unicode message (`git log -1 --format=%B` equals it); amend keeps the tree; identity missing (isolated config, no user) → `identityMissing`; empty message → `emptyMessage`; exact `args` assertions for every plan.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat(core): previewable index, discard and commit operations`.

### Task 2.6: Filesystem watcher + plan-based write commands (shell)

**Files:**
- Create: `src-tauri/src/watcher.rs`, `src-tauri/src/commands/ops.rs`; Modify: `src-tauri/src/session.rs`, `src-tauri/src/lib.rs`, `src-tauri/Cargo.toml`, `src/ipc/repo.ts`

**Interfaces:**
- One recursive watcher per session (notify), debounce 150 ms. `pub fn classify(rel: &Path) -> Option<Scope>`: `.git/HEAD`, `.git/refs/**`, `.git/packed-refs` → refs; `.git/index` → worktree; `.git/config` → config; `.git/objects/**`, `.git/logs/**`, `*.lock`, other `.git/**` → ignore; everything else → worktree. Batch → `invalidate(scope)` → `repo-changed`. Watch failure → log + one `repo-watch-failed { repoId, message }`.
- Commands: `get_status(id)`, `get_worktree_diff(id, path, side)`, `plan_stage(id, paths)`, `plan_unstage(id, paths)`, `plan_stage_hunk(id, path, side, hunkIndex)`, `plan_unstage_hunk(id, path, hunkIndex)`, `plan_discard(id, paths)`, `plan_discard_hunk(id, path, hunkIndex)`, `plan_commit(id, message, amend)` → `OpPlanView`; `run_plan(id, planId) -> ExecResult { generation }`; `refresh_repository(id)`.
- `run_plan` executes only plans the backend issued (per-session `planId → OpPlan`, 5-minute TTL, single use); unknown/expired → kind `planExpired`; git not `Ready` → `gitUnavailable`; takes the write lock; after execution invalidates `{refs, worktree}` for a commit plan and only `{worktree}` for non-commit plans (stage, unstage, discard, hunk apply move no ref; a hook that does is caught by the watcher), and emits `repo-changed`. Hunk plans re-read the current diff in the backend.

- [ ] **Step 1: Failing tests:** `classify` table tests; real temp repo: touching a worktree file → worktree invalidate within 1 s; CLI commit → refs; writing under `.git/objects` → nothing; `run_plan` unknown/expired/reused planId → `planExpired`; git missing → `gitUnavailable`; two concurrent `run_plan`s serialize.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat(tauri): fs watcher, status/diff queries and plan-based write commands`.

### Task 2.7: UI plumbing — invalidation, git readiness, action runner with Command Preview (UI)

**Files:**
- Create: `src/features/repo/useRepoEvents.ts`, `src/features/actions/{useGitAction.ts,CommandPreviewDialog.tsx}`, `src/features/settings/store.ts`, `src/features/git/GitStatusBanner.tsx`, tests
- Modify: `src/features/repo/` invalidation helper from the Phase 1 fix wave, `src/features/graph/useGraphRows.ts`, `src/features/repo/useRefs.ts`, `src/features/graph/GraphView.tsx`, `src/app/store/tabs.ts` (drop `head`), `src/app/AppShell.tsx`, i18n

**Interfaces:**
- `invalidateRepo(repoId, scope)`: worktree → `['status', repoId]`, `['worktreeDiff', repoId, …]`; refs/config → also remove `['graph', repoId, …]` and invalidate `['refs', repoId]`. Graph page key `['graph', repoId, graphGeneration, page]`; `useRepoGeneration(repoId)` keeps `max(seen graphGeneration)` from `repo-changed` events and page responses (monotonic — events can arrive out of order); a page is refetched only when its `graphGeneration` < current. Worktree-only events never touch graph queries. `findCommitRow` results carry `graphGeneration` and are ignored if older than current.
- HEAD comes from `refs.head` (not `tab.head`).
- `useRepoEvents()` mounted once in App (repo-changed, repo-watch-failed → one toast with Refresh).
- `useSettings` persisted `ggit.settings.v1`: `{ showCommandPreview: true }`.
- `useGitAction().run(makePlan: () => Promise<OpPlanView>, opts?)`: risky → `RiskyActionDialog` (translated consequence; Cancel focused) even when preview is off; else preview on → `CommandPreviewDialog` (monospace `git …` lines, collapsible stdin preview, "Don't show again"); → `runPlan(planId)` → success toast / kind-specific translated error toast with expandable stderr. Resolves `ExecResult | null`. Disabled unless git is `ready`.
- `GitStatusBanner` in the repo view when git is `missing` (Retry → `reprobeGit()`) or `probing`.

- [ ] **Step 1: Failing tests:** refs event → graph queries replaced under the new generation; HEAD badge follows `refs.head`; preview on shows `git add -- a.txt` and Run calls `runPlan(planId)`; preview off runs directly; risky dialog shows even with preview off; `identityMissing` → translated toast; git missing → actions disabled + banner; settings persistence.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Commit `feat(ui): repo invalidation, git readiness and previewable git actions`.

### Task 2.8: Changes panel, WIP row, shared virtualized file list (UI)

**Files:**
- Create: `src/features/changes/{ChangesPanel.tsx,ChangesPanel.module.css,useStatus.ts}`, `src/design/FileList/` (shared, virtualized), tests
- Modify: `src/features/commit-detail/*` (shared list + 100 ms selection debounce), `src/features/graph/GraphView.tsx` (WIP row), `src/features/commit-detail/DiffView.tsx` (worktree diffs + hunk actions), `src/app/AppShell.tsx`, i18n

**Interfaces:**
- WIP row: when `status.isClean` is false, a pseudo-row at the top of the graph (label with counts, dashed node; when HEAD is the top commit it sits in HEAD's lane, otherwise in its own free lane with a dashed connector down to HEAD's node that never overlays other commits); selecting it (`"WIP"`) shows `ChangesPanel` in the detail region.
- `ChangesPanel`: Unstaged (incl. untracked) and Staged sections with counts and Stage All / Unstage All; rows with status icon, path (dir muted), hover/focus actions Stage/Unstage and Discard (risky); Space toggles stage on the focused row; Shift/⌘ multi-select for batch actions; conflicted files listed read-only with a note; Refresh IconButton.
- Shared `FileList` virtualized above 200 rows, used by Changes and commit detail. Commit-detail query debounced 100 ms on selection change.
- DiffView for worktree files: per-hunk buttons — unstaged: Stage hunk, Discard hunk (risky); staged: Unstage hunk; untracked: Stage hunk / Stage file. After an action the diff refetches and keeps scroll near the acted hunk.

- [ ] **Step 1: Failing tests:** WIP row only when dirty; selecting it shows ChangesPanel; Stage button runs `planStage([path])` via `useGitAction`; Space stages; multi-select Discard shows the risky dialog listing all paths; Stage hunk calls `planStageHunk(path, "unstaged", i)`; FileList with 1,000 entries renders < 100 rows; 5 rapid commit selections → 1 `getCommitDetail`.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Visual check (headless Chrome, mocked IPC, both themes), screenshots to the scratchpad.
- [ ] **Step 6:** Commit `feat(ui): changes panel with file and hunk staging`.

### Task 2.9: Commit composer (UI)

**Files:**
- Create: `src/features/changes/{CommitComposer.tsx,CommitComposer.module.css}`, tests; Modify: `src/features/changes/ChangesPanel.tsx`, i18n

**Interfaces:**
- Summary field with a counter (warning after 50 chars, danger after 72); Description textarea; Amend toggle (prefills from HEAD's message, restores the draft when toggled off); Commit button + ⌘Enter / Ctrl+Enter; disabled when the summary is empty, or nothing is staged and not amending. Draft kept per repo in memory (zustand, not persisted).
- Runs `planCommit(summary + (description ? "\n\n" + description : ""), amend)` via `useGitAction`; success → clear draft, toast "Committed <shortId>", select the new HEAD commit.
- `identityMissing` → inline help under the composer showing the two `git config --global` commands (copyable); interactive identity setup is Phase 6.

- [ ] **Step 1: Failing tests:** disabled states; ⌘Enter commits; message assembly; amend prefill/restore; counter thresholds; success clears draft + selects HEAD; identityMissing inline help.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Commit `feat(ui): commit composer with amend`.

### Task 2.10: Per-repo Command Log + manual check list

**Files:**
- Modify: `src/features/command-log/*`, i18n; Create: `docs/manual-checks.md`

**Interfaces:**
- Command Log shows the active repo's entries by default with an "All repositories" toggle (repo name shown when on); truncated entries show a marker.
- `docs/manual-checks.md`: checklist + results table for the human in the release app — open repo; edit a file in an editor → WIP row within 1 s; stage a hunk; commit; graph updates; Command Log shows the commands; copy SHA; AX dump; time-to-first-rows on the bench repo; Finder/Dock launch uses Homebrew git (Command Log shows the git path/version).

- [ ] **Step 1: Failing tests:** active-repo filter; All toggle; truncated marker.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** If the screen is unlocked, end-to-end via the AX tree (modify a file → WIP row + Changes list); else record "not verifiable" in the report.
- [ ] **Step 6:** Commit `feat(ui): per-repo command log and manual check list`.

## Dependency order
2.1 → 2.2 → 2.3 → 2.4 → 2.5 → 2.6 → 2.7 → 2.8 → 2.9 → 2.10 (strictly sequential).

### Task 2.6b: Linux watcher without recursive inotify (shell)

Added after the Task 2.6 review. On Linux (`notify` `WatcherKind::Inotify`) a recursive watch costs one inotify watch per directory (default `max_user_watches` 8192 on older kernels, shared per user), watches `.git/objects` and ignored trees for nothing, and fails entirely if a directory disappears mid-walk.

**Files:** Modify `src-tauri/src/watcher.rs` (platform strategy), tests; Docker verification script `scripts/linux-check.sh` (Debian 12 image: build + `cargo test -p ggit` watcher tests).

**Interfaces:**
- Strategy selected by watcher kind: FSEvents/Windows → one recursive watch on the root (+ the 2.6 ignore filter). Inotify → own directory set: every non-ignored directory plus directories holding tracked files (walked with the same ignore matcher), each `NonRecursive`; git dir `NonRecursive` (HEAD, index, config, packed-refs) + `refs/` recursive; never `objects/`/`logs/`.
- `Create(dir)` of a non-ignored directory → add watch, then scan it (close the race), mark worktree dirty. `.gitignore` change → diff old/new set, add/remove watches. Vanished directories during the walk are skipped, never fatal.
- `ENOSPC` (watch limit) → fall back to git-dir-only watching (commits, staging, branches stay live) and emit `repo-watch-failed` with a translated-ready message saying worktree edits need manual refresh.
- Watcher start retried once after 2 s on failure.

- [ ] **Step 1: Failing tests:** pure set-computation function (tree + ignore rules → directory set) table tests; on Linux (Docker): new nested dir created after start → edit inside it detected; ignored `node_modules/` creates no watches; simulated ENOSPC (inject via a test seam) → fallback + event.
- [ ] **Step 2–4:** FAIL → implement → PASS (macOS natively; Linux via `scripts/linux-check.sh`).
- [ ] **Step 5:** Commit `feat(tauri): non-recursive inotify watcher strategy for Linux`.

### Task 2.8b: Bounded argv for path lists (core + UI)

Added during Task 2.8. Stage All / Unstage All / Discard on a large working tree sends every path in one invocation; `git add -- <50k paths>` exceeds `ARG_MAX` on macOS/Linux and the ~32K-character command line on Windows. `git clean` has no `--pathspec-from-file`, so chunking is the uniform route.

**Files:** Modify `crates/ggit-core/src/ops/index.rs` (+ `ops/mod.rs` if shared), `crates/ggit-core/tests/ops.rs`; `src/features/actions/CommandPreviewDialog.tsx` (+ test), i18n.

**Interfaces:**
- `ops::ARGV_PATH_BUDGET: usize = 24 * 1024` — max total bytes of path arguments (each path's UTF-8 length + 1) per invocation, chosen to fit Windows with headroom. `plan_stage`, `plan_unstage` (both branches) and `plan_discard` (restore and clean separately) split their path list into consecutive invocations, each carrying the same fixed args, `--`, and a chunk that fits the budget; order preserved; a single path longer than the budget still goes alone.
- Run-time fingerprint/rebuild from Task 2.6 must produce byte-equal invocations for the same input (chunking is deterministic).
- `execute` already stops at the first failure; nothing new.
- Command Preview: a plan with more than 3 invocations, or a command with more than 50 path arguments, shows a collapsed form — the first command's fixed args and first 50 paths, then a muted "+N more paths in M commands" line — with Copy copying the full exact text of every command. Below that threshold nothing changes.

- [ ] **Step 1: Failing tests:** 5,000 paths of 40 bytes → `plan_stage` yields ≥ 2 invocations, each path-arg total ≤ budget, concatenated paths equal the input; real TestRepo with 3,000 untracked files → Stage All then porcelain shows all staged; discard of mixed tracked/untracked large lists; a 30 KiB path alone in its own invocation; preview collapses at 51 paths and copies the full text.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `fix(core): split long path lists across git invocations`.
