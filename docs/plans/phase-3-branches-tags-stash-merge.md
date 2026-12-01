# Phase 3 — Branches, Tags, Stash, Merge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user creates, checks out, renames and deletes branches; creates and deletes tags; stashes and restores work; and merges a branch into the current one. All of this is reachable from the toolbar, context menus on graph rows and sidebar refs, and a ⌘K command palette. Every Action has a tooltip with its git command, and every Risky Action states exactly what will be lost.

**Architecture:** This phase reuses the Phase 2 write path unchanged. Each Action is a backend-built `OpPlan` with a run-time `Fingerprint`, run through `run_plan` under the per-repo write lock, previewed by `GitActionHost`, and invalidated via `repo-changed`.
- Ref names are validated in `ggit-core` with gix before any git process starts.
- Start points are resolved to object ids by the backend, so UI strings never reach git argv unvalidated.
- On the UI side, one Action registry feeds the toolbar, the context menus and the palette, so titles, tooltips, commands, shortcuts and enabled states are defined once.

**Tech Stack:** gix (refs, rev-walk, `validate::reference`, repo state), git CLI (`switch`, `branch`, `tag`, `stash`, `merge`). UI: React, TanStack Query, zustand, `@radix-ui/react-context-menu` and `@radix-ui/react-dropdown-menu` (new, same family as the existing Radix dialog/tooltip), lucide-react.

**Spec:** [../SPEC.md](../SPEC.md) §1 items 4, 5, 6, 12 (Action tooltips), 13, 14; §3 layout (toolbar Actions Branch, Stash, Pop) and feedback. ADR-0002.

## Global Constraints

- Every mutating operation goes through `GitCli` with args as a vector (never a shell), under the repo's write lock, via `run_plan`, and is recorded in the Command Log. No writes through gix.
- Reads (refs, ahead/behind, unique-commit counts, repo state) via gix.
- The UI never sends git arguments. It sends Action parameters, and the backend validates them and builds the argv.
- Ref names pass `ggit_core::refs::check_ref_name` (gix validation, no leading `-`). Start points and merge sources are resolved by the backend to an object id or an existing full ref name.
- Risky Actions (branch delete; checkout that leaves commits unreachable; stash drop; merge abort) require `RiskyActionDialog` stating exactly what will be lost.
- Command Preview setting (default **on**) applies to every new Action.
- Every Action's tooltip shows a one-line explanation plus its git command (spec §1.12).
- `ggit-core` has no `tauri` dependency. Heavy Rust work runs in `spawn_blocking`. Never hold a std lock across `.await`.
- Errors cross IPC as `{ kind, message }`. New kinds are variants of the one Rust `ErrorKind` enum (Ruling H). Every kind has en and tr copy.
- UI strings go through i18n (en + tr, natural Turkish, git terms untranslated). TS strict, no `any`.
- Windows-ready: no POSIX-only assumptions in product code.
- Commit only touched paths. Use Conventional Commits, with the commit trailer exactly as in the implementer contract.

## Review Focus

1. **Checkout with local changes:** git refuses, so ggit shows a translated error listing the files git named, and nothing is lost. Non-conflicting changes carry over silently, as in git. *(Task 3.2 test, Task 3.6 test)*
2. **Branch names:** `feature/login`, Turkish `düzeltme-ş` and nested `a/b/c` are accepted. `..`, `foo.lock`, `-x`, `a b`, `@{`, a trailing `/` and an empty name are rejected before git runs, with a reason. An existing name gives `refExists`. *(Task 3.1 table test)*
3. **Stash index shift:** a stash created between preview and run (e.g. from a terminal) must never make Apply, Pop or Drop act on a different stash. *(Task 3.4 fingerprint test)*
4. **Merge that conflicts:** the repo shows "Merge in progress" with the conflicted count. Abort restores the pre-merge state. Graph, status and refs refresh, and no write control is left stuck. *(Task 3.3 test, Task 3.7 test)*
5. **Detached HEAD with commits no ref reaches:** checking out elsewhere warns how many commits will be left behind (Risky). Creating a branch from a detached HEAD works. *(Task 3.2 test, Task 3.6 test)*

---

### Task 3.1: Refs model fixes, repository operation state, ref-name validation (core)

**Files:**
- Create: `crates/ggit-core/src/refs.rs` (validation, unique-commit counting), `crates/ggit-core/tests/refs_ops.rs`
- Modify: `crates/ggit-core/src/repo/refs.rs`, `crates/ggit-core/src/repo/mod.rs`, `crates/ggit-core/src/error.rs`, `crates/ggit-core/src/lib.rs`

**Interfaces:**
- **Remote names containing `/`** (Phase 1 carry-over): group remote-tracking refs by the longest configured remote name from `repo.remote_names()` that prefixes the short name, followed by `/`. Refs matching no configured remote are grouped under the text before the first `/`, as before.
- **`RepoOperation`** (ts-rs exported, camelCase): `none | merging | rebasing | cherryPicking | reverting | bisecting`, from `gix::Repository::state()`.
  - `RefsSnapshot` gains `operation: RepoOperation`.
  - `RefsSnapshot` gains `conflictedCount: u32`, the number of unmerged index entries' paths, read with gix.
- `LocalBranch` gains `ahead: Option<u32>` and `behind: Option<u32>`, relative to its upstream. The value is `None` when there is no upstream. Counting is capped at 10,000.
- `pub fn check_ref_name(kind: RefKind, name: &str) -> Result<(), RepoError>`, where `RefKind = Branch | Tag`.
  - It runs `gix::validate::reference::name_partial` on `refs/heads/<name>` or `refs/tags/<name>`.
  - It also rejects: an empty name, a leading `-`, the name `HEAD`, a trailing `/`, and any ASCII control character.
  - Rejections return `RepoError::InvalidRefName { reason }`, where `reason` is a stable code (`empty`, `leadingDash`, `reserved`, `invalidSequence`, `invalidCharacter`, `trailingSlashOrDot`, `lockSuffix`).
- `pub fn unique_commit_count(repo: &Repo, tip: ObjectId, exclude_ref: Option<&str>) -> Result<u32, RepoError>` counts commits reachable from `tip` that no other ref reaches (local branches, remote-tracking branches, tags; plus HEAD unless HEAD is the tip being measured). It is capped at 10,000.
- New `ErrorKind` variants with en/tr copy: `invalidRefName`, `refExists`, `refNotFound`, `checkoutConflict`, `branchCheckedOut`, `mergeConflict`, `nothingToStash`, `stashConflict`, `operationInProgress`, `notMerging`.

- [ ] **Step 1: Failing tests:**
  - A remote named `team/alpha` with branch `feature/x` groups under `team/alpha` as `feature/x`. A plain `origin` is unchanged.
  - `operation` is `merging` after a conflicting `git merge`, and `conflictedCount` is 1.
  - `operation` is `none` on a clean repo.
  - ahead/behind against an upstream that is 2 behind and 1 ahead gives `ahead: Some(1), behind: Some(2)`. No upstream gives `None`.
  - `check_ref_name` table: accepted `feature/login`, `düzeltme-ş`, `a/b/c`, `v1.2.3`. Rejected, with the listed reason: `""`→`empty`, `-x`→`leadingDash`, `HEAD`→`reserved`, `a..b`→`invalidSequence`, `a b`→`invalidCharacter`, `foo.lock`→`lockSuffix`, `x/`→`trailingSlashOrDot`, `@{x`→`invalidSequence`.
  - `unique_commit_count`: a branch with 3 commits on top of `main` gives 3. A fully merged branch gives 0. A detached HEAD with 2 unreferenced commits gives 2.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; `check:bindings`.
- [ ] **Step 5:** Commit `feat(core): repo operation state, ahead/behind, ref-name validation, remote names with slashes`.

### Task 3.2: Branch, checkout and tag plans (core)

**Files:**
- Create: `crates/ggit-core/src/ops/branch.rs`, `crates/ggit-core/src/ops/tag.rs`, `crates/ggit-core/tests/ops_branch.rs`
- Modify: `crates/ggit-core/src/ops/mod.rs` (`OpKind` gains `Branch`, `Checkout`, `Tag`, `Stash`, `Merge`; `classify_error` per kind), `crates/ggit-core/src/ops/index.rs` only if shared helpers move

**Interfaces** (every builder returns `Result<OpPlan, RepoError>`; `start` and `target` are object ids the builder resolves itself):
- `plan_create_branch(repo, name, start: &str /* object id or full ref */, checkout: bool)`:
  - When `checkout` is true: `git switch -c <name> <oid>`.
  - Otherwise: `git branch <name> <oid>`.
  - Validates with `check_ref_name`. An existing `refs/heads/<name>` gives `refExists`.
- `plan_checkout(repo, target: CheckoutTarget)`, where `CheckoutTarget = Local { name } | Remote { full_name } | Detached { oid }`:
  - Local: `git switch <name>`.
  - Remote: if local `<branch>` exists, `git switch <branch>`. Otherwise `git switch --track <full_name>`, where `<branch>` is the remote branch name without the remote prefix (per Task 3.1 grouping).
  - Detached: `git switch --detach <oid>`.
  - If HEAD is detached and `unique_commit_count(HEAD) > 0`, set `risky = LeaveCommits { count, head: <short oid> }`.
- `plan_rename_branch(repo, old, new)`: `git branch -m <old> <new>`. Validates `new`; `refExists` / `refNotFound` as appropriate.
- `plan_delete_branch(repo, name)`: `git branch -D <name>`.
  - Always risky: `DeleteBranch { name, uniqueCommits }`.
  - The current branch gives `branchCheckedOut`.
- `plan_create_tag(repo, name, target_oid, message: Option<&str>)`:
  - Lightweight: `git tag <name> <oid>`.
  - Annotated, when the message is non-blank: `git -c i18n.commitEncoding=UTF-8 tag -a <name> -F - <oid>`, with the message on stdin.
  - Validates the name and checks for an existing tag.
- `plan_delete_tag(repo, name)`: `git tag -d <name>` (not risky; previewed).
- `RiskyConsequence` gains `deleteBranch { name, uniqueCommits }`, `leaveCommits { count, head }`, `dropStash { index, message, files }` and `abortMerge { conflicted }`.
- `classify_error` by kind:
  - Checkout/Merge: "would be overwritten by checkout" or "by merge" → `checkoutConflict`.
  - Branch: "already exists" → `refExists`; "cannot delete branch … checked out" → `branchCheckedOut`.
  - Merge: "CONFLICT" → `mergeConflict`.
  - Stash: "No local changes to save" → `nothingToStash`; "conflict" during apply/pop → `stashConflict`.
  - Any plan while `operation != none`, except merge abort, gives `operationInProgress` at plan time.
- Checkout and merge use the 10-minute commit timeout, because hooks run.

- [ ] **Step 1: Failing tests** (real `TestRepo`; exact `args` asserted for every builder):
  - Create with and without checkout; from a tag; from a detached HEAD.
  - Checkout of a remote branch with no local branch: a tracking branch is created and `git rev-parse --abbrev-ref @{u}` equals `origin/feat`.
  - Checkout of a remote branch whose local branch exists: it switches.
  - Checkout with a conflicting local edit → `checkoutConflict`, the stderr names the file, and the edit is still in the worktree.
  - Checkout with a non-conflicting edit: the edit carries over.
  - Leaving a detached HEAD with 2 unreferenced commits → `risky == LeaveCommits { count: 2, .. }`.
  - Rename, including `refExists`.
  - Delete with `uniqueCommits` 3 versus 0; deleting the current branch → `branchCheckedOut`.
  - Lightweight and annotated tags: `git cat-file -t` gives `tag` for annotated; the Turkish message round-trips.
  - Delete a tag.
  - Planning a checkout during a merge → `operationInProgress`.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; `check:bindings`.
- [ ] **Step 5:** Commit `feat(core): previewable branch, checkout and tag operations`.

### Task 3.3: Stash and merge plans (core)

**Files:**
- Create: `crates/ggit-core/src/ops/stash.rs`, `crates/ggit-core/src/ops/merge.rs`, `crates/ggit-core/tests/ops_stash_merge.rs`
- Modify: `crates/ggit-core/src/ops/mod.rs`, `crates/ggit-core/src/repo/refs.rs` (`StashEntry` gains `files: u32`)

**Interfaces:**
- `plan_stash_push(repo, message: Option<&str>, include_untracked: bool)`: `git stash push [-u] [-m <message>]`.
  - A clean worktree (status via gix) → `nothingToStash` at plan time.
  - The message must be a single line; newlines are replaced with spaces.
- `plan_stash_apply(repo, index, expected_id)`, `plan_stash_pop(repo, index, expected_id)` and `plan_stash_drop(repo, index, expected_id)`:
  - Commands: `git stash apply stash@{<index>}`, `git stash pop stash@{<index>}`, `git stash drop stash@{<index>}`.
  - Each fails with `refNotFound` unless the stash at `index` has id `expected_id`.
  - Drop is risky: `DropStash { index, message, files }`, where `files` counts the paths changed in the stash's first-parent diff plus untracked-parent paths.
- `plan_merge(repo, source: &str /* full ref name, e.g. refs/heads/feat or refs/remotes/origin/feat */)`: `git -c i18n.commitEncoding=UTF-8 merge --no-edit <source>`.
  - Git's own `merge.ff` setting decides fast-forward, which gives "fast-forward when possible" by default.
  - Merging HEAD's own branch, or an ancestor of HEAD, is still allowed (git says "Already up to date").
  - Not risky.
- `plan_merge_abort(repo)`: `git merge --abort`.
  - Risky: `AbortMerge { conflicted }`.
  - If `operation != merging`, fails with `notMerging`.
- Exit codes: a merge with conflicts exits 1 with "CONFLICT", which classifies as `mergeConflict`. The run result is an error, but the repo is in `merging` state. The UI treats `mergeConflict` as "merge started with conflicts", not as a failure toast (Task 3.7).

- [ ] **Step 1: Failing tests:**
  - Push with a message; with `-u`, untracked files are stashed (porcelain is clean afterwards).
  - Push on a clean tree → `nothingToStash`.
  - Apply keeps the stash; pop removes it; drop's risky `files` count equals the stash's changed paths.
  - Stale index: plan a drop for `stash@{0}` with id A, push another stash so that A becomes `stash@{1}`, and the plan builder with the `(0, A)` pair → `refNotFound`. Task 3.4 adds the run-time equivalent.
  - A pop that conflicts → `stashConflict`, and the stash is still present.
  - Merge fast-forward: HEAD equals the source and there is no merge commit.
  - A diverged merge creates a merge commit with 2 parents and message `Merge branch 'feat'`.
  - A conflicting merge → `mergeConflict`, `operation == merging`, `conflictedCount == 1`.
  - Abort restores HEAD and a clean status.
  - Abort when not merging → `notMerging`.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; `check:bindings`.
- [ ] **Step 5:** Commit `feat(core): previewable stash and merge operations`.

### Task 3.4: Shell commands, fingerprints and invalidation for the new Actions (shell)

**Files:**
- Modify: `src-tauri/src/ops.rs`, `src-tauri/src/commands/ops.rs`, `src-tauri/src/lib.rs`, `src/ipc/repo.ts`
- Test: `src-tauri/src/ops.rs` tests module

**Interfaces:**
- **Tauri commands**, each returning `OpPlanView`; parameters are camelCase in TS:
  - `plan_create_branch(id, name, start, checkout)`, `plan_checkout(id, target: CheckoutTargetDto)`, `plan_rename_branch(id, old, new)`, `plan_delete_branch(id, name)`
  - `plan_create_tag(id, name, target, message)`, `plan_delete_tag(id, name)`
  - `plan_stash_push(id, message, includeUntracked)`, `plan_stash_apply(id, index, expectedId)`, `plan_stash_pop(...)`, `plan_stash_drop(...)`
  - `plan_merge(id, source)`, `plan_merge_abort(id)`
- `CheckoutTargetDto` (ts-rs, tagged on `kind`) is `{ kind: "local"; name } | { kind: "remote"; fullName } | { kind: "detached"; oid }`, mapped onto core `CheckoutTarget`.
- The TS wrappers in `src/ipc/repo.ts` are the camelCase command names (`planCreateBranch`, `planCheckout`, …, `checkRefName`), documented like the Phase 2 ones.
- **Read command:** `check_ref_name(id, kind: "branch" | "tag", name) -> RefNameCheck { ok: bool, reason: Option<String>, exists: bool }`. It is cheap and is called on every keystroke, debounced in the UI.
- **Fingerprints** (re-checked in `verify` after the write lock is taken; mismatch → `planExpired`):
  - Branch delete or rename: the branch target id.
  - Checkout and create-branch: the HEAD id, plus the target or start id.
  - Tag delete: the tag target.
  - Stash ops: the `(index, id)` pair.
  - Merge: the HEAD id plus the source target id.
  - Merge abort: `operation == merging`.
- **Invalidation after `run_plan`:**
  - Branch, Tag: `{refs}`.
  - Checkout, Merge, Stash: `{refs, worktree}`.
  - On error: `{worktree}`, plus `{refs}` when the kind is `mergeConflict` or `stashConflict`, since git changed state.
- Planning any Action except merge abort while `operation != none` fails with `operationInProgress`.

- [ ] **Step 1: Failing tests:**
  - Each command round-trips through the registry. A `TestRepo` effect is verified for create, checkout, delete, stash push/pop and merge.
  - Stash shift: plan a drop of `(0, A)`, push a new stash from the terminal, then `run_plan` → `planExpired`, and both stashes still exist.
  - Delete-branch fingerprint: plan, move the branch with a terminal commit, then `run_plan` → `planExpired`.
  - Invalidation scopes per kind are asserted, including that a conflicting merge emits `refs` and `worktree`.
  - `check_ref_name` returns `exists: true` for an existing branch.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; `check:bindings`.
- [ ] **Step 5:** Commit `feat(tauri): plan commands for branches, tags, stash and merge`.

### Task 3.5: Action registry, menus and tooltips (UI)

**Files:**
- Create:
  - `src/features/actions/registry.ts`, `src/features/actions/useRepoActions.ts`, `src/features/actions/dialogs.ts` (zustand dialog store), `src/features/actions/ActionDialogHost.tsx`
  - `src/design/primitives/Menu/` (`ContextMenu`, `DropdownMenu`, `MenuItem` with shortcut and destructive styling)
  - tests
- Modify:
  - `src/features/actions/commandText.ts`: extend the `WriteCommandKind` table to every Phase 3 Action.
  - `src/features/actions/GitActionHost.tsx`: escape hidden characters in consequence file names (Phase 2 deferral) and render the new `RiskyConsequence` variants.
  - `src/features/changes/ChangesPanel.tsx` and `src/features/commit-detail/DiffView.tsx`: wire the Stage/Unstage/Discard/hunk buttons' `Tooltip command` (Phase 2 deferral).
  - `src/app/Toolbar.tsx`: toolbar Actions Branch, Stash, Pop.
  - `package.json`, i18n.

**Interfaces:**
- `type RefTarget = { kind: "local"; name: string } | { kind: "remote"; fullName: string } | { kind: "tag"; name: string } | { kind: "commit"; id: string } | { kind: "stash"; index: number; id: string }`
- `interface RepoAction { id: ActionId; title: string; description: string /* one-line explanation */; command: string /* display, from describeCommand */; shortcut?: string /* "Mod+Shift+N" form, as Kbd uses */; destructive?: boolean; disabled: boolean; perform(): void }`
- `useRepoActions(tab: RepoTab): RepoAction[]` returns the global Actions: newBranch, stash, popStash, mergeInto…, commandPalette, toggleCommandLog, refresh.
- `useTargetActions(tab: RepoTab, target: RefTarget): RepoAction[]` returns the Actions for one ref or commit, in a fixed order per kind.
  - Local branch: checkout, merge into current, new branch from here, new tag here, rename, delete.
  - Remote branch: checkout, merge into current, new branch from here.
  - Tag: checkout (detached), new branch from here, delete tag.
  - Commit: checkout (detached), new branch here, new tag here.
  - Stash: apply, pop, drop.
- `useActionDialogs` store: `open(d: ActionDialog)` and `close()`.
  - `ActionDialog = { kind: "createBranch"; from: RefTarget } | { kind: "renameBranch"; name: string } | { kind: "createTag"; target: RefTarget } | { kind: "stash" }`.
  - `ActionDialogHost` is mounted once in `AppShell`.
- Every Action's `perform` goes through `useGitAction(repoId).run(...)`, and `disabled` includes `useGitAction().disabled`.
- Menus: `ContextMenu` on right-click, Shift+F10 and the Menu key. `DropdownMenu` behind a "More" `IconButton` that appears on row hover and focus-within. Items show a `Kbd` shortcut, and destructive items use danger styling.
- Tooltip text = `description` + monospaced `command` + `Kbd` shortcut, via the existing `Tooltip { content, command, shortcut }`.

- [ ] **Step 1: Failing tests:**
  - `useTargetActions` gives the exact ids and order per `RefTarget` kind.
  - Delete is `destructive`. Checkout of the current branch is disabled.
  - Every Action has a non-empty `command` and an en and tr title and description (parity test over the registry).
  - ContextMenu opens on right-click and on Shift+F10, and arrow keys and Enter run an item.
  - The Stage button's tooltip shows `git add -- <file>`.
  - Risky dialog: a file name containing RLO renders escaped.
  - The toolbar shows Branch, Stash and Pop with tooltips. Pop is disabled when there are no stashes.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Commit `feat(ui): action registry, context menus and action tooltips`.

### Task 3.6: Branches and tags in the UI

**Files:**
- Create: `src/features/branches/{CreateBranchDialog.tsx,RenameBranchDialog.tsx,CreateTagDialog.tsx,useRefNameCheck.ts}`, CSS modules, tests
- Modify: `src/features/sidebar/RefsSidebar.tsx` (row menus, double-click checkout, ahead/behind badges), `src/features/graph/GraphView.tsx` (row context menu, label context menu), i18n

**Interfaces:**
- **Dialogs** are opened via `useActionDialogs`.
  - The name field is validated live through `check_ref_name`, debounced 150 ms. The translated reason shows inline, with `aria-describedby`. An existing name shows "already exists".
  - CreateBranch has a "Check out after creating" checkbox (default on) and shows the start point (short id plus subject, or ref name).
  - CreateTag has an optional message; with a message the tag is annotated, and the dialog says so.
  - Submit is disabled while the name is invalid or the check is pending. Enter submits.
- **Sidebar:**
  - Double-click, or Enter, on a local branch runs checkout.
  - Each row has the "More" menu and the context menu (`useTargetActions`).
  - Local branches show an `↑n ↓m` badge when ahead or behind, with an accessible label such as "2 commits ahead, 1 behind origin/main".
- **Graph:** right-click on a row gives the commit Actions. Right-click on a ref label gives that ref's Actions.
- After checkout, the graph selection moves to the new HEAD commit only if the selection was HEAD's commit before. Otherwise the user's selection is kept.
- **Errors:**
  - `checkoutConflict`: the toast lists the files git named, with git's stderr under Details, plus the hint "Commit or stash your changes, then try again" and a "Stash changes" action that opens the stash dialog.
  - `branchCheckedOut` and `refExists`: translated toasts.

- [ ] **Step 1: Failing tests:**
  - Create-branch dialog: invalid name → reason shown and submit disabled; valid → `planCreateBranch(id, name, start, true)`.
  - Rename prefills the old name.
  - The tag message toggles the annotated hint.
  - Double-click on a sidebar branch → `planCheckout({kind:"local"})`.
  - Delete → the risky dialog says "3 commits on feat are not on any other branch".
  - The detached-leave risky dialog shows the count.
  - The `checkoutConflict` toast lists the file and its action opens the stash dialog.
  - The ahead/behind badge label.
  - Graph row context menu items.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Visual check (headless Chrome, mocked IPC, both themes): sidebar menu, create-branch dialog with an invalid name, risky delete. Screenshots go in the scratchpad.
- [ ] **Step 6:** Commit `feat(ui): branch and tag actions`.

### Task 3.7: Stash and merge in the UI

**Files:**
- Create: `src/features/stash/StashDialog.tsx`, `src/features/merge/MergeBanner.tsx`, CSS modules, tests
- Modify: `src/features/sidebar/RefsSidebar.tsx` (stash rows: select shows detail, menus), `src/features/commit-detail/CommitDetailPanel.tsx` (stash header), `src/app/AppShell.tsx` (banner slot), i18n

**Interfaces:**
- **StashDialog:** a single-line message field (placeholder "WIP on <branch>"), an "Include untracked files" checkbox (default on), Enter to submit. The toolbar Stash and its shortcut open it. A clean tree shows the Stash Action disabled with a tooltip explaining why.
- **Pop:** the toolbar Pop runs `planStashPop(id, 0, stashes[0].target)`.
- **Stash in the sidebar:**
  - Selecting a stash row shows `CommitDetailPanel` for the stash commit, with a header "Stash · <message>" and Apply / Pop / Drop buttons.
  - `stashConflict` keeps the stash, with toast copy saying so.
- **Merge:**
  - "Merge <source> into <current>" comes from the ref menus, and from the palette with a branch picker (Task 3.8).
  - Success → a toast that says "Fast-forwarded to <short>" or "Merged <source>", decided by comparing HEAD's parents.
  - `mergeConflict` → no error toast. The `MergeBanner` appears instead.
- **MergeBanner:** shown while `refs.operation === "merging"`, at the top of the main region. It reads "Merge in progress · N conflicted files" and has an Abort merge button (Risky: `abortMerge { conflicted }`).
  - Explanatory copy says resolving conflicts comes in a later version and points to the terminal (`git status`).
  - Other `operation` values show a neutral banner naming the operation, with no actions (Phase 5 owns them).

- [ ] **Step 1: Failing tests:**
  - The stash dialog submits `planStashPush(id, "msg", true)`.
  - Stash is disabled on a clean tree.
  - Pop uses `(0, stashes[0].target)`.
  - Selecting a stash shows its detail header and buttons.
  - The drop risky dialog lists the message and file count.
  - Merge success toast in its fast-forward and merge-commit variants.
  - `mergeConflict` shows the banner and no error toast.
  - Abort runs the risky dialog, then `planMergeAbort`.
  - The banner hides when `operation` returns to `none`.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Visual check (both themes): stash dialog, merge banner. Screenshots go in the scratchpad.
- [ ] **Step 6:** Commit `feat(ui): stash and merge actions with merge-in-progress banner`.

### Task 3.8: Command palette and keyboard shortcuts (UI)

**Files:**
- Create: `src/features/palette/{CommandPalette.tsx,CommandPalette.module.css,match.ts,usePaletteShortcut.ts}`, `src/app/shortcuts.ts`, tests
- Modify: `src/app/AppShell.tsx` (mount; move the Mod+J handler into `shortcuts.ts`), `docs/manual-checks.md` (Phase 3 rows), i18n

**Interfaces:**
- **Opening:** Mod+K (⌘K on macOS, Ctrl+K elsewhere) opens the palette. It is a Radix Dialog with a search field and a listbox of `useRepoActions` entries, plus "Check out branch…", "Merge branch into current…" and "Create branch from…". These enter a second step that lists refs from `useRefs`, filtered by the same matcher.
- **Matching:** `match(query, text): number | null` is a case- and diacritic-insensitive subsequence score. It prefers word starts and contiguous runs, and Turkish `ı/İ` fold to `i`.
- **Ranking:** results are sorted by score, then by registry order. The list shows at most 50 rows.
- **Rows** show the title, the shortcut `Kbd` and the command in muted mono. Disabled Actions are listed but not runnable, with the reason as the description.
- **Keyboard:** ↑/↓ move, Enter runs, Esc goes back one step or closes, Backspace on an empty query goes back.
- **Shortcuts** live in one table in `src/app/shortcuts.ts`:
  - Mod+K palette
  - Mod+J Command Log
  - Mod+Shift+N new branch from HEAD
  - Mod+Shift+S stash
  - Mod+Shift+P pop stash
  - They are ignored while focus is in a text field, except Mod+K. They are ignored while a dialog is open. Each shows in its tooltip.
- **`docs/manual-checks.md`** gains rows M16–M20:
  - Palette on the native window (focus, IME).
  - Context menu via the Menu key on Linux.
  - Checkout with conflicting changes.
  - Merge conflict banner and Abort.
  - Remote with a `/` in its name.

- [ ] **Step 1: Failing tests:**
  - `match` table: `"nb"` matches "New branch"; `"sırala"` matches "Sırala"; `"istash"` does not match "Stash"; word-start ranks above mid-word.
  - Mod+K opens and Esc closes.
  - Typing "check" then Enter on "Check out branch…" lists branches; Enter → `planCheckout`.
  - A disabled Action shows its reason and Enter does nothing.
  - Shortcuts are ignored inside a TextField (except Mod+K) and while a dialog is open.
  - The shortcut table has no duplicate bindings.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck + lint.
- [ ] **Step 5:** Visual check (both themes): palette on step 1 and step 2. Screenshots go in the scratchpad.
- [ ] **Step 6:** Commit `feat(ui): command palette and keyboard shortcuts`.

## Dependency order
3.1 → 3.2 → 3.3 → 3.4 → 3.5 → 3.6 → 3.7 → 3.7b → 3.8 (strictly sequential).

### Task 3.7b: Watcher sees repository operation state (shell)

This task was added during Task 3.7. A merge, rebase, cherry-pick, revert, bisect or `git am` started or finished in a terminal changes only git-dir operation files, so `classify` ignores it. As a result the MergeBanner and the write guards (`operation != none`) stay stale until some other ref changes.

**Files:** Modify `src-tauri/src/watcher.rs` (`classify`, its table test, and the Linux inotify watch set if needed).

**Interfaces:**
- `classify` maps the following git-dir entries to `Scope::Refs`, so `operation` and `conflictedCount` are re-read:
  - depth 1: `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `REBASE_HEAD`, `BISECT_LOG`, `BISECT_START`, `AUTO_MERGE`
  - the directories `rebase-merge`, `rebase-apply` and `sequencer`, including entries inside them
- `ORIG_HEAD`, `FETCH_HEAD`, `*.lock` and `logs/` stay ignored.
- During an in-progress merge, `index` changes already map to `Worktree`. `conflictedCount` comes from the refs read, so an index change while `operation != none` must also count as refs.
- On Linux the git dir is watched NonRecursive, which already reports top-level creates and deletes. `rebase-merge/` and `rebase-apply/` appearing or disappearing is a top-level event. Entries inside them don't need watching, because the operation state changes only when the directory appears or disappears.

- [ ] **Step 1: Failing tests:**
  - `classify` table rows for each new path, plus the still-ignored ones.
  - A watcher integration test on macOS: start the watcher, run a conflicting `git merge` from the CLI, and a `repo-changed` with `refs: true` arrives. `git merge --abort` sends another.
  - The same test on Linux via `scripts/linux-check.sh`.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy.
- [ ] **Step 5:** Commit `fix(tauri): watcher refreshes refs when a merge or rebase starts or ends`.
