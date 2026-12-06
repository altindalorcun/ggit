# Phase 5 — Conflicts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a merge, pull, rebase or stash apply stops on conflicts, the user resolves every conflicted file inside ggit: take Ours or Theirs for a whole file, choose a side per conflict hunk, edit the result by hand, or open the configured external mergetool. Then they commit the merge or continue the rebase, or abort.

**Architecture:**
- **Reads (gix):** a conflict read model, `conflict_file(repo, path)`. It reports the index stages (base, ours, theirs), the conflict kind, and the working file parsed into common text and conflict regions using git's own conflict markers. A second read, `operation_state(repo)`, names the two sides (for example "main" and "feat") and returns the merge message. The marker parse reads the file git wrote, so diff3/zdiff3 styles, rerere's partial resolutions and the user's own edits are all reflected.
- **Writes (git CLI, ADR-0002):** resolution is a backend plan, like every other write.
  - A whole-file side is `git checkout --ours|--theirs` + `git add`. When the chosen side deleted the file, it is `git rm`.
  - Hunk choices and the result editor become one full-file replacement patch, applied with `git apply` to the working tree and then `git add`-ed. The patch is built in git form, through the existing filter-pipeline helpers in `diff/worktree.rs`, exactly like discard-hunk.
  - Continuing a rebase is `git rebase --continue`.
  - Committing a merge is the existing commit plan.
  - The mergetool is `git mergetool --no-prompt`. It runs in the streaming runner, so it can be cancelled.
- **UI:** clicking a conflicted file in the Changes panel opens a Conflict View over the graph, the same way a diff opens today. The MergeBanner gains Commit Merge and Continue Rebase. The commit composer knows about merges and rebases.

**Tech Stack:** git CLI (`checkout --ours/--theirs`, `add`, `rm`, `apply`, `rebase --continue`, `mergetool`), gix (index stages, attributes, filter pipeline, config), React, TanStack Query, zustand, motion.

**Spec:** [../SPEC.md](../SPEC.md):
- §1 item 8: detect the conflicted state; per-file Ours/Theirs; per-hunk choose side; a simple result editor; "open in external mergetool"; continue/abort merge.
- §1 item 12: Command Preview and Command Log for every Action.
- §1 item 13: Risky Actions.
- §1 item 16: the external mergetool setting is Phase 6. This phase uses git's own `merge.tool` / `merge.guitool` config.
- §3: layout, motion, feedback, accessibility.
- ADR-0002.

## Global Constraints

- **Writes go through the CLI.** Every git invocation goes through `GitCli` with args as a vector, is recorded in the Command Log, and is previewable. No writes through gix. ggit never writes a working-tree file itself: content changes go through `git apply`.
- **The UI sends parameters, never argv or patches.**
  - The UI may send: paths, a side, hunk choices, result text, and the `worktreeOid` it was shown.
  - The backend rebuilds everything at run time (rebuild-and-compare, as in Phases 2–4).
  - A file that changed since the UI read it is refused with `conflictChanged`.
- **`--` before every path operand.** Path lists are chunked at `ARGV_PATH_BUDGET` (24 KiB).
- **No editor ever opens.** Every git child gets `GIT_EDITOR=:` and `GIT_MERGE_AUTOEDIT=no`. Git skips the editor when the editor is `:`, and this works on Windows too.
- **Bytes are exact.** A resolved file keeps:
  - its line endings (CRLF stays CRLF);
  - its final-newline state;
  - its non-conflicted bytes, unchanged.

  If a file does not round-trip through git's conversions (an external filter driver, mixed EOL under autocrlf), it gets whole-file actions only.
- **Caps:** the conflict text view is offered for files up to 8 MiB that are valid UTF-8 without NUL. Bigger files, binaries, symlinks and gitlinks (submodules) get whole-file actions only. A gitlink gets no actions at all (`conflictUnsupported`).
- **Cross-layer rules carried from Phase 4:**
  - `ggit-core` has no `tauri` dependency.
  - Never hold a std lock across `.await`.
  - New error kinds are variants of the one `ErrorKind`, with en + tr copy (formal "siz" register in Turkish prose).
  - UI strings go through i18n. Git terms (merge, rebase, commit, stash, ours/theirs as git's `--ours`/`--theirs`) stay untranslated.
  - File, ref and label strings shown in the UI pass through `escapeHidden`.
  - TS strict, no `any`.
  - Windows-ready.
  - Generated bindings are committed (`npm run check:bindings`).
- **UI design:** use the apple-design skill. Critically damped springs. Reduced motion → cross-fades. Full keyboard path. Visible focus. WCAG AA.
- Commit only the paths you touched. Use Conventional Commits, with the commit trailer exactly as in the implementer contract.

## Review Focus

1. **A resolved file is byte-exact.** This covers:
   - a CRLF file (`core.autocrlf=true`, and `* text eol=crlf`);
   - a file without a final newline;
   - a result that is empty;
   - choosing "Both".

   In every case the staged blob and the working file are exactly what was chosen: no stray LF/CRLF flips, no markers left behind. *(Task 5.2 tests)*
2. **The file changes under the user while they choose.** This covers an edit in an external editor, or a mergetool saving it. The write is refused with `conflictChanged`, the view reloads, the choices reset, and nothing is staged. *(Task 5.2 test, Task 5.5 test)*
3. **Delete/modify conflicts** (UD/DU/AU/UA/DD), resolved per side:
   - Taking the side that deleted the file removes it from the index and the worktree.
   - Taking the side that kept it keeps the file staged.
   - Neither ever fails with git's "does not have our/their version".

   *(Task 5.2 table test)*
4. **Continue Rebase with something left over.** This covers unresolved files or unstaged tracked changes. It is refused with a precise kind (`conflictsRemain` / `unstagedChanges`) before git runs, because git's own message for unstaged changes wrongly says "You must edit all merge conflicts". A continue that stops on the next commit's conflict shows the banner again with the new count. *(Task 5.2 tests, Task 5.3 test)*
5. **The mergetool hangs or isn't usable.** This covers no `merge.tool` configured, a terminal-only tool (vimdiff), and the user closing the tool without saving. In each case ggit says why, never waits for 5 minutes and then kills the tool, and Cancel kills the tool's process group. *(Task 5.4 tests)*

---

### Task 5.1: Conflict read model (core)

**Files:**
- Create `crates/ggit-core/src/conflict/mod.rs` (the reads), `crates/ggit-core/src/conflict/markers.rs` (the parser) and `crates/ggit-core/tests/conflict_read.rs`.
- Modify `crates/ggit-core/src/lib.rs` (`pub mod conflict`) and `crates/ggit-core/src/diff/worktree.rs`: make `git_form` and the round-trip check `pub(crate)` if they are not already.
- Modify `crates/ggit-core/Cargo.toml`: add the gix `attributes` feature only if the attribute lookup needs it.

**Interfaces (Produces):**

```rust
pub enum ConflictKind { BothModified, BothAdded, DeletedByUs, DeletedByThem, AddedByUs, AddedByThem, BothDeleted }
pub struct StageInfo { pub oid: String, pub mode: u32 }   // mode as git's octal value, e.g. 0o100644
pub enum Eol { Lf, Crlf, Mixed, None }                     // None: no line break in the file
pub enum Region {
    Common { text: String },
    Conflict { ours: String, base: Option<String>, theirs: String, ours_label: String, theirs_label: String },
}
pub enum TextUnavailable { Absent, Binary, TooLarge, NotUtf8, Symlink, Submodule, Conversion, NoMarkers, Malformed }
pub enum ConflictText { Regions { eol: Eol, regions: Vec<Region> }, Unavailable { reason: TextUnavailable } }
pub struct ConflictFile {
    pub path: String,
    pub kind: ConflictKind,
    pub base: Option<StageInfo>, pub ours: Option<StageInfo>, pub theirs: Option<StageInfo>,
    /// Git blob id of the raw working-tree bytes (None: absent). The UI echoes it back as `expected`.
    pub worktree_oid: Option<String>,
    pub text: ConflictText,
}
pub struct SideLabel { pub name: String, pub summary: Option<String> }   // name: branch short name or short oid; summary: commit subject
pub struct OperationState {
    pub operation: RepoOperation,
    pub ours: Option<SideLabel>, pub theirs: Option<SideLabel>,
    /// MERGE_MSG while merging, comment lines removed, trimmed; else None.
    pub merge_message: Option<String>,
}
pub fn conflict_file(repo: &Repo, path: &str) -> Result<ConflictFile, RepoError>;   // NotConflicted if no stages 1-3
pub fn operation_state(repo: &Repo) -> Result<OperationState, RepoError>;
pub(crate) fn parse_markers(text: &str, marker_size: usize) -> Option<Vec<Region>>;  // None = Malformed
```

Every pub type derives `Serialize` + `TS` (`#[ts(export)]`, camelCase, tagged enums like `RiskyConsequence`).

**Rules:**
- **Kind from the stages present:** (1,2,3) BothModified · (2,3) BothAdded · (1,3) DeletedByUs · (1,2) DeletedByThem · (2) AddedByUs · (3) AddedByThem · (1) BothDeleted.
- **Text, checked in this order:**
  1. a gitlink at any stage → `Submodule`;
  2. a symlink stage → `Symlink`;
  3. the worktree file is missing → `Absent`;
  4. more than 8 MiB → `TooLarge`;
  5. contains a NUL → `Binary`;
  6. not valid UTF-8 → `NotUtf8`;
  7. not round-trip identical through the filter pipeline → `Conversion`;
  8. no marker → `NoMarkers`;
  9. the parse fails → `Malformed`.
- **Markers:** the size is the `conflict-marker-size` attribute of the path (default 7). The marker lines are:
  - `<` × N followed by a space or end of line;
  - optional `|` × N (the base, from diff3/zdiff3);
  - `=` × N followed by end of line;
  - `>` × N followed by a space or end of line.

  Labels are the rest of the `<`/`>` line, without the line ending.
- **Region text** keeps each line's own ending: `\r\n` or `\n`, or none at EOF. Concatenating the `Common` texts and the side chosen for each region rebuilds a file byte for byte. Unclosed or nested blocks → `Malformed`.
- **`Eol`** is computed over the whole raw file.
- **Side labels:**
  - Merging: ours = HEAD's branch (or short oid if detached). Theirs = the branch at `MERGE_HEAD`: a local branch first, then a remote-tracking one, else the short oid. Summary = the subject of the theirs commit.
  - Rebasing: ours = short oid + subject of the current HEAD (the commit the rebase is building on). Theirs = `REBASE_HEAD` (the commit being replayed), with its subject.
  - CherryPicking: theirs = `CHERRY_PICK_HEAD`.
  - Reverting: theirs = `REVERT_HEAD`.
  - Ours is HEAD's branch in all of these.
  - Operation `none` (stash conflicts): ours = HEAD's branch, theirs = None. The UI then uses the marker label.
- **Merge message:** remove the lines that start with the comment char. That is `core.commentChar`; when it is unset or `auto`, use `#`.

- [ ] **Step 1: Failing tests** (`tests/conflict_read.rs`, real repos built with the CLI):
  - `both_modified_parses_one_region`: labels `HEAD` and `feat`; `ours == "OURS\n"`; the rebuilt "ours" file equals the stage-2 blob.
  - `diff3_style_has_base`: `-c merge.conflictStyle=diff3` → `base == Some("b\n")`.
  - `crlf_file_keeps_crlf_in_regions`, under `core.autocrlf=true`: `eol == Crlf` and the region texts end in `\r\n`.
  - `no_final_newline_in_last_region`.
  - `marker_size_attribute`: `.gitattributes` `*.md conflict-marker-size=10`, and a markdown `=======` setext line inside a side parses as content.
  - `kinds_table`: UU, AA, DU, UD, AU, UA, DD built by real merges → the kinds above; `worktree_oid` is None when the file is absent.
  - `unavailable_reasons`: a binary file → `Binary`; 9 MiB → `TooLarge`; Latin-1 bytes → `NotUtf8`; markers removed by hand → `NoMarkers`; a lone `<<<<<<<` → `Malformed`; a filter driver → `Conversion`.
  - `not_conflicted_path_is_refused` → `NotConflicted`.
  - `operation_state_labels`: a merge of `feat` → ours `main`, theirs `feat` with its subject, and `merge_message == "Merge branch 'feat'"` (the `# Conflicts:` lines are gone); a conflicting rebase → theirs is the replayed commit's short oid + subject; a stash pop conflict → operation none, theirs None.
  - A `markers.rs` unit table: concatenation round-trip; nested blocks → None; `=======` outside a block is content.
- [ ] **Step 2:** Run `cargo test -p ggit-core --test conflict_read`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement. `RepoError::NotConflicted(String)` is a new variant → `ErrorKind::NotConflicted`, with en/tr copy in `src/i18n/locales/*.json` under `errors`.
- [ ] **Step 4:** `cargo test -p ggit-core` and `cargo clippy --workspace --all-targets -- -D warnings` pass; bindings regenerated.
- [ ] **Step 5:** Commit `feat(core): conflict read model with marker regions and side labels`.

### Task 5.2: Resolution and continue plans (core)

**Files:**
- Create `crates/ggit-core/src/ops/conflict.rs` and `crates/ggit-core/tests/ops_conflict.rs`.
- Modify:
  - `crates/ggit-core/src/ops/mod.rs`: `OpKind::Resolve`, exports, `classify_error`;
  - `crates/ggit-core/src/ops/patch.rs`: `pub(crate) fn replace_file_patch(path: &str, old: &[u8], new: &[u8]) -> Vec<u8>`, one hunk covering both whole files, no-newline markers as `build_patch`;
  - `crates/ggit-core/src/cli/mod.rs`: `GIT_EDITOR=:` and `GIT_MERGE_AUTOEDIT=no` in `command()`, which is shared by the streaming runner;
  - `crates/ggit-core/src/repo/mod.rs` and `error.rs`: the new kinds.

**Interfaces:**
- Consumes: `conflict_file` and `ConflictText` (Task 5.1); the path chunking helper in `ops/index.rs`; the git-form helpers in `diff/worktree.rs`.
- Produces:

```rust
pub enum Side { Ours, Theirs }
pub enum HunkChoice { Ours, Theirs, Both }   // Both = ours then theirs
pub fn plan_take_side(repo: &Repo, paths: &[String], side: Side) -> Result<OpPlan, RepoError>;
pub fn plan_mark_resolved(repo: &Repo, paths: &[String]) -> Result<OpPlan, RepoError>;
pub fn plan_resolve_hunks(repo: &Repo, path: &str, choices: &[HunkChoice], expected: Option<&str>) -> Result<OpPlan, RepoError>;
pub fn plan_resolve_text(repo: &Repo, path: &str, text: &str, expected: Option<&str>) -> Result<OpPlan, RepoError>;
pub fn plan_rebase_continue(repo: &Repo) -> Result<OpPlan, RepoError>;
```

`Side` and `HunkChoice` derive `Deserialize` + `TS`.

**New error kinds:** each has a `RepoError` variant, an `ErrorKind` variant, and en/tr copy.
- `conflictsRemain`
- `unstagedChanges`
- `conflictChanged(path)`
- `conflictUnsupported(path)`

**Plans** (all `OpKind::Resolve` except continue; none risky):
- **`plan_take_side`:**
  - Every path must be conflicted (`NotConflicted`) and must not be a gitlink (`conflictUnsupported`).
  - Paths whose chosen stage exists: `git checkout --ours|--theirs -- <paths>`, then `git add -A -- <paths>`.
  - Paths whose chosen stage is absent: `git rm --quiet -- <paths>`.
  - Each group is chunked by the budget; checkout chunks run before add chunks.
- **`plan_mark_resolved`:** paths with a worktree file → `git add -A -- <paths>`; missing ones → `git rm --quiet -- <paths>`. The same checks as above.
- **`plan_resolve_hunks`:**
  - Re-read the conflict. Refuse with `conflictChanged` when `worktree_oid != expected`, or when the conflict-region count `!= choices.len()`. Refuse with `conflictUnsupported` when the text is `Unavailable`.
  - New raw bytes = Common texts verbatim + the chosen side text per region. For Both: ours + theirs. If ours is non-empty and lacks a final line break, insert the file's line break between them (`\r\n` for Crlf, else `\n`).
  - Then build the patch: `replace_file_patch(path, git_form(old_raw), git_form(new_raw))`.
  - Invocations: `git apply --whitespace=nowarn -` with the patch on stdin, then `git add -A -- <path>`.
- **`plan_resolve_text`:** the same checks and invocations. New raw bytes = `text`, with every `\n` turned into `\r\n` when `eol == Crlf`, otherwise unchanged. Any `\r` already in `text` is kept as is.
- **`plan_rebase_continue`:**
  - `operation != Rebasing` → `NotRebasing`.
  - `status.conflicted` non-empty → `conflictsRemain`.
  - Any tracked unstaged change → `unstagedChanges`.
  - Then `git rebase --continue` as `OpKind::Merge` (long timeout, because hooks run).

**Classification:**
- MERGE table: add `^You must edit all merge conflicts` → `ConflictsRemain`. A continue that stops on the next commit prints `CONFLICT (` → `MergeConflict`, which is already there.
- COMMIT table: add `^error: Committing is not possible because you have unmerged files` → `ConflictsRemain`, and `^fatal: You are in the middle of a merge -- cannot amend` → `OperationInProgress`.
- RESOLVE table: `does not have our version` / `does not have their version` → `ConflictChanged`, plus the APPLY needles → `ConflictChanged`.

- [ ] **Step 1: Failing tests** (`tests/ops_conflict.rs`, real repos). Every test asserts exact `args`, and then the index has no stages 1–3 for the path. The byte-exact checks read the staged blob (`git cat-file -p :path`) and the raw working file.
  - `take_side_table`: UU/AA/DU/UD/AU/UA/DD × Ours/Theirs. The file exists or not, and its content equals the chosen stage blob. It never errors.
  - `take_side_batch_chunks`: 3,000 long paths → several invocations, all checkouts before any add.
  - `mark_resolved_keeps_worktree_bytes`, including a deleted worktree file → staged deletion.
  - `resolve_hunks_byte_exact`, each a separate case: LF; CRLF under `core.autocrlf=true`; CRLF via `* text eol=crlf`; no final newline in the last region; Both; every choice giving an empty file (the file exists and is empty).
  - `resolve_hunks_refuses_stale_expected`: append a line after reading → `ConflictChanged`, the index still conflicted, the file untouched.
  - `resolve_hunks_refuses_wrong_choice_count` → `ConflictChanged`.
  - `resolve_text_crlf_converts_newlines` and `resolve_text_lf_keeps_text`.
  - `filter_driver_file_has_no_text_plans` → `conflictUnsupported`; `plan_take_side` still works.
  - `rebase_continue_preconditions`: unresolved → `conflictsRemain`; an unstaged tracked change → `unstagedChanges`; not rebasing → `NotRebasing`; all resolved → the rebase finishes, with user config `core.editor=false` set to prove no editor runs.
  - `rebase_continue_stops_on_next_conflict` → classified `MergeConflict`, still rebasing.
  - `commit_during_merge_with_unmerged_is_conflicts_remain`.
  - The classification table with the real-git strings above.
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat(core): previewable conflict resolution and rebase continue`.

### Task 5.3: Conflict commands and fingerprints (shell)

**Files:**
- Modify `src-tauri/src/ops.rs` (Fingerprint, RefsAction-like `ConflictAction`, `Sessions` methods, `invalidation_for`).
- Modify `src-tauri/src/commands/ops.rs` and `src-tauri/src/lib.rs` (register the commands).
- Modify `src/ipc/repo.ts` (typed wrappers) and `src/ipc/errors.ts` (the new kinds).
- Add tests in `src-tauri/src/ops.rs` `mod tests` and in `src/ipc/repo.test.ts`.

**Interfaces (Produces), Tauri commands → TS wrappers in `src/ipc/repo.ts`:**
- `get_conflict(id, path) -> ConflictFile` → `getConflict(id, path)`
- `get_operation_state(id) -> OperationState` → `getOperationState(id)`
- `plan_take_side(id, paths, side) -> OpPlanView` → `planTakeSide(id, paths, side)`
- `plan_mark_resolved(id, paths)` → `planMarkResolved(id, paths)`
- `plan_resolve_hunks(id, path, choices, expected)` → `planResolveHunks(id, path, choices, expected)`, with `expected: string | null`
- `plan_resolve_text(id, path, text, expected)` → `planResolveText(id, path, text, expected)`
- `plan_rebase_continue(id)` → `planRebaseContinue(id)`

**Fingerprints:**
- `Fingerprint::Conflict(ConflictAction)` rebuilds the plan at run time and must give the same invocations, stdin included. A mismatch → `conflictChanged` when the plan was a text plan, else `planExpired`.
- `ConflictAction` = `TakeSide { paths, side } | MarkResolved(paths) | Hunks { path, choices, expected } | Text { path, text, expected }`.
- Rebase continue uses the `Rebuild` pattern and is pinned to HEAD's oid: HEAD moving since the preview → `headMoved`.

**Invalidation:**
- `OpKind::Resolve` success → worktree + refs. `conflictedCount` is read with refs.
- Rebase continue → refs + worktree on success and on `MergeConflict`.
- Reads run on the blocking pool, like `worktree_diff`.

- [ ] **Step 1: Failing tests** (Rust, through the registry like the existing fixtures):
  - `take_side_previews_then_runs_once`.
  - `resolve_hunks_refuses_when_file_changed_after_preview`: preview, edit the file, run → `conflictChanged`; the index is still conflicted.
  - `resolve_invalidates_refs_and_worktree`.
  - `rebase_continue_expires_when_head_moved`.
  - `conflict_read_rejects_paths_outside_repo` (`../x` → the existing invalid-path kind).
  - TS: the wrappers pass the arguments camelCased.
- [ ] **Step 2–4:** FAIL → implement → PASS; `cargo test --workspace`; `npm test`; clippy; bindings.
- [ ] **Step 5:** Commit `feat(tauri): conflict reads and resolution plans`.

### Task 5.4: External mergetool (core + shell)

**Files:**
- Create `crates/ggit-core/src/ops/mergetool.rs`, plus tests in `crates/ggit-core/tests/ops_conflict.rs`.
- Modify `crates/ggit-core/src/ops/mod.rs`: `OpKind::Mergetool`, plus `OpKind::is_streamed()`, which is `is_network() || Mergetool`.
- Modify `src-tauri/src/netops.rs` and/or `src-tauri/src/ops.rs`: streamed run of a non-network plan.
- Modify `src-tauri/src/commands/ops.rs` and `src/ipc/repo.ts`.

**Interfaces (Produces):**

```rust
pub struct MergetoolConfig { pub tool: Option<String>, pub gui: bool }   // TS-exported
pub fn mergetool_config(repo: &Repo) -> Result<MergetoolConfig, RepoError>;
pub fn plan_mergetool(repo: &Repo, path: &str) -> Result<OpPlan, RepoError>;
pub const MERGETOOL_INACTIVITY: Duration = Duration::from_secs(24 * 60 * 60);
```

- Tauri: `get_mergetool_config(id)` → `getMergetoolConfig(id)` and `plan_mergetool(id, path)` → `planMergetool(id, path)`. The run goes through the existing `run_plan`: it returns an op id, progress, and cancel, as for network ops.

**Rules:**
- Config: `merge.guitool` set → `{tool, gui: true}`, else `merge.tool` → `{tool, gui: false}`, else `{None, false}`.
- `plan_mergetool` refuses with `mergetoolUnavailable` (a new kind) when:
  - `tool` is None;
  - the tool name starts with `vimdiff`, `nvimdiff` or `emerge` (terminal tools: there is no TTY, so they would hang; `gvimdiff` is a GUI tool and is allowed);
  - the conflict kind is not BothModified/BothAdded (git would prompt on stdin).
- The invocation is `git mergetool --no-prompt [--gui] -- <path>`.
- It runs through the streaming runner with `inactivity = MERGETOOL_INACTIVITY` (no runner change: a 24 h clock never fires in practice and `Instant + 24h` cannot overflow).
- It holds the repo write lock, not the network lock, and is cancellable (it kills the process group).
- The user's `mergetool.keepBackup` and `trustExitCode` are respected (no `-c` overrides).
- Classification: `^No files need merging` → `NotConflicted`; `^merge of * failed` → `mergetoolFailed` (a new kind, "The mergetool exited without resolving <file>").
- Invalidation: worktree + refs, on success and on failure.

- [ ] **Step 1: Failing tests:**
  - core: the config table (none / tool / guitool); `vimdiff` → `mergetoolUnavailable`; a DU conflict → `conflictUnsupported`.
  - Fake tool via `mergetool.fake.cmd` (Unix-only test: a shell script that writes the merged result into `$MERGED` and exits 0, with `mergetool.fake.trustExitCode=true`) → the path is resolved and staged.
  - A fake tool that exits 1 → `mergetoolFailed`; the path is still conflicted.
  - shell: a fake tool that sleeps 30 s → cancel within 2 s kills it (no surviving process in the group); the UI op ends `cancelled`.
  - shell: the run takes the write lock (a concurrent stage plan waits).
- [ ] **Step 2–4:** FAIL → implement → PASS; clippy; bindings.
- [ ] **Step 5:** Commit `feat: open conflicted files in the configured external mergetool`.

### Task 5.5: Conflict View (UI)

**Files:**
- Create in `src/features/conflicts/`: `ConflictView.tsx`, `ConflictView.module.css`, `ConflictView.test.tsx`, `useConflict.ts` (the query), `compose.ts` + `compose.test.ts` (the display-side composition of the result text) and `ConflictRegionCard.tsx`.
- Modify `src/features/commit-detail/diffStore.ts`: `OpenDiff.conflict?: true`.
- Modify `src/app/AppShell.tsx`: `RepoMain` renders `ConflictView` when `diff.conflict`.
- Modify the i18n files (`conflicts.*`).

**Interfaces:**
- Consumes: the Task 5.3 wrappers; `useTabWrite`/`useGitAction`, so every write gets a Command Preview, errors and busy state like other writes; `useStatus`; `escapeHidden`.
- Produces:
  - `ConflictView({ tab, path, onClose })`.
  - `useConflict(repoId, path)`, a TanStack query keyed `["conflict", repoId, path]` and invalidated with the worktree.
  - `composeResult(regions: Region[], choices: (HunkChoice | null)[], eol: Eol): string`. Task 5.6 reuses it, and it mirrors the backend rule for Both.

**Behaviour:**
- **Header:** the path, a kind badge ("Both modified", "Deleted by them", …), and a close button. Esc closes, with the same focus handling as DiffView.
- **Whole-file bar:**
  - "Take Ours" and "Take Theirs" buttons. Each shows its side label from `getOperationState`: the branch name or short oid, with the summary in the tooltip. With no label, the marker label is used.
  - A "Mark Resolved" button. When markers remain, it first asks in a plain (non-risky) confirm dialog: "<file> still has N conflict markers. Mark it resolved anyway?".
- **Body for `Regions`:**
  - **Common runs:** collapsed to the 3 lines before and after each conflict, with an "N unchanged lines" expander.
  - **Each conflict:** a `role="group"` card labelled "Conflict i of n". It has an Ours column and a Theirs column, stacked under 720 px wide. The base is shown collapsed when present.
  - **Choice buttons:** "Use Ours", "Use Theirs" and "Use Both", each with `aria-pressed`.
  - **Counter and save:** a live counter, "i of n chosen". The primary button "Save and Mark Resolved" is enabled once every conflict has a choice, and calls `planResolveHunks` with `expected = worktreeOid`.
  - **Edit Result:** swaps the body for a monospace textarea prefilled with `composeResult`. A still-unchosen region keeps its markers in the prefill. "Save and Mark Resolved" in this mode calls `planResolveText`. Leaving edit mode with unsaved text asks first.
- **Body for `Unavailable`:** a one-line reason ("Binary file", "Too large to show (over 8 MiB)", "Deleted on one side", …) and only the whole-file bar. A submodule has no buttons: it shows "Resolve submodule conflicts in a terminal".
- **When the query refetches with a different `worktreeOid`:** reset the choices and the editor, and show an inline note "The file changed on disk and was reloaded". A `conflictChanged` error from a write does the same.
- **After a successful write:** the path leaves `status.conflicted`, and the view closes. Focus moves to the next conflicted file's row in the Changes panel, else to the panel's first row.
- **Motion:** a chosen side gets a quick highlight (critically damped), and the card reflows with a layout spring. Reduced motion → no movement.

- [ ] **Step 1: Failing tests:**
  - `compose.test.ts`: choices → exact strings, including Both where ours has no final newline, CRLF input, and unchosen regions keeping markers.
  - `ConflictView.test.tsx`, with mocked IPC:
    - Save stays disabled until all regions are chosen, then calls `planResolveHunks` with the choices and `expected`.
    - Take Ours calls `planTakeSide(id, [path], "ours")`.
    - The side labels render escaped.
    - Edit mode sends `planResolveText` with the textarea text.
    - A `worktreeOid` change resets the choices and shows the reload note.
    - `conflictChanged` from a write shows the note.
    - An Unavailable/Binary file shows only the whole-file actions; a submodule shows none.
    - Mark Resolved with markers left asks first.
    - Esc closes and returns focus.
    - axe-like role checks: groups are labelled and `aria-pressed` is set.
- [ ] **Step 2–4:** FAIL → implement → PASS; `npm run lint && npm run typecheck && npm test`.
- [ ] **Step 5:** Commit `feat(ui): conflict view with per-hunk choices and a result editor`.

### Task 5.6: Conflicts across the app (UI)

**Files:**
- Modify `src/features/changes/ChangesPanel.tsx` and `CommitComposer.tsx` (+ tests).
- Modify `src/features/merge/MergeBanner.tsx` (+ test).
- Modify `src/features/actions/useRepoActions.ts` and `registry.ts`, plus `commandText.ts` (descriptions) (+ tests).
- Modify `src/features/conflicts/ConflictView.tsx` (the mergetool button).
- Create `src/features/conflicts/useOperationState.ts`.
- Modify the i18n files, `GLOSSARY.md` and `docs/manual-checks.md`.

**Interfaces:**
- Consumes: Tasks 5.3–5.5.
- Produces: `useOperationState(repoId)`, a query keyed `["operationState", repoId]` and invalidated with refs. Registry action ids:
  - `continueRebase`
  - `commitMerge`
  - `takeOurs`
  - `takeTheirs`
  - `markResolved`
  - `openMergetool`

**Behaviour:**
- **ChangesPanel conflicts section:**
  - The read-only note is replaced by the hint "Select a file to resolve it".
  - Clicking (or pressing Enter on) a row opens the Conflict View (`openDiff({ …, conflict: true })`).
  - The row context menu and the Menu key offer Take Ours, Take Theirs, Mark Resolved and Open in Mergetool. With several conflicted rows selected, Take Ours, Take Theirs and Mark Resolved apply to all of them as one plan.
- **MergeBanner:**
  - Merging with 0 conflicts → a "Commit Merge" primary button. It selects the WIP row and focuses the composer, and does not commit by itself.
  - Rebasing → "Continue Rebase", enabled when there are no conflicted files and no unstaged tracked changes. Otherwise it is disabled, with the reason as its tooltip. The existing Abort Rebase stays.
  - The hint copy is updated: "Resolve the conflicted files, then commit the merge" / "…then continue the rebase".
- **CommitComposer:**
  - While merging: an empty draft is prefilled with `mergeMessage` once per merge (keyed by the MERGE_HEAD oid); the button reads "Commit Merge"; Amend is hidden; with conflicts left, the button is disabled with "Resolve all conflicts first".
  - While rebasing: the composer is disabled, with the note "Continue Rebase commits your staged changes".
- **Mergetool in the Conflict View and the row menu:**
  - The button is shown only for BothModified/BothAdded.
  - With no usable tool it is disabled, with the tooltip "Set merge.tool in your git config to use an external mergetool".
  - While running, the view shows "Waiting for <tool>…" with a Cancel button that uses the existing op-cancel path. The tool name is escaped.
- **Palette and toolbar:** the palette lists Continue Rebase / Commit Merge when relevant. Each Action's tooltip has a one-line description plus its git command (`git rebase --continue`, `git checkout --ours -- <file>`, …).
- **Copy:** en + tr. The tr copy uses the formal register, keeps "merge", "rebase" and "commit", and is "Bizimkini al" / "Onlarınkini al" for Ours/Theirs.
- **`GLOSSARY.md`:** add **Conflict View** (avoid: merge editor, resolver) and **Ours / Theirs** (git's two sides of a conflict; during a rebase, Ours is the branch being built on).
- **`docs/manual-checks.md`:** add a "Conflicts" section with:
  - M27: resolve by hunk in the native window, including a CRLF file;
  - M28: an external mergetool (`opendiff`/`meld`) opens and Cancel closes the wait;
  - M29: pull --rebase conflict → resolve → Continue Rebase;
  - M30: a stash pop conflict resolved with Take Theirs;
  - M31: a Turkish locale pass over the Conflict View.

- [ ] **Step 1: Failing tests:**
  - ChangesPanel: a click opens the Conflict View; the context menu runs `planTakeSide` for every selected conflicted path.
  - MergeBanner: Commit Merge appears only with 0 conflicts and focuses the composer; Continue Rebase is disabled with a reason while files are conflicted, and calls `planRebaseContinue` when ready.
  - Composer: the merge prefill happens once, and a user edit isn't overwritten on refetch; Amend is hidden while merging; disabled while rebasing.
  - Mergetool: disabled without config; the running state shows Cancel.
  - Registry: the new actions are present only in the right states, and their descriptions include the commands.
- [ ] **Step 2–4:** FAIL → implement → PASS; lint, typecheck, test.
- [ ] **Step 5:** Commit `feat(ui): resolve conflicts from the changes panel, banner and composer`.

## Final review fix wave

After 5.6, run a whole-branch review (correctness, Review Focus items 1–5, i18n completeness, a11y). Fix what it finds. Then:
- `scripts/linux-check.sh` (Debian 12), with CI green on all three OSes after the push the user approves;
- a release-build AX-tree smoke check of the Conflict View (see memory: screencapture is denied, so use the osascript AX tree);
- a Progress Log entry in `docs/PLAN.md`.

## Dependency order
5.1 → 5.2 → 5.3 → 5.4 → 5.5 → 5.6 (strictly sequential).

## Deferred (decided out of this phase)
- Reopening a resolved file's conflict (`git checkout -m`, which needs resolve-undo index data).
- Skip-commit during a rebase (`rebase --skip` loses a commit).
- Continue and abort for cherry-pick and revert started in a terminal; the banner stays neutral for them.
- The Settings mergetool picker (Phase 6 passes `--tool=`).
- The external mergetool on Windows: Cancel can't stop it without a job object (see the
  `TODO(windows)` in `cli/stream.rs` and `cli/mod.rs`), so Open in Mergetool is disabled
  there with a tooltip, and `plan_mergetool` refuses with `mergetoolUnavailable`.
