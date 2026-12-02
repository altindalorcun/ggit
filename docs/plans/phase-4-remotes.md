# Phase 4 — Remotes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user can clone and init repositories, fetch all remotes, pull, and push (with upstream setup and a Risky force-with-lease). Network operations show live progress and can be cancelled. When git needs a password, passphrase or host-key confirmation, ggit asks in-app. A pull on diverged history offers Merge or Rebase, with "remember my choice".

**Architecture:**
- Network Actions are backend plans, like every other write, with one difference: they run through a streaming runner. That runner emits `op-progress` events, can be cancelled, and uses an inactivity timeout instead of a fixed one.
- Credentials stay with git (credential helpers, ssh-agent). When git needs input, it runs ggit's own binary in askpass-helper mode. That helper relays the prompt over a per-launch local socket to the running app, which shows a dialog and sends the answer back.
- Each repo has a network lock, so only one network operation runs per repo at a time. Fetch and push take only the network lock. Pull also takes the repo write lock, because it changes the worktree.
- Clone and init are not bound to a repo. They run in a session-less runner and open a Repository Tab on success.

**Tech Stack:**
- git CLI (`clone`, `init`, `fetch`, `pull`, `push`, `remote`, `config`)
- tokio process with streamed stderr
- the `interprocess` crate for local sockets (Unix domain socket on macOS/Linux, named pipe on Windows)
- gix for config/ref reads
- React, TanStack Query and zustand

**Spec:** [../SPEC.md](../SPEC.md):
- §1 item 1: clone (URL + destination), init.
- §1 item 7: fetch (all), pull, push with upstream setup, force-with-lease (Risky). Pull obeys `pull.rebase`/`pull.ff`; if those are unset it uses `--ff-only`, and on divergence a dialog offers Merge or Rebase with "remember my choice".
- §1 item 9: auth via system git, plus an in-app askpass prompt.
- §1 item 17: no network calls except those git makes.
- §2: long operations stream progress via events.
- §3: toolbar Pull, Push and Fetch; progress for network ops.
- ADR-0002.

## Global Constraints

- **Writes go through the CLI.** Every git invocation goes through `GitCli` with args as a vector (never a shell) and is recorded in the Command Log. No writes through gix.
- **Network-safety flags.** Network invocations add `-c protocol.ext.allow=never`. `GIT_TERMINAL_PROMPT=0` stays set, so git never reads the terminal.
- **The UI sends parameters, never argv.** Clone/init take a URL or path parameter, validated in the backend:
  - A URL or path that starts with `-` is rejected.
  - `ext::` URLs are rejected.
  - A clone destination must not exist, or must be an empty directory.
  - `--` precedes URL/path arguments where git accepts it.
- **Secrets are never stored or logged by ggit.** A secret never appears in the Command Log, in toasts, or in any log file, and never crosses IPC except in the single `answer_askpass` call. The askpass socket is per-launch, sits in a private directory (0700 on Unix), and requires a random 32-byte token that is compared in constant time.
- **Risky Actions** (force-with-lease push) use `RiskyActionDialog` stating exactly what will be overwritten on the remote. Command Preview applies to every Action.
- **Network operations** are cancellable from the UI and show progress. The inactivity timeout is 5 minutes with no output, and it is paused while an askpass prompt is open. Cancel sends SIGTERM to the process group; if the group is still alive after 2 s, it sends SIGKILL. On Windows, cancel kills the process tree.
- **Performance:** status refresh stays under 300 ms for a 50k-file tree, including on diverged branches (Task 4.0). Idle CPU ≈ 0. There is no automatic background fetch.
- **Cross-layer rules carried from Phase 3:**
  - `ggit-core` has no `tauri` dependency.
  - Never hold a std lock across `.await`.
  - New error kinds are variants of the one `ErrorKind`, with en + tr copy (formal "siz" register for prose).
  - UI strings go through i18n.
  - Ref and remote names shown in the UI pass through `escapeHidden`.
  - TS strict, no `any`.
  - Windows-ready.
- Commit only the paths you touched. Use Conventional Commits, with the commit trailer exactly as in the implementer contract.

## Review Focus

1. **Wrong password or cancelled prompt.** The operation ends with a clear translated error (`authFailed` / `cancelled`). Nothing hangs. The secret never appears in the Command Log or the Details text. *(Task 4.2 test, Task 4.4 test)*
2. **Pull on diverged history with `pull.rebase`/`pull.ff` unset.** It fails cleanly with `pullDiverged` and the worktree is untouched. The dialog offers Merge or Rebase. "Remember" writes the repo-local config. When the config is set, ggit respects it and shows no dialog. *(Task 4.3 test, Task 4.5 test)*
3. **Cancelling a clone or fetch midway.** The whole process tree is gone, and a partial clone directory that ggit created is removed. A directory that existed before is never removed. The UI returns to idle. *(Task 4.1 test, Task 4.4 test)*
4. **Push cases:**
   - A branch without an upstream gets `--set-upstream` to the chosen remote.
   - A non-fast-forward rejection gives `pushRejected`, with a "Pull first" action.
   - Force-with-lease states how many remote commits will be overwritten, and refuses (`planExpired` / git's stale-info error) if the remote-tracking ref moved since the preview.
   - *(Task 4.3 test, Task 4.4 test)*
5. **Hostile or odd inputs:**
   - A URL starting with `-`, or an `ext::` URL, is rejected before git runs.
   - A destination that is non-empty, or under an existing repo's `.git`, is refused.
   - Paths with spaces and Turkish characters work.
   - A remote name that is shown in a prompt is escaped.
   - *(Task 4.3 table test, Task 4.6 test)*

---

### Task 4.0: Status without history walks (core)

Carried from the Phase 3 final review. `status()` computes HEAD's ahead/behind with an uncapped rev-walk on every status refresh, so a branch far from its upstream breaks the 300 ms status budget.

**Files:** Modify `crates/ggit-core/src/status/mod.rs` and its consumers (`src-tauri`, the UI places that read `status.ahead`/`behind`), plus tests and `docs/perf.md`.

**Interfaces:**
- `WorkingStatus` keeps `upstream: Option<String>`. Drop `ahead`/`behind` from it.
- UI places that showed HEAD's divergence read it from the Phase 3 `branch_divergence` query, a memoized background read. They find HEAD's branch entry there.
- The status oracle test (porcelain v2 `--branch`) stops comparing `ab`.

- [ ] **Step 1: Failing tests:**
  - On the diverged bench layout (HEAD ~95k behind its upstream), `status()` stays under the 300 ms budget in a release-mode timing test, gated `#[ignore]` like the existing bench tests. Record the measurement in `docs/perf.md`.
  - A unit test asserts `status()` performs no rev-walk, via the same test seam the divergence cache uses.
  - The UI still shows HEAD's ↑/↓ wherever it did before, now sourced from divergence.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `perf(core): status no longer walks history for ahead/behind`.

### Task 4.0b: Open another repository while one is open (UI)

Found by the automated manual-check run. Once a Repository Tab is open, nothing lets the user open a second repository: Open and Recent appear only on the Welcome Screen, and the palette has no Open action. Spec §1.1 requires multiple Repository Tabs.

**Files:** Modify `src/app/TabBar.tsx`, `src/app/store/tabs.ts`, `src/app/AppShell.tsx`, `src/app/shortcuts.ts`, and the Action registry/palette (`src/features/actions/`, `src/features/palette/`). Also modify `src/features/graph/GraphView.tsx` (row accessible names) and i18n, plus tests.

**Interfaces:**
- **TabBar "+" button** (IconButton, tooltip "New Tab", shortcut Mod+T) opens a new empty tab that shows the Welcome Screen.
  - Opening, cloning or creating a repository from that tab turns it into a Repository Tab.
  - Opening a repository that is already open in another tab focuses that tab, and the empty tab closes.
  - An empty tab is not persisted across relaunch.
- **App-level Actions:** "Open Repository…" (Mod+O) is available in the palette in every state. Task 4.6 adds "Clone Repository…" and "New Repository…" next to it.
- **Graph rows** get an accessible name: "<subject>, <author>, <relative date>, <short id>" plus ref names (escaped). Screen readers then announce a row as one unit.

- [ ] **Step 1: Failing tests:**
  - With one repo tab open, "+" adds a Welcome tab, and opening a repo there turns it into a repo tab.
  - Opening an already-open repo focuses the existing tab.
  - Mod+T and Mod+O work, and Mod+O is listed in the palette.
  - An empty tab is not restored after a restore cycle.
  - A graph row's accessible name contains its subject and short id.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint + prettier.
- [ ] **Step 5:** Commit `feat(ui): open more repositories from a new tab; named graph rows`.

### Task 4.0c: Fixes from the manual-check run (core + UI)

These come from the automated manual-check run (M11 and M20 failed on macOS and Linux) and the issues it found along the way.

**Files:** Modify:
- `crates/ggit-core/src/ops/branch.rs` (remote checkout)
- `src/design/FileList/`, `src/design/primitives/Dialog/`, `src/features/actions/` (return focus)
- `src/features/merge/MergeBanner.tsx`
- `src/design/primitives/Toast/`
- `src/features/palette/`
- the Action registry (Command Preview toggle)
- `docs/manual-checks.md` (M14 identity note)
- tests

**Interfaces:**
1. **M20, remote checkout name.** Checking out `team/alpha/feature/x` ran `git switch --track team/alpha/feature/x`. git's own DWIM strips only the first path component, so the local branch was named `alpha/feature/x`.
   - `plan_checkout(Remote)` must pass the local name it derived itself: `git switch -c <branch> --track <full_name>`.
   - The `<branch>` name is validated with `check_ref_name`, and existence is checked first: if it exists, run `git switch <branch>` as before.
   - Test: remote `team/alpha` with `feature/x` creates local `feature/x` whose `@{u}` is `team/alpha/feature/x`. Plain `origin/feat` still gives `feat`.
2. **M11, focus after a dialog-driven row action.** On WKWebView and WebKitGTK, focus falls back to the main region instead of a neighbouring row in two cases: Space on a Changes row followed by Run in the Command Preview, and Discard confirmed in the Risky dialog. The row or button that opened the dialog no longer exists when the dialog closes.
   - **Ruling: a dialog's return target can be a resolver, not only an element.**
     - `useGitAction().run` accepts an optional `returnFocus?: () => HTMLElement | null`, which is passed through to `GitActionHost`'s dialogs.
     - `FileList` supplies a resolver that, at close time, returns the row now at the acted row's index, clamped, in the same section; if that section is empty, the nearest row in the other section; if the list is empty, the list itself.
     - The resolver is called after the write's refresh settles, so the list has re-rendered. Otherwise it falls back to the stored element.
   - The same mechanism fixes the Abort Merge focus loss: when the banner disappears, focus goes to the graph grid.
   - Also fix the follow-on case: after a Discard, Unstage moved focus into the wrong section.
   - Tests:
     - preview-on Space-stage returns focus to the neighbour;
     - Discard confirm returns focus to the neighbour;
     - the last row in a section moves focus to the other section;
     - abort merge returns focus to the grid.
3. **Command Preview can't be turned back on** once "Don't show this again" is ticked. Settings arrive in Phase 6. Until then, add a palette Action "Show Command Preview Before Running" with a checked state (en + tr), shown in the palette in every state.
4. **Toasts that carry an action** (e.g. checkout conflict → "Stash changes") stay until dismissed. They do not auto-dismiss. Toasts without an action keep the current timing.
5. **Palette going back a step** restores the highlighted item the user had on that step, not the first row.
6. **`docs/manual-checks.md` M14:** note that an empty global config may still let git invent an identity from the hostname. Set `user.useConfigOnly=true` in the scratch global config to reproduce "Please tell me who you are".

- [ ] **Step 1: Failing tests** for each item above.
- [ ] **Step 2–4:** FAIL → implement → PASS (cargo + npm full set).
- [ ] **Step 5:** Commit `fix: remote checkout keeps the branch name; focus returns to a neighbour after dialogs; preview toggle`.

### Task 4.1: Streaming runner, cancellation and progress (core)

**Files:** Create `crates/ggit-core/src/cli/stream.rs` and `crates/ggit-core/tests/cli_stream.rs`. Modify `crates/ggit-core/src/cli/mod.rs`.

**Interfaces:**
- `pub struct Progress { pub phase: String, pub percent: Option<u8>, pub text: String }`, ts-rs exported.
- `pub fn parse_progress(line: &str) -> Option<Progress>`.
  - It splits git's stderr on both `\r` and `\n`.
  - It recognizes git's `<phase>: <pct>% (<n>/<m>)` lines, plus `remote: <phase>: <pct>% …` and `remote:` without a percentage.
  - Unknown lines give `None` and still go to the log.
- `GitCli::run_streaming(&self, cwd: Option<&Path>, inv: &GitInvocation, opts: StreamOpts, on_progress: impl FnMut(Progress) + Send) -> Result<CommandOutput, GitError>`.
  - `StreamOpts { inactivity: Duration /* 5 min */, cancel: CancellationToken, env: Vec<(OsString, OsString)>, paused: Arc<AtomicBool> /* askpass open → inactivity clock paused */, repo_id: Option<String> }`.
  - Runs in its own process group (Unix) or a job object (Windows; `TODO(windows)` acceptable if guarded and documented).
  - On cancel: SIGTERM the group; if it is still alive after 2 s, SIGKILL. The result is `GitError::Cancelled`.
  - On inactivity: the same kill sequence, then `GitError::Timeout`.
  - The Command Log entry is written once, at the end, with the full args, exit code and truncated output. Progress lines are de-duplicated: keep only the last of each `\r` run.
- Network invocations get `-c protocol.ext.allow=never` from a helper, `network_args(args) -> Vec<String>`, used by every Phase 4 builder.
- New error kinds, each with en/tr copy: `cancelled`, `authFailed`, `hostUnreachable`, `repoNotFound`, `pushRejected`, `pullDiverged`, `staleLease`, `destinationNotEmpty`, `invalidUrl`, `noRemote`, `noUpstream`.

- [ ] **Step 1: Failing tests:**
  - A `parse_progress` table covering real git samples: "Receiving objects:  45% (450/1000), 1.2 MiB | 2.0 MiB/s", "remote: Counting objects: 100% (5/5), done.", "Resolving deltas: 100% (3/3), done.", and a bare "remote: Enumerating objects: 5".
  - A fake git script prints progress with `\r`; the callback receives ordered updates and the log keeps only final lines.
  - Cancel during a `sleep 30` fake gives `Cancelled` within about 2.5 s, and the grandchild is gone (check by pid).
  - Inactivity of 300 ms in the test config gives `Timeout`. Setting `paused` prevents the timeout.
  - `network_args` prepends the protocol flag.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat(core): streaming git runner with progress, cancel and inactivity timeout`.

### Task 4.2: In-app askpass (shell)

**Files:**
- Create `src-tauri/src/askpass.rs` (server + helper client) and `src-tauri/tests/askpass.rs`.
- Modify `src-tauri/src/main.rs`: before Tauri starts, if `GGIT_ASKPASS_SOCKET` is set, run helper mode and exit.
- Modify `src-tauri/src/lib.rs`, `src-tauri/src/state.rs`, `src/ipc/commands.ts`, `src/ipc/events.ts`.
- Modify `Cargo.toml` (`interprocess`).

**Interfaces:**
- **Server.**
  - Started once at app start.
  - Listens on a local socket at `<app runtime/cache dir>/askpass-<random>/sock`. The directory is created 0700 on Unix; on Windows the pipe is named `ggit-askpass-<random>`.
  - Accepts one request per connection, as a JSON line: `{token, opId, prompt}`.
  - It emits a Tauri event `askpass-prompt { requestId, opId, repoId: Option, kind: "secret" | "text" | "confirm", prompt }` and waits for `answer_askpass(requestId, answer: Option<String>)`.
  - It replies `{ok, answer}` and drops the answer from memory right after replying, zeroizing it where practical.
  - Kind detection from the prompt text:
    - `confirm`: contains "(yes/no" (ssh host-key confirmation).
    - `text`: starts with "Username".
    - otherwise `secret`.
- **Helper mode** (`ggit` binary with `GGIT_ASKPASS_SOCKET`, `GGIT_ASKPASS_TOKEN` and `GGIT_ASKPASS_OP` set):
  - Reads the prompt from argv[1], connects, sends the request.
  - On `ok`, prints the answer + `\n` to stdout and exits 0. On cancel or error, exits 1.
  - It writes nothing to stderr except a generic line.
- **Env** for every network invocation, as `StreamOpts.env`:
  - `GIT_ASKPASS` and `SSH_ASKPASS` = the current executable path.
  - `SSH_ASKPASS_REQUIRE=force`.
  - `DISPLAY` set to `:0` only if unset and the platform is not Windows (older OpenSSH needs it).
  - `GGIT_ASKPASS_SOCKET`, `GGIT_ASKPASS_TOKEN`, and `GGIT_ASKPASS_OP=<planId>`.
  - These env values are not recorded in the Command Log entry. The log records args only, as today.
- **Pausing.** While a prompt for `opId` is open, that op's `paused` flag is true.
- **Timeouts.** An unanswered prompt times out after 5 minutes and counts as a cancel. Closing a repo tab cancels its pending prompts.
- **Requests without a valid token** are rejected and never emitted. Compare tokens in constant time.

- [ ] **Step 1: Failing tests:**
  - Helper round-trip: the server answers "s3cret". A fake git script runs `"$GIT_ASKPASS" "Password for 'https://x@host': "` and its captured output equals "s3cret".
  - Cancel: `answer None` → the helper exits 1.
  - A wrong token is rejected with no event.
  - Kind detection table.
  - The Command Log entry for the fake git contains neither the secret nor the token.
  - The inactivity clock is paused while the prompt is open: a 300 ms inactivity setting with a 600 ms answer delay still succeeds.
  - Linux run via `scripts/linux-check.sh`.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat(tauri): in-app askpass bridge for git and ssh prompts`.

### Task 4.3: Remote plans: fetch, pull, push, remotes, clone, init (core)

**Files:** Create `crates/ggit-core/src/ops/remote.rs`, `crates/ggit-core/src/ops/clone.rs` and `crates/ggit-core/tests/ops_remote.rs`. Modify `crates/ggit-core/src/ops/mod.rs` (`OpKind::Fetch | Pull | Push | Remote | Clone | Init`; `classify_error` per kind).

**Interfaces.** Builders return `Result<OpPlan, RepoError>`. Every network invocation goes through `network_args`, and every builder calls `ensure_idle` except where noted.

**Fetch:** `plan_fetch_all(repo)` → `git fetch --all --progress`. Prune follows the user's `fetch.prune` config.

**Pull:** `plan_pull(repo, mode: PullMode)` with `PullMode = Configured | FfOnly | Merge | Rebase`.
- Configured: if `pull.rebase` or `pull.ff` is set (read via gix), run `git pull --progress`. Otherwise run `git pull --ff-only --progress`.
- Merge: `git pull --no-rebase --progress`.
- Rebase: `git pull --rebase --progress`.
- `noUpstream` if HEAD's branch has no upstream. `operationInProgress` while an operation is running.

**Remember the pull choice:** `plan_remember_pull(repo, rebase: bool)` → `git config --local pull.rebase <true|false>`.

**Push:** `plan_push(repo, remote: Option<&str>, force_with_lease: bool)`.
- With an upstream: `git push --progress <remote> <branch>:<upstream-branch>`.
- Without one: `git push --progress --set-upstream <remote> <branch>`. The remote is the parameter, or the only configured remote; with several remotes and none given → `noRemote`.
- Force: `--force-with-lease=<refs/heads/upstream-branch>:<expected-oid>`, where expected-oid is the current remote-tracking oid.
  - `risky = OverwriteRemote { remote, branch, commits }`, where `commits` is the number of commits on the remote-tracking ref that are not in the local branch, capped like `unique_commit_count`.
- Remote names are validated: they must exist in config.

**Remotes:**
- `plan_add_remote(repo, name, url)`: `git remote add -- <name> <url>`. `name` passes a remote-name check (`check_ref_name` rules on `refs/remotes/<name>/x`, no `/` at either end). `url` passes `check_url`.
- `plan_remove_remote(repo, name)`: `git remote remove -- <name>`, not risky. Remote-tracking refs go; no local data is lost.

**Rebase abort:** `plan_rebase_abort(repo)`.
- `git rebase --abort`, only while `operation == rebasing` (otherwise `notRebasing`, a new kind).
- `risky = AbortRebase { changed, conflicted }`, counted like `AbortMerge`.
- The MergeBanner gets an Abort for rebasing too.

**URL check:** `pub fn check_url(url: &str) -> Result<(), RepoError>` rejects:
- an empty URL;
- a leading `-`;
- `ext::` (any case);
- ASCII control characters.

It accepts `https://`, `http://`, `ssh://`, `git://`, `file://`, scp-like `user@host:path`, and local paths.

**Clone:** `plan_clone(url, dest: &Path, parent_must_exist: bool) -> Result<(OpPlan, CloneDest), RepoError>`.
- Runs `git clone --progress -- <url> <dest>`.
- Fails with `destinationNotEmpty` if `dest` exists and is not an empty directory.
- `CloneDest { path, created_by_us: bool }` tells the caller whether it may remove a partial clone on cancel or failure.

**Init:** `plan_init(dir)` → `git init -- <dir>`, using git's `init.defaultBranch`. A dir that is already a repository root → `refExists`-style `alreadyRepository` (a new kind).

**Error classification** (`classify_error`), each needle anchored per line where git prints it at line start:
- "Authentication failed" / "Permission denied (publickey" / "could not read Username" → `authFailed`.
- "Could not resolve host" / "Connection refused" / "Connection timed out" / "unable to access" → `hostUnreachable`.
- "Repository not found" / "does not appear to be a git repository" → `repoNotFound`.
- "! [rejected]" with "(non-fast-forward)" or "(fetch first)" → `pushRejected`.
- "stale info" → `staleLease`.
- "Not possible to fast-forward" / "fatal: Not possible to fast-forward, aborting." / "Need to specify how to reconcile divergent branches" → `pullDiverged`.
- `CONFLICT (` → `mergeConflict`.

- [ ] **Step 1: Failing tests.** All of these run on real repos with local bare remotes (`file://` and plain paths), with exact `args` asserted:
  - fetch-all updates remote-tracking refs.
  - Pull fast-forward.
  - Pull on diverged history with config unset → `pullDiverged`, and HEAD and the worktree are unchanged.
  - Pull with `pull.rebase=true` set → it rebases with no error.
  - Pull Merge / Rebase variants.
  - `plan_remember_pull` writes local config.
  - Push with an upstream; push without one sets it (`@{u}` resolves after).
  - Push non-fast-forward → `pushRejected`.
  - Force-with-lease overwrites, and `OverwriteRemote.commits` equals the remote-only count.
  - Force-with-lease after the remote moved: another clone pushes a new commit, and we don't fetch. The plan's lease uses our stale remote-tracking oid, so git refuses → `staleLease`, and the remote still has the other clone's commit.
  - Add/remove remote, including a name with `/` (`team/alpha`).
  - `check_url` table:
    - accepted: `https://h/r.git`, `git@h:r.git`, `/tmp/a b/ç`
    - rejected: `-u`, `ext::sh -c x`, `EXT::x`, `""`, a URL containing `\u{7}`
  - Clone into a new dir (`created_by_us` true); into an existing empty dir (false); into a non-empty dir → `destinationNotEmpty`.
  - Init a new dir; init an existing repo → `alreadyRepository`.
  - Rebase abort during a conflicting rebase restores HEAD.
  - The classification table, with real-git samples where producible locally (rejected push, diverged pull) and sample strings for network/auth messages.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat(core): previewable fetch, pull, push, remote, clone and init operations`.

### Task 4.4: Network operation execution and commands (shell)

**Files:** Modify `src-tauri/src/ops.rs`, `src-tauri/src/session.rs`, `src-tauri/src/commands/ops.rs` and `src-tauri/src/lib.rs`. Create `src-tauri/src/netops.rs`. Modify `src/ipc/repo.ts` and `src/ipc/events.ts`.

**Interfaces:**
- **Repo-bound plan commands**, each returning `OpPlanView`:
  - `plan_fetch_all(id)`
  - `plan_pull(id, mode)`
  - `plan_remember_pull(id, rebase)`
  - `plan_push(id, remote: Option<String>, forceWithLease: bool)`
  - `plan_add_remote(id, name, url)`
  - `plan_remove_remote(id, name)`
  - `plan_rebase_abort(id)`
- **Read command:** `check_url(url) -> UrlCheck { ok, reason }`, which wraps core `check_url`. Task 4.6's clone dialog uses it.
- **Session-less plan commands:** `plan_clone(url, dest)` and `plan_init(dir)`. They return `OpPlanView` with `planId` in a global registry.
  - `run_detached_plan(planId) -> DetachedResult { repoPath: String }` runs them.
  - On success the UI opens the path as a Repository Tab.
  - On a clone that is cancelled or fails with `created_by_us`, it removes the destination directory. That directory has been verified to contain only what git created inside the dir it made; use `remove_dir_all` on the exact path recorded at plan time and never follow symlinks out of it.
- `run_plan(id, planId)` routes network kinds through `run_streaming`:
  - **Locking:**
    - It takes the per-repo **network lock**, a tokio mutex. A second network op on the same repo gives `busy`.
    - Pull also takes the write lock for its whole run. Fetch and push do not take the write lock.
  - **Progress:** it emits `op-progress { planId, repoId: Option, progress: Progress }`, throttled to at most 10 per second per op.
  - **Cancel:** `cancel_plan(planId)` cancels a running network op, whether repo-bound or detached, and returns immediately. The op's own `run_plan` then resolves with `cancelled`.
- **Fingerprints:**
  - Push and force push: `Fingerprint::Refs` pins the local branch oid and the remote-tracking oid, with rebuild-and-compare (Phase 3 mechanism).
  - Pull: HEAD symbolic + oid.
  - Fetch: none.
  - Remove/add remote: rebuild-and-compare.
- **Invalidation:**
  - Fetch and push: `{refs}` (remote-tracking refs move).
  - Pull: `{refs, worktree}`, also on a `mergeConflict` error.
  - Remote add/remove: `{refs, config}`.
- **Askpass link:** `GGIT_ASKPASS_OP` is the planId. The server pauses that op's inactivity clock while its prompt is open, and `cancel_plan` also cancels that op's open prompt.

- [ ] **Step 1: Failing tests:**
  - Fetch over a local bare remote emits at least one progress event and invalidates `{refs}`.
  - A second fetch while one runs → `busy`.
  - Stage during fetch is allowed (no write lock); stage during pull waits.
  - Cancel a long fetch (a fake git via `with_path`) → `cancelled`, and the lock is released.
  - Cancel a clone with `created_by_us` → the dest dir is gone. With a pre-existing empty dest → the dir still exists.
  - Push fingerprint: preview force-with-lease, then the remote-tracking ref moves (fetch from another clone) → `planExpired`.
  - The detached registry is single-use with a TTL, like the repo registry.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat(tauri): streamed, cancellable network operations with progress`.

### Task 4.5: Fetch, pull and push in the UI

**Files:**
- Create:
  - `src/features/remotes/` containing `useNetworkOps.ts` (zustand: running ops by planId), `NetworkProgress.tsx`, `AskpassDialog.tsx`, `PullDivergedDialog.tsx`, `PushDialog.tsx` and `AddRemoteDialog.tsx`, plus tests.
- Modify:
  - `src/app/Toolbar.tsx` (Pull, Push, Fetch before Branch/Stash/Pop, as in SPEC §3)
  - the Action registry (`registry.ts`, `useRepoActions.ts`, `commandText.ts`)
  - `src/app/shortcuts.ts`
  - `src/features/merge/MergeBanner.tsx` (Abort for rebasing)
  - `src/features/sidebar/RefsSidebar.tsx` (Remotes section menu: Add remote…, Remove remote; remote branch "Push here" stays out of scope)
  - i18n

**Interfaces:**
- **Network Actions** use their own runner hook, `useNetworkAction(repoId)`. It runs the plan → Command Preview / Risky flow like `useGitAction`, but registers the op in `useNetworkOps`.
  - It shows progress in the toolbar button: a determinate ring when `percent` is known, else indeterminate, plus a status line in a popover with the phase text and Cancel.
  - Only Pull disables write controls while it runs. Fetch and Push don't.
- **Toolbar:**
  - Fetch runs `plan_fetch_all`.
  - Pull runs `plan_pull(Configured)`.
  - Push runs `plan_push(None, false)`.
    - Without an upstream and with several remotes, it first opens `PushDialog` (remote picker, "Set as upstream" checked).
    - Push's menu has "Force push (with lease)…", which is Risky.
  - Tooltips and shortcuts: Mod+Shift+F fetch, Mod+Shift+L pull, Mod+Shift+U push. Add them to `shortcuts.ts` and check for collisions with the existing table.
- **Errors → UX:**
  - `pullDiverged` → `PullDivergedDialog`: "Your branch and <upstream> have diverged", with the buttons Merge, Rebase and Cancel and a "Remember my choice for this repository" checkbox.
    - Merge/Rebase runs `plan_pull(Merge|Rebase)`.
    - When "remember" is checked, it first runs `plan_remember_pull`. Both go through the Command Preview.
  - `pushRejected` → a toast with a "Pull" action.
  - `authFailed`, `hostUnreachable`, `repoNotFound` → translated toasts, with git's stderr under Details through `displayOutput`.
  - `cancelled` → a quiet info toast.
  - `staleLease` → "The remote changed since the preview. Fetch and review again."
- **AskpassDialog** is mounted once and is driven by `askpass-prompt` events.
  - It shows which operation and repo asked, plus the prompt text, escaped.
  - `secret` → a password field (`type=password`, `autocomplete=off`, never kept in state after submit, cleared on close).
  - `text` → a plain field.
  - `confirm` → the full message with Accept/Reject (host-key fingerprints shown monospaced).
  - Esc or Cancel sends `answer_askpass(id, null)`. Prompts queue one at a time.
- **MergeBanner** gets "Abort rebase" for `operation === "rebasing"` (Risky `abortRebase`).

- [ ] **Step 1: Failing tests:**
  - Fetch shows progress, then success; Cancel calls `cancel_plan`.
  - Write controls stay enabled during fetch and are disabled during pull.
  - `pullDiverged` opens the dialog. Merge with "remember" runs `plan_remember_pull(false)`, then `plan_pull("merge")`.
  - Push without an upstream and with 2 remotes opens the picker.
  - The force-push risky dialog states the commit count.
  - Askpass secret: submit calls `answer_askpass` with the value, and the field is empty after close. Esc sends null. A confirm prompt shows the fingerprint.
  - Shortcuts have no duplicates. Rebase abort shows in the banner.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint + prettier.
- [ ] **Step 5:** Visual check (both themes): toolbar progress, askpass secret and confirm, diverged dialog. Screenshots go to the scratchpad.
- [ ] **Step 6:** Commit `feat(ui): fetch, pull and push with progress, askpass and divergence dialog`.

### Task 4.6: Clone and New on the Welcome Screen (UI)

**Files:**
- Create `src/features/welcome/CloneDialog.tsx` and `src/features/welcome/InitDialog.tsx`, plus tests.
- Modify:
  - `src/features/welcome/WelcomeScreen.tsx` (enable Clone and New)
  - the palette and registry (non-repo Actions "Clone Repository…" and "New Repository…")
  - `docs/manual-checks.md` (rows M21–M26)
  - i18n

**Interfaces:**
- **CloneDialog:**
  - URL field with live `check_url` feedback via the cheap read command `check_url(url) -> { ok, reason }` (added in Task 4.4).
  - Destination parent folder picker (`pickDirectory`) plus a folder name. The name is prefilled from the URL's last path segment without `.git`.
  - Shows the resolved destination path.
  - Clone shows inline progress with Cancel, then opens the new Repository Tab.
  - Errors are shown inline (`destinationNotEmpty`, `invalidUrl`, `authFailed`, `repoNotFound`, `hostUnreachable`).
  - Askpass prompts during a clone work through the same dialog, since the clone's planId is the op id.
- **InitDialog:** pick a folder, then "Create repository here", then it opens the tab.
  - `alreadyRepository` → offers "Open it instead".
- **`docs/manual-checks.md`** rows:
  - M21: clone over HTTPS with credential-helper prompts on a native window.
  - M22: ssh first-connect host-key confirm.
  - M23: cancel a large clone, then check the folder is removed.
  - M24: pull on diverged history with "remember".
  - M25: force-with-lease against a moved remote.
  - M26: Linux askpass under Wayland/X11 with an `ssh-agent` passphrase.

- [ ] **Step 1: Failing tests:**
  - Invalid URL → reason shown and Clone disabled.
  - The name is derived from `https://h/team/repo.git` → `repo`.
  - Clone success opens a tab.
  - Cancel calls `cancel_plan`, and the dialog returns to editable.
  - `destinationNotEmpty` is shown inline.
  - Init success opens a tab. `alreadyRepository` offers Open.
  - Welcome Clone and New are enabled and keyboard reachable.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint + prettier.
- [ ] **Step 5:** Visual check (both themes): clone dialog idle, with progress, and with an error. Screenshots go to the scratchpad.
- [ ] **Step 6:** Commit `feat(ui): clone and new repository from the welcome screen`.

## Dependency order
4.0 → 4.0b → 4.0c → 4.1 → 4.2 → 4.3 → 4.4 → 4.5 → 4.6 (strictly sequential).
