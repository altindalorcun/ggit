# Phase 6 — First Run, Settings & Tutorial Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new user can launch ggit, get git and their identity ready from inside the app, change every v1 setting, and learn Git by completing eleven Missions on a Practice Repository in the real UI.

**Architecture:**
- **First run:** the git probe learns "too old" (< 2.30). A gix read of the global/system config reports `user.name` / `user.email`. Setting them is a detached backend plan (`git config --global …`), previewable and logged like every write. The Welcome Screen shows a setup step while either is missing, and the commit composer's `identityMissing` help gains a button that opens the same dialog.
- **Settings:** one persisted zustand store, one Settings dialog. Language and theme apply before first paint. The external editor and the mergetool choice reach the backend as parameters of the commands that use them (`open_in_editor`, `plan_mergetool`). The settings themselves are never stored in Rust.
- **App menu:** on macOS the app menu is built in TypeScript with `@tauri-apps/api/menu`, localized, with Settings… (⌘,) and Help › ggit Tutorial. Linux and Windows have no native menu bar: a Help button at the right end of the tab bar has the same entries. The palette has them on every platform.
- **Tutorial:** the backend creates a Practice Repository under the app data dir: a seeded `project/` folder and a bare `remote.git`. It answers `get_practice_facts` from gix reads. The UI defines the Missions as pure predicates over those facts plus a small persisted context (`baseBranch`, `featureBranch`, `conflictBaseOid`). A Tutorial panel floats over the app, a "Show me" spotlight points at the real control, and each Mission ends with what happened and its terminal equivalent.

**Tech Stack:** git CLI (`config --global`, `init --bare`, `mergetool --tool=`), gix (config files, refs, index, rev-walk), `tauri-plugin-opener` (Rust side only), `@tauri-apps/api/menu` + `window.setTheme`, React, TanStack Query, zustand `persist`, motion, i18next.

**Spec:** [../SPEC.md](../SPEC.md):
- §1 item 10: first-run check (git installed? `user.name`/`user.email` set? if not → setup step); the Tutorial card is prominent on first launch.
- §1 item 11: the Tutorial. Missions on a Practice Repository (a temp dir + a local bare repo as the remote), in this order: init → edit file → stage → commit → branch → commit on branch → merge → create & resolve conflict → push. Each Mission has a goal; the user performs the Action in the real UI; ggit then explains what happened and shows the terminal equivalent. Skippable; relaunchable from the Help menu; progress persisted.
- §1 item 12: Command Preview default on.
- §1 item 15: English + Turkish. The default follows the OS locale and can be switched in Settings.
- §1 item 16: Settings are language, theme (system/light/dark), the Command Preview toggle, external editor, external mergetool, and default clone directory.
- Platforms: runtime git ≥ 2.30.
- §3: design language. ADR-0002 (writes via the CLI).
- Carried in from Phase 2: interactive identity setup. From Phase 4: Settings replaces the palette-only Command Preview toggle (the palette row stays). From Phase 5: the Settings mergetool picker passes `--tool=`.

## Rulings taken in this plan (flag to the user at review)

1. **Practice Repository location:** `<app data dir>/practice/<uuid>/`, not the OS temp dir. macOS purges `/var/folders` after ~3 days, and progress is persisted across launches. The repository is still throwaway: ending, restarting or finishing-and-deleting removes it.
2. **Eleven Missions**, following the spec's order. Two choices go beyond the spec's list:
   - "Create & resolve conflict" becomes two Missions (*Make a conflict* and *Resolve it*).
   - "Push to remote" becomes two Missions (*Connect the remote* and *Push*), so each Mission is one Action. ggit creates the bare remote; the user adds it as `origin` through the real Add Remote dialog (prefilled).
3. **Skippable means the whole Tutorial.** "Not now" on first launch and "End Tutorial" at any time. Individual Missions are not skippable, because later Missions depend on the repository state the earlier ones leave. Each Mission has "Show me" instead.
4. **"Edit a file" uses the external editor.** ggit has no built-in editor (out of scope). The Mission offers "Open hello.txt" (the editor setting) and "Show in Finder/Files", and the watcher notices the save.
5. **Help menu:** native on macOS; on Linux and Windows, an in-app Help button. ggit draws its own title area, and a GTK menu bar would add a row.
6. **Identity is set globally only** (`--global`). Per-repository identity is out of scope.
7. **Tutorial setup writes are not Actions.** Seeding `hello.txt` and `git init --bare remote.git` happen when the Tutorial starts, with no Command Preview, but the `git` call is still recorded in the Command Log. Everything the user does in a Mission goes through the normal Action path.

## Global Constraints

- **Writes go through the CLI** as backend plans (Phases 2–5). The UI sends parameters, never argv. The backend rebuilds at run time and compares.
- **New writes in this phase:**
  - `config --global user.name|user.email`: a detached plan.
  - `init --bare` of the practice remote: setup, logged, not a plan.
  - `mergetool --tool=<t>`: the existing plan gains a parameter.
- **Minimum git:** `2.30.0`. Anything older reports `tooOld` with the found version; every write is then refused with `gitUnavailable`.
- **No shell, ever.** The editor command is split into argv by ggit (POSIX-like quoting rules, Task 6.4) and spawned directly, with the effective PATH (`AppState`'s login-shell PATH), so a Finder-launched ggit finds `code`. The file path is the last argument.
- **Paths from the UI are repo-relative** and pass `resolve_worktree_path`. The practice id must match a UUID v4 (`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`). Removal requires the marker file `.ggit-practice` and a canonical path under the practice root.
- **Settings persist in `localStorage` key `ggit.settings.v1`.** The existing key is kept. Every field is validated in `merge`, and malformed or unknown values fall back to the defaults: `{ language: "system", theme: "system", showCommandPreview: true, editorCommand: "", mergetool: "gitConfig", cloneDirectory: null }`.
- **Tutorial state persists in `localStorage` key `ggit.tutorial.v1`**, validated the same way. A broken saved state resets to `notStarted`; it never throws.
- **Cross-layer rules carried from Phases 4–5:**
  - `ggit-core` has no `tauri` dependency.
  - Never hold a std lock across `.await`.
  - New error kinds are variants of the one `ErrorKind`, with en + tr copy in the formal "siz" register.
  - Git terms stay untranslated.
  - Ref, file and label strings pass `escapeHidden`.
  - TS strict, no `any`.
  - Windows-ready: no POSIX-only path assumptions, and the macOS menu is gated on `isMac()`.
  - Generated bindings are committed (`npm run check:bindings`).
- **UI design:** use the apple-design skill.
  - Critically damped springs; reduced motion → cross-fades.
  - Full keyboard path, visible focus, WCAG AA.
  - The Tutorial panel never blocks input to the app: it is non-modal, and the spotlight is `pointer-events: none`.
- Commit only the paths you touched. Use Conventional Commits with the session trailer.
- Work on branch `phase-6-first-run-and-tutorial`.

## Review Focus

1. **Practice removal can only ever delete a practice folder.** Each of these is refused and leaves the disk untouched:
   - an id with `../`;
   - a symlinked `practice/<id>` pointing elsewhere;
   - a folder whose marker was deleted;
   - an id that doesn't exist.

   *(Task 6.6 tests)*
2. **The user doesn't follow the script.** Each of these still completes the right Mission, and never a later one by accident:
   - staging during "Edit a file";
   - naming the branch `main2`;
   - `init.defaultBranch=master`;
   - a non-fast-forward merge in Mission 7;
   - committing on the base branch before creating the branch.

   *(Task 6.7 table tests)*
3. **The user aborts the conflict merge in Mission 9, or deletes the feature branch, or deletes the practice folder in Finder.** Mission 9 shows the "merge again" hint and does not complete. A missing folder offers Start Over. Nothing throws. *(Task 6.6 + 6.7 tests)*
4. **Saved settings or tutorial state are malformed or from an older build** (wrong types, unknown language, `mergetool: "vimdiff"`). Defaults apply, the app boots in the right language without an English flash, and the mergetool plan refuses a tool outside the allowed list. *(Task 6.3 + 6.4 tests)*
5. **Identity or editor input with hostile or unusual text.** This covers a name with a newline, `<`, a leading `-`, or Turkish `İğş`, and an editor command with quotes, a path with spaces, or a program that doesn't exist. Each one is either refused with a precise reason or written byte-exact; argv is never mis-split; a missing program reports `editorFailed`. *(Task 6.1 + 6.4 tests)*

---

### Task 6.1: First-run backend — git version floor and identity

**Files:**
- Create `crates/ggit-core/src/identity.rs` and `crates/ggit-core/tests/identity.rs`.
- Modify:
  - `crates/ggit-core/src/lib.rs`;
  - `crates/ggit-core/src/cli/mod.rs` (`MIN_GIT`);
  - `crates/ggit-core/src/ops/mod.rs` (`plan_set_identity`);
  - `crates/ggit-core/src/error.rs` (`InvalidIdentity`);
  - `src-tauri/src/state.rs` (`TooOld`);
  - `src-tauri/src/commands/app.rs` (`get_identity`, `plan_set_identity`);
  - `src-tauri/src/netops.rs` (`Detached::Identity`; `DetachedResult.repo_path` becomes `Option`);
  - `src-tauri/src/lib.rs`;
  - `src/ipc/commands.ts`, `src/ipc/repo.ts`;
  - the callers of `runDetachedPlan` (`InitDialog`, `CloneDialog`, which narrow `repoPath`);
  - `src/features/git/useGitReady.ts` and `GitStatusBanner.tsx` (the `tooOld` copy), and both locales.

**Interfaces (Produces):**

```rust
pub const MIN_GIT: (u32, u32, u32) = (2, 30, 0);
impl GitVersion { pub fn at_least(&self, min: (u32, u32, u32)) -> bool }
// state.rs
pub enum GitStatus { Probing, Missing, TooOld, Ready }      // TS: "probing" | "missing" | "tooOld" | "ready"
// identity.rs
#[derive(Serialize, TS)] #[serde(rename_all = "camelCase")]
pub struct Identity { pub name: Option<String>, pub email: Option<String> }  // trimmed; empty → None
pub fn global_config_files() -> Vec<PathBuf>;              // system, XDG, ~/.gitconfig — or $GIT_CONFIG_GLOBAL in place of the last two; $GIT_CONFIG_NOSYSTEM drops system
pub fn identity_from_files(files: &[PathBuf]) -> Identity; // later file wins; follows include.path; unreadable/missing files skipped
pub fn global_identity() -> Identity;                       // identity_from_files(&global_config_files())
pub enum IdentityProblem { Empty, TooLong, ControlChar, AngleBracket, Whitespace }   // Whitespace: email only
pub fn check_identity(name: &str, email: &str) -> Result<(String, String), (IdentityField, IdentityProblem)>;
pub fn plan_set_identity(name: &str, email: &str, cwd: &Path) -> Result<OpPlan, RepoError>;
// error.rs: ErrorKind::InvalidIdentity (message carries "name:<problem>" / "email:<problem>")
```

```ts
getIdentity(): Promise<Identity>
planSetIdentity(name: string, email: string): Promise<OpPlanView>   // run with runDetachedPlan → { repoPath: null }
```

**Rules:**
- The `Ready` probe becomes `TooOld` when `!version.at_least(MIN_GIT)`. `AppInfo.gitVersion` still carries the raw string, and `git_for_write` returns `GitUnavailable` for `TooOld`.
- `check_identity`:
  - trims both values;
  - `Empty` if a trimmed value is empty;
  - `TooLong` above 256 chars;
  - `ControlChar` for any char < U+0020 or U+007F;
  - `AngleBracket` for `<` or `>`;
  - `Whitespace` if the email contains whitespace.
- The plan is two commands: `git config --global user.name <name>` and `git config --global user.email <email>`. The value comes after the key, so git's option parsing has stopped and a leading `-` is safe. cwd is the home dir (`std::env::home_dir()`), falling back to `std::env::temp_dir()`.
- The detached run rebuilds the plan from the stored name/email and compares (Phase 4 pattern).

- [ ] **Step 1: Write failing tests.**
  - `cli`: `at_least` covers `2.30.0` ✓, `2.29.9` ✗, `2.39.5 (Apple Git-154)` ✓, `3.0.0` ✓.
  - `state.rs`: a fake git printing `git version 2.24.1` probes to `TooOld`, and `git_for_write` → `GitUnavailable`.
  - `tests/identity.rs`, `identity_from_files`:
    - a global file wins over the system file;
    - an `include.path` target is read;
    - `name = "  "` → `None`;
    - a missing file is skipped;
    - Turkish `İlker Şahin` round-trips.
  - `check_identity` table: `"a\nb"` → `ControlChar`; `"x <y>"` → `AngleBracket`; `"a b@c"` as email → `Whitespace`; `"-dash"` as name → Ok.
  - `plan_set_identity` argv equals `["config","--global","user.name","-dash"]` then `[…,"user.email","d@e"]`.
  - Run against a temp `HOME` with `GIT_CONFIG_GLOBAL` pointing at a temp file: it writes exactly the bytes given (`git config --global --get user.name` reads back `İlker Şahin`).
- [ ] **Step 2: Run** `cargo test -p ggit-core identity cli` and `cargo test -p ggit` (src-tauri). Expected: FAIL (missing items).
- [ ] **Step 3: Implement the items above.** Read the files with `gix::config::File::from_paths_metadata` (include resolution on) and use `gix::path::env::installation_config()` for the system path.
- [ ] **Step 4: UI follow-ups.**
  - TS types regenerate.
  - `GitStatusBanner` shows `git.tooOld` ("Git {{version}} is too old. ggit needs Git 2.30 or newer.") with Retry.
  - `InitDialog`/`CloneDialog` treat `repoPath` as non-null for their own plans (assert, and log if null).
  - Vitest: the banner renders the tooOld copy with the version.
- [ ] **Step 5: Run** `cargo test --workspace`, `npm test`, `npm run typecheck`, `npm run check:bindings`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(first-run): git version floor and global identity read/write`.

### Task 6.2: First-run UI — setup step and identity dialog

**Files:**
- Create:
  - `src/features/first-run/IdentityDialog.tsx`;
  - `src/features/first-run/SetupStep.tsx` and `.module.css`;
  - `src/features/first-run/useIdentity.ts` (TanStack Query key `["identity"]`);
  - tests next to each.
- Modify:
  - `src/features/welcome/WelcomeScreen.tsx` (renders `SetupStep` above the actions when needed);
  - `src/features/changes/CommitComposer.tsx` (identity help gains a "Set Up Identity…" button);
  - both locales.

**Interfaces:**
- Consumes `getIdentity`, `planSetIdentity`, `runDetachedPlan` and `useGitReady` (6.1), plus the Command Preview path (`useSettings().showCommandPreview` + `CommandPreviewDialog`, as Init uses it).
- Produces:
  - `useIdentity(): { identity: Identity | undefined; complete: boolean; refetch(): void }`;
  - `<IdentityDialog open onClose initial?: Identity />`, which invalidates `["identity"]` on success and shows a toast "Identity saved";
  - `useIdentityDialog` (a zustand `{ open: boolean; show(): void; hide(): void }`) so the composer, Settings (6.3) and the setup step open one dialog.

**Rules:**
- `SetupStep` shows, in priority order, one card for the first unmet need:
  1. git `missing`: per-platform install hint. macOS: `xcode-select --install` or Homebrew `brew install git`. Linux: `sudo apt install git`. The command is copyable; Retry.
  2. `tooOld`: the same card, with the found version.
  3. identity incomplete: "Tell Git who you are" with "Set Up Identity…" and the explanation that commits record name + email.
  4. Nothing once git is ready and the identity is complete.
- While `probing`, nothing (the existing 200 ms "Checking Git…" rule).
- `IdentityDialog`:
  - two `TextField`s prefilled from the current identity;
  - inline validation mirrors `check_identity` (the problem keys `firstRun.identity.problems.<problem>`); the backend `invalidIdentity` maps to the same copy;
  - a soft, non-blocking note when the email has no `@`;
  - submit plans, then shows the Command Preview (if on), then runs.
- The composer's existing identity help keeps its copyable commands and adds the button. After success, the composer clears `identityHelp`.

- [ ] **Step 1: Write failing tests.**
  - `SetupStep`:
    - missing → the install card with the platform command (mock `isMac`);
    - tooOld → shows "2.24.1";
    - ready + `{name:null}` → the identity card;
    - ready + complete → renders nothing.
  - `IdentityDialog`:
    - `"x <y>"` → the angle-bracket error and the submit button disabled;
    - a valid submit calls `planSetIdentity("Ada", "ada@example.com")` then `runDetachedPlan(planId)` (preview off), then invalidates `["identity"]`;
    - `invalidIdentity` from the backend shows the field error.
  - `CommitComposer`: an `identityMissing` error shows "Set Up Identity…", and clicking it opens the dialog.
- [ ] **Step 2: Run** `npm test -- first-run CommitComposer`. Expected: FAIL.
- [ ] **Step 3: Implement**, following the apple-design skill. The setup card enters with `spring.default`, the same capsule language as `GitStatusBanner`.
- [ ] **Step 4: Run** `npm test`, `npm run lint`, `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(first-run): setup step and identity dialog`.

### Task 6.3: Settings store, appearance, and the Settings dialog

**Files:**
- Modify:
  - `src/features/settings/store.ts`;
  - `src/bootstrap.ts` and `src/main.tsx` (language override from settings, theme before render);
  - `src/i18n/index.ts` (`applyLanguage`);
  - `src/app/shortcuts.ts` (`settings: "Mod+,"`);
  - `src/features/actions/registry.ts` (`openSettings`);
  - `src/features/welcome/CloneDialog.tsx` (`parent` starts at `cloneDirectory`);
  - `src-tauri/capabilities/default.json` (`core:window:allow-set-theme`);
  - both locales.
- Create:
  - `src/features/settings/appearance.ts` (`applyTheme`, `useApplyAppearance`);
  - `src/features/settings/SettingsDialog.tsx` and `.module.css`;
  - `src/features/settings/useSettingsDialog.ts`;
  - tests.

**Interfaces (Produces):**

```ts
export type LanguageSetting = "system" | Language;
export type ThemeSetting = "system" | "light" | "dark";
export type MergetoolSetting = "gitConfig" | GuiMergetool;   // GuiMergetool from 6.4's generated binding
interface Settings {
  language: LanguageSetting; theme: ThemeSetting; showCommandPreview: boolean;
  /** "" = the system default app for the file type. */
  editorCommand: string;
  mergetool: MergetoolSetting;
  /** Absolute folder the Clone dialog starts in; null = none chosen. */
  cloneDirectory: string | null;
}
// setters: setLanguage, setTheme, setShowCommandPreview, setEditorCommand, setMergetool, setCloneDirectory
export function applyTheme(theme: ThemeSetting): void;        // <html data-theme>, removed for "system"; getCurrentWindow().setTheme(null | theme)
export function applyLanguage(setting: LanguageSetting, osLocale: string | null): Promise<void>;
export const useSettingsDialog: { open: boolean; show(): void; hide(): void };
```

**Rules:**
- `bootstrap` reads `useSettings.getState()` synchronously (`persist` with `localStorage` hydrates synchronously). It passes the language override to `init` and calls `applyTheme` before `render()`.
- `mergetool` is validated against the generated `GUI_MERGETOOLS` list (exported from 6.4 as a TS const). Until 6.4 lands, the store accepts only `"gitConfig"`, and 6.4 widens it.
- The Settings dialog is one sheet. Its sections are:
  - **General:** Language (System / English / Türkçe) and Theme (System / Light / Dark), as segmented controls.
  - **Git:** Identity (name and email, read-only, plus an "Edit…" button that opens 6.2's dialog); "Show Command Preview before running"; Mergetool (a select: "From git config (current: X)" + the allowed tools).
  - **Folders & apps:** External editor (a text field, placeholder `code`, hint "Leave empty to use the system default app"); Default clone folder (the path plus Choose… and Clear).

  Changes apply immediately (no Save button), as macOS preferences do.
- It opens from:
  - `Mod+,` (on macOS the native menu owns ⌘,; the global shortcut binds it only when `!isMac()`);
  - the palette Action `openSettings`;
  - a gear `IconButton` on the Welcome Screen;
  - the menus of Task 6.5.
- A language change calls `i18next.changeLanguage`, and the app menu rebuilds (6.5 subscribes).

- [ ] **Step 1: Write failing tests.**
  - store `merge`:
    - `{language:"de"}` → `"system"`;
    - `{theme:3}` → `"system"`;
    - `{mergetool:"vimdiff"}` → `"gitConfig"`;
    - `{cloneDirectory:"relative/x"}` → `null`;
    - the old v1 shape `{showCommandPreview:false}` keeps `false` and fills the rest from defaults.
  - `bootstrap`: with saved `language:"tr"` and OS `en-US`, `init` receives `"tr"`; `applyTheme("dark")` runs before `render`.
  - `applyTheme("light")` sets `data-theme="light"` and calls the mocked `setTheme("light")`; `"system"` removes the attribute and calls `setTheme(null)`.
  - `SettingsDialog`: choosing Türkçe switches the dialog's own title to Turkish; toggling Command Preview updates the store; Clear empties the clone dir.
  - `CloneDialog` starts with `parent` = the saved `cloneDirectory`.
  - The palette lists "Settings…".
- [ ] **Step 2: Run** `npm test -- settings bootstrap CloneDialog palette`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `npm run lint`, `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(settings): settings dialog with language, theme, preview, editor, mergetool, clone folder`.

### Task 6.4: External editor, reveal, and the mergetool picker (backend + wiring)

**Files:**
- Create `crates/ggit-core/src/editor.rs` (argv split) and `src-tauri/src/commands/files.rs`.
- Modify:
  - `crates/ggit-core/src/ops/mergetool.rs` (`tool` parameter, `GUI_MERGETOOLS`);
  - `crates/ggit-core/src/error.rs` (`EditorFailed`, `InvalidEditorCommand`);
  - `src-tauri/Cargo.toml` (`tauri-plugin-opener = "2"`) and `src-tauri/src/lib.rs` (plugin + commands);
  - `src-tauri/src/commands/ops.rs` (`plan_mergetool(repo_id, path, tool: Option<String>)`);
  - `src/ipc/repo.ts`;
  - `src/features/conflicts/mergetool.ts` and `useMergetoolConfig.ts` (enabled when the setting names a tool, even with no git config);
  - `src/features/changes/ChangesPanel.tsx` (row context menu: Open in Editor, Show in Finder/Files);
  - `src/features/conflicts/ConflictView.tsx` (Open in Editor);
  - the 6.3 store (widen `mergetool`);
  - both locales.

**Interfaces (Produces):**

```rust
pub const GUI_MERGETOOLS: &[&str] = &["araxis","bc","bc3","bc4","deltawalker","diffmerge","diffuse","ecmerge",
    "guiffy","gvimdiff","kdiff3","meld","opendiff","p4merge","smerge","tkdiff","vscode","xxdiff"];   // exported to TS as `GuiMergetool` union + const array
pub fn split_command(cmd: &str) -> Result<Vec<String>, EditorCommandProblem>;   // Unclosed quote, Empty-after-split never (empty input = Ok(vec![]))
pub fn plan_mergetool(repo: &Repo, path: &str, tool: Option<&str>) -> Result<OpPlan, RepoError>;
// tauri: open_in_editor(repo_id, path, command: String) -> Result<(), AppError>; reveal_in_folder(repo_id, path) -> Result<(), AppError>
```

```ts
openInEditor(repoId: string, path: string, command: string): Promise<void>
revealInFolder(repoId: string, path: string): Promise<void>
planMergetool(repoId: string, path: string, tool: GuiMergetool | null): Promise<OpPlanView>
```

**Rules:**
- `split_command`: whitespace separates words; `'…'` is literal; `"…"` allows `\"` and `\\`; outside quotes, `\` escapes the next char; an unclosed quote → `InvalidEditorCommand`.
- An empty argv → `tauri_plugin_opener::open_path(abs, None)`. Otherwise spawn `argv[0]` resolved on the effective PATH (`AppState` provider), with `argv[1..] + [abs]`; stdin/stdout/stderr null; detached; not waited on.
- A spawn error → `EditorFailed` with the OS message. Editors are not git, so nothing goes in the Command Log.
- `reveal_in_folder` → `tauri_plugin_opener::reveal_item_in_dir(abs)`.
- `plan_mergetool` with `Some(tool)`:
  - `tool` must be in `GUI_MERGETOOLS`, else `MergetoolUnavailable("unknown tool")`;
  - args gain `--tool=<tool>`;
  - the "no merge.tool configured" refusal is skipped;
  - the terminal-tool refusal still applies to the git-config path.

  `None` keeps today's behavior.
- The Changes panel row menu and the Conflict View pass `useSettings().editorCommand`; the Conflict View's mergetool passes `useSettings().mergetool` (`"gitConfig"` → `null`). Labels: "Show in Finder" on macOS, "Show in Files" elsewhere.

- [ ] **Step 1: Write failing tests.**
  - `split_command` table: `code` → `["code"]`; `open -a "Visual Studio Code"` → `["open","-a","Visual Studio Code"]`; `'sub l' --wait` → `["sub l","--wait"]`; `a\ b` → `["a b"]`; `"oops` → Err; `""` → `[]`.
  - `plan_mergetool(…, Some("meld"))` with no `merge.tool` → argv contains `--tool=meld` before `--`; `Some("vimdiff")` → `MergetoolUnavailable`.
  - `open_in_editor` with a command `/nonexistent/editor` → `editorFailed`; a path `../x` → `invalidPath`.
  - With a fake editor script that writes its argv to a file, a path with spaces arrives as one argument, last.
  - Vitest:
    - the Changes row menu shows "Open in Editor" and calls `openInEditor(repoId, "a b.txt", "code")`;
    - the Conflict View's mergetool button is enabled with setting `meld` and no git config, and calls `planMergetool(..., "meld")`;
    - the store accepts `"meld"` and rejects `"vimdiff"`.
- [ ] **Step 2: Run** `cargo test --workspace editor mergetool files` and `npm test -- ChangesPanel ConflictView settings`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo test --workspace`, `cargo clippy --workspace -- -D warnings`, `npm test`, `npm run check:bindings`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(settings): external editor, reveal in folder, mergetool picker`.

### Task 6.5: App menu (macOS), Help button (Linux/Windows), palette entries

**Files:**
- Create `src/app/appMenu.ts`, `src/app/HelpMenu.tsx` and tests.
- Modify:
  - `src/App.tsx` (install the menu, mount `HelpMenu` when `!isMac()`);
  - `src/app/TabBar.tsx` (trailing slot);
  - `src/features/actions/registry.ts` (`startTutorial`; `openSettings` from 6.3);
  - `src-tauri/capabilities/default.json` (`core:menu:default`);
  - both locales.

**Interfaces:**
- Consumes `useSettingsDialog` (6.3) and `useTutorial().launch()` (6.7). Until 6.7, `launch` is a store stub: `startTutorial` is wired to an exported `launchTutorial()` in `src/features/tutorial/launch.ts`, which 6.7 fills in.
- Produces `installAppMenu(t: TFunction): Promise<void>` (macOS only; a no-op elsewhere) and `<HelpMenu />`.

**Rules:**
- The macOS menu is built with `Menu.new`, `Submenu.new`, `MenuItem.new` and `PredefinedMenuItem.new`:
  - **ggit:** About ggit, separator, Settings… (`CmdOrCtrl+,` → `useSettingsDialog.show()`), separator, Services, separator, Hide ggit, Hide Others, Show All, separator, Quit ggit.
  - **Edit:** Undo, Redo, separator, Cut, Copy, Paste, Select All. These are required, or text editing shortcuts stop working in WKWebView.
  - **View:** Command Palette… (`CmdOrCtrl+K`), Command Log (`CmdOrCtrl+J`).
  - **Window:** Minimize, Zoom, separator, Fullscreen; `setAsWindowsMenuForNSApp`.
  - **Help:** ggit Tutorial; `setAsHelpMenuForNSApp`.

  Labels come from i18n (Edit/Window item text from predefined items stays the OS's). The menu rebuilds when the language changes (`i18next.on("languageChanged")`).
- If a menu accelerator and a global shortcut both exist for ⌘K/⌘J on macOS, the native menu handles them: guard `useGlobalShortcuts` so the same action can't fire twice.
- `HelpMenu` (Linux/Windows) is an `IconButton` with `CircleHelp`, at the tab bar's trailing end. It is a `DropdownMenu` with ggit Tutorial, Settings… (`Ctrl+,`) and Command Palette (`Ctrl+K`).

- [ ] **Step 1: Write failing tests** with `vi.mock("@tauri-apps/api/menu")`.
  - On mac: `installAppMenu` creates submenus titled ggit/Edit/View/Window/Help (in tr: Düzen/Görünüm/Pencere/Yardım); the Edit submenu contains the predefined Copy and Paste; selecting Settings… calls `show()`.
  - On Linux: no `Menu.new` call, and `HelpMenu` renders and its Tutorial item calls `launchTutorial`.
  - Pressing ⌘K on mac fires the palette once.
- [ ] **Step 2: Run** `npm test -- appMenu HelpMenu shortcuts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `npm run typecheck`, `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(app): native macOS menu and in-app Help menu`.

### Task 6.6: Practice Repository backend

**Files:**
- Create `crates/ggit-core/src/practice.rs`, `crates/ggit-core/tests/practice.rs` and `src-tauri/src/commands/practice.rs`.
- Modify `crates/ggit-core/src/lib.rs`, `crates/ggit-core/src/error.rs` (`PracticeMissing`), `src-tauri/src/lib.rs` and `src/ipc/repo.ts`.

**Interfaces (Produces):**

```rust
pub const PRACTICE_MARKER: &str = ".ggit-practice";
pub const SEED_FILE: &str = "hello.txt";
pub const SEED_TEXT: &str = "Hello from ggit!\nThis file lives in your Practice Repository.\n";
#[derive(Serialize, TS)] #[serde(rename_all = "camelCase")]
pub struct PracticeRepository { pub id: String, pub project_dir: String, pub remote_dir: String }   // canonical absolute paths
pub struct PracticeHead { pub branch: Option<String>, pub oid: Option<String>, pub parents: Vec<String>, pub subject: Option<String> }
pub struct PracticeBranch { pub name: String, pub oid: String }
pub struct PracticeFacts {
    pub exists: bool,                 // project dir present
    pub is_repository: bool,
    pub seed_changed: bool,           // hello.txt bytes != SEED_TEXT (absent counts as changed)
    pub seed_staged: bool,            // index has hello.txt and its blob != HEAD's (or no HEAD)
    pub head: PracticeHead,
    pub branches: Vec<PracticeBranch>,
    pub operation: RepoOperation,
    pub conflicted: Vec<String>,
    /// Ahead/behind of `feature` vs `base`, and whether base contains feature's tip; None unless both exist.
    pub feature_vs_base: Option<FeatureVsBase>,   // { ahead: u32, behind: u32, base_contains_feature: bool }
    pub remote_configured: Option<String>,        // name of a remote whose URL resolves to remote_dir
    pub remote_base_oid: Option<String>,          // remote_dir's refs/heads/<base>, read from the bare repo
}
pub async fn create_practice(root: &Path, git: &GitCli) -> Result<PracticeRepository, RepoError>;
pub fn remove_practice(root: &Path, id: &str) -> Result<(), RepoError>;
pub fn practice_facts(root: &Path, id: &str, base: Option<&str>, feature: Option<&str>) -> Result<PracticeFacts, RepoError>;
```

The Tauri commands are `create_practice_repository() -> PracticeRepository`, `remove_practice_repository(id)` and `get_practice_facts(id, base, feature) -> PracticeFacts`. The root is `app.path().app_data_dir()?.join("practice")`.

**Rules:**
- **Create:**
  - `root/<uuid v4>/` with the `.ggit-practice` marker;
  - `project/hello.txt` = `SEED_TEXT`;
  - `git init --bare -- <root/id/remote.git>` through `GitCli` (so it appears in the Command Log).

  On any failure, the partly created `<id>` dir is removed.
- **Remove:**
  - the id must match the UUID v4 regex;
  - `root/<id>` must not be a symlink, and its canonical path must start with the canonical root;
  - the marker must exist;
  - only then `remove_dir_all`.

  Otherwise `InvalidPath`. A missing dir is `Ok` (idempotent).
- **Facts:**
  - read with gix only, with no git spawn (status stays off the CLI);
  - `exists=false` short-circuits everything else to defaults (no error), so the UI can offer Start Over;
  - `ahead`/`behind` use a capped walk (≤ 1,000);
  - `remote_configured` compares canonicalized paths, also for `file://` URLs.

- [ ] **Step 1: Write failing tests** in `tests/practice.rs`, against a temp root with real git.
  - Create yields a marker, the seed bytes, and a bare `remote.git` (`core.bare=true`).
  - Remove refuses `../x`, a symlink to an outside temp dir (still there afterwards), and a folder without the marker; it removes a real practice dir; a second remove is Ok.
  - Facts progression, scripted with git:
    - before init → `is_repository=false`;
    - after init + edit → `seed_changed`;
    - after `add` → `seed_staged`;
    - after commit → `head.oid` and the branch name equal to `init.defaultBranch` (set to `master` in one case);
    - branch + commit → `feature_vs_base={ahead:1,…}`;
    - FF merge → `base_contains_feature`;
    - a conflicting merge → `operation=merging`, `conflicted=["hello.txt"]`;
    - `remote add origin <remote_dir>` → `Some("origin")`;
    - push → `remote_base_oid == head.oid`;
    - project dir deleted → `exists=false`.
- [ ] **Step 2: Run** `cargo test -p ggit-core --test practice`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo test --workspace`, `cargo clippy --workspace -- -D warnings`, `npm run check:bindings`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(tutorial): practice repository create/remove/facts`.

### Task 6.7: Tutorial engine (Missions, store, launch)

**Files:**
- Create:
  - `src/features/tutorial/missions.ts`;
  - `src/features/tutorial/store.ts`;
  - `src/features/tutorial/launch.ts` (replaces the 6.5 stub);
  - `src/features/tutorial/usePracticeFacts.ts`;
  - `src/features/tutorial/terminal.ts`;
  - tests.

**Interfaces (Produces):**

```ts
export const MISSIONS = ["createRepository","editFile","stageFile","commit","createBranch","commitOnBranch",
  "merge","makeConflict","resolveConflict","addRemote","push"] as const;
export type MissionId = (typeof MISSIONS)[number];
export interface TutorialContext { baseBranch?: string; featureBranch?: string; conflictBaseOid?: string }
export type MissionHint = "mergeAborted" | "featureMissing" | "wrongBranch";
export interface MissionCheck { done: boolean; hint?: MissionHint; record?: Partial<TutorialContext> }
export function checkMission(id: MissionId, facts: PracticeFacts, ctx: TutorialContext): MissionCheck;
export function terminalEquivalent(id: MissionId, facts: PracticeFacts, ctx: TutorialContext, practice: PracticeRepository): string[];
// store (persist key ggit.tutorial.v1)
type TutorialStatus = "notStarted" | "active" | "finished" | "ended";
interface TutorialState {
  status: TutorialStatus; practice: PracticeRepository | null; mission: number;   // index into MISSIONS
  /** The current mission is done and its explanation is showing. */
  explaining: boolean; context: TutorialContext; collapsed: boolean; firstLaunchSeen: boolean;
}
export function launchTutorial(): Promise<void>;   // notStarted/ended/finished → create practice, status active, mission 0; active → expand + activate practice tab
export function nextMission(): void; export function endTutorial(): Promise<void>; export function restartTutorial(): Promise<void>;
export function usePracticeFacts(): PracticeFacts | undefined;   // query ["practice", id, base, feature]; invalidated by the practice tab's repo-changed events and by tab open/close
```

**Mission predicates** (`checkMission`). `base` and `feature` come from the context:

| Mission | done when | records |
|---|---|---|
| createRepository | `isRepository` | — |
| editFile | `seedChanged` | — |
| stageFile | `seedStaged` | — |
| commit | `head.oid !== null` | `baseBranch = head.branch` |
| createBranch | `head.branch` ∉ {null, base} and the branch exists | `featureBranch = head.branch` |
| commitOnBranch | `featureVsBase.ahead ≥ 1` | — |
| merge | `head.branch === base` and `featureVsBase.baseContainsFeature` | — |
| makeConflict | `operation === "merging"` and `conflicted.includes("hello.txt")` | `conflictBaseOid = head.oid` |
| resolveConflict | `operation === "none"`, `head.branch === base`, `head.parents.length === 2`, `head.parents[0] === conflictBaseOid`, `conflicted` empty | — |
| addRemote | `remoteConfigured !== null` | — |
| push | `remoteBaseOid !== null` and `remoteBaseOid === tip(base)` | — |

The hints:
- `mergeAborted`: resolveConflict, with `operation==="none"` and `head.oid===conflictBaseOid`.
- `featureMissing`: commitOnBranch/merge/makeConflict, with no branch named `ctx.featureBranch`.
- `wrongBranch`: merge, with `head.branch` ≠ base.

**Rules:**
- The current mission is `MISSIONS[mission]`. When facts arrive and `checkMission(current).done`, the store merges `record` into the context and sets `explaining=true`.
- `nextMission()` advances and clears `explaining`. If the new mission is already satisfied, it goes straight to `explaining` (the user ran ahead).
- After `push`, status becomes `finished`.
- `endTutorial`: close the practice tab if open, `removePracticeRepository`, status `ended`.
- `restartTutorial`: `endTutorial`, then `launchTutorial`.
- A failed remove is logged and leaves status `ended` (the folder is under app data; the next start makes a new id).
- `exists === false` while active: keep the state; the panel (6.8) offers Start Over.
- `terminalEquivalent` returns the idiomatic commands, quoted with the existing `commandText` quoting:

  | Mission | Commands |
  |---|---|
  | createRepository | `git init` |
  | editFile | `git status` |
  | stageFile | `git add hello.txt` |
  | commit | `git commit -m <subject>` |
  | createBranch | `git switch -c <feature>` |
  | commitOnBranch | `git add hello.txt`, `git commit -m <subject>` |
  | merge | `git switch <base>`, `git merge <feature>` |
  | makeConflict | `git merge <feature>` |
  | resolveConflict | `git add hello.txt`, `git commit` |
  | addRemote | `git remote add <name> <remoteDir>` |
  | push | `git push -u <remote> <base>` |
- The tutorial query is enabled only while `status==="active"`. The practice tab is the tab whose `path === practice.projectDir`.

- [ ] **Step 1: Write failing tests** (`missions.test.ts` table + `store.test.ts`). The table rows include every Review Focus 2/3 case:
  - staged during editFile → editFile done (stageFile then done at once on Next);
  - `init.defaultBranch=master` → base `master`;
  - branch `main2` → `featureBranch="main2"`;
  - a non-FF merge (HEAD has 2 parents before makeConflict) → resolveConflict is not done while merging, nor after an abort (`mergeAborted` hint);
  - the feature branch deleted → `featureMissing`;
  - committing on base before createBranch → createBranch not done until HEAD is on another branch.

  Store tests:
  - the persist `merge` resets `{mission: 99}` and `{status: "weird"}` to `notStarted`;
  - `launchTutorial` from `ended` calls `createPracticeRepository` once;
  - `nextMission` into an already-satisfied mission sets `explaining`;
  - `endTutorial` closes the tab before calling `removePracticeRepository`.

  `terminalEquivalent("createBranch", …)` with branch `it's` quotes it correctly.
- [ ] **Step 2: Run** `npm test -- tutorial`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(tutorial): missions, progress store and launch`.

### Task 6.8: Tutorial UI — panel, spotlight, entry points, copy

**Files:**
- Create:
  - `src/features/tutorial/TutorialPanel.tsx` and `.module.css`;
  - `src/features/tutorial/Spotlight.tsx` and `.module.css`;
  - `src/features/tutorial/targets.ts`;
  - tests.
- Modify:
  - `src/App.tsx` / `src/app/AppShell.tsx` (mount the panel + spotlight above the shell, below dialogs);
  - `src/features/welcome/WelcomeScreen.tsx` (the Tutorial card wired, with first-launch prominence: Start + Not now, Resume when active, Start Again when finished/ended);
  - `src/features/welcome/repoDialogs.ts` and `InitDialog.tsx` (`open("init", { initialDir })`);
  - `src/features/actions/dialogs.ts` and `AddRemoteDialog.tsx` (`{ kind: "addRemote"; initial?: { name: string; url: string } }`);
  - `src/app/TabBar.tsx` (a Practice badge on the practice tab);
  - the elements that get `data-tutorial-target`: toolbar Branch/Push, the New Repository action, the Changes panel stage button, the commit composer, the sidebar local branches, the MergeBanner/Conflict View;
  - both locales.

**Interfaces:**
- Consumes the 6.7 store and functions, `openInEditor`/`revealInFolder` (6.4), `useRepoDialogs`, `useActionDialogs`, and `useTabs`.
- Produces `TUTORIAL_TARGETS` (the names used in `data-tutorial-target`) and `<TutorialPanel />` and `<Spotlight target: string | null />`.

**Rules:**
- **Panel:**
  - a floating card at the bottom-right, 360 px wide, above the Command Log dock;
  - `role="complementary"`, `aria-label` "Tutorial"; it moves focus only when the user activates it, and `aria-live="polite"` announces a completed Mission;
  - its states:
    - **Mission:** "Mission N of 11", title, goal, numbered steps, "Show me", a contextual button, and a hint line when `checkMission` returns a hint;
    - **Explaining:** a ✓ "What happened" paragraph, a "In a terminal" monospace block with the `terminalEquivalent` lines (copyable), a "See the exact commands in the Command Log" link that opens the dock, and Next;
    - **Finished:** a summary plus "Delete Practice Repository" and "Keep it";
    - **Missing:** the practice folder is gone → Start Over.
  - A collapse chevron turns it into a pill ("Tutorial · N/11").
  - When the active tab isn't the practice tab (and the practice tab exists), it auto-collapses to the pill with "Return to Practice".
  - A header menu has End Tutorial (a confirm dialog: "Your Practice Repository will be deleted.") and Start Over.
- **Contextual buttons per Mission:**
  - createRepository → "New Repository…" with `initialDir = practice.projectDir`;
  - editFile → "Open hello.txt" + "Show in Finder/Files";
  - addRemote → "Add Remote…" prefilled `{ name: "origin", url: practice.remoteDir }`.
  - The rest rely on "Show me" only: the user performs every Action in the real UI.
- **Spotlight:**
  - a ring (`--color-accent`, 2 px, 6 px radius offset) around `document.querySelector('[data-tutorial-target="…"]')`;
  - tracked with `ResizeObserver` + scroll listeners;
  - it fades in with `spring.default`, stays 4 s, and fades out; Show me again re-triggers it;
  - `pointer-events: none`;
  - reduced motion → a static ring with a cross-fade;
  - a missing target → no ring, and the step text alone (no error).
- **First-launch prominence:** while `firstLaunchSeen === false` and `status === "notStarted"`, the Welcome Tutorial card uses the prominent variant (accent border, larger title, "Not now" secondary). Any choice sets `firstLaunchSeen`.
- **Copy:** `tutorial.*` keys in en and tr, for each Mission's `title`, `goal`, `steps.1…n`, `explain`, and each hint. Turkish uses the formal "siz" register; git terms stay untranslated.
- **Mission 8 steps** (the conflict recipe):
  1. On `<base>`, change the first line of hello.txt and commit.
  2. Switch to `<feature>`, change the same line differently and commit.
  3. Switch back to `<base>` and merge `<feature>`.

- [ ] **Step 1: Write failing tests.**
  - Panel with mocked facts:
    - Mission 1 shows "Mission 1 of 11"; "New Repository…" opens the init dialog with the practice dir prefilled;
    - facts flipping to `isRepository` shows "What happened" and `git init`; Next → Mission 2;
    - the editFile "Open hello.txt" calls `openInEditor(practiceRepoId, "hello.txt", editorCommand)`;
    - addRemote prefills origin + the remote dir;
    - the `mergeAborted` hint text appears;
    - `exists:false` shows Start Over;
    - End Tutorial confirms, then calls `endTutorial`;
    - switching to another tab collapses it to the pill.
  - `Spotlight` positions a ring at a target's rect and renders nothing for an unknown target.
  - `WelcomeScreen`: first launch shows Not now; after Not now the card is the normal variant; active → "Resume Tutorial".
  - `TabBar` shows the Practice badge.
  - i18n completeness test: every `tutorial.*` key exists in both locales (the existing i18n test pattern).
- [ ] **Step 2: Run** `npm test -- tutorial WelcomeScreen TabBar InitDialog AddRemoteDialog i18n`. Expected: FAIL.
- [ ] **Step 3: Implement**, following the apple-design skill.
- [ ] **Step 4: Run** `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(tutorial): tutorial panel, spotlight and entry points`.

### Task 6.9: Manual checks and end-to-end smoke

**Files:** modify `docs/manual-checks.md` (add M32+) and `docs/PLAN.md` (link this plan in the phase table).

- [ ] **Step 1: Add manual checks:**
  - M32: a full Tutorial run in the release build on macOS, all eleven Missions, then the Practice folder deleted on finish;
  - M33: first launch with an empty `GIT_CONFIG_GLOBAL` → identity setup → commit works;
  - M34: Settings → Türkçe + Dark → relaunch keeps both with no flash, and the native menu is in Turkish;
  - M35: external editor `code` from a Finder-launched app, and Show in Finder;
  - M36: mergetool picker `opendiff` with no `merge.tool`;
  - M37: Linux Help button + `Ctrl+,` under Debian 12.
- [ ] **Step 2:** Release-build AX smoke. Launch, dump the AX tree (see memory: `osascript` System Events, as screencapture is denied), and confirm "Mission 1 of 11" and the Welcome setup card are present.
- [ ] **Step 3: Commit** `docs(checks): phase 6 manual checks`.

## Final review fix wave

After 6.9, run a whole-branch review covering correctness, Review Focus items 1–5, i18n completeness (en/tr parity, no untranslated user strings), a11y (keyboard path through the panel, Settings and the Help menu) and Windows readiness. Fix what it finds. Then:
- `scripts/linux-check.sh` (Debian 12), with CI green on all three OSes after the push the user approves;
- a Progress Log entry in `docs/PLAN.md`.

## Dependency order

6.1 → 6.2 → 6.3 → 6.4 → 6.5 → 6.6 → 6.7 → 6.8 → 6.9.
- 6.6 is backend-only and independent of 6.2–6.5. It may run in parallel with them if a second implementer is available, as it touches no shared files except `src/ipc/repo.ts`, `lib.rs` and `error.rs`.
- Everything else is strictly sequential.

## Deferred (decided out of this phase)

- Per-repository identity (`git config user.name` without `--global`).
- Skipping individual Missions, and "do it for me" automation.
- Reopening a resolved conflict (`checkout -m`), `rebase --skip`, and cherry-pick/revert continue/abort (carried from Phase 5; outside the v1 UI scope).
- The mergetool on Windows (still needs the job object).
- The local diagnostics log file (SPEC §17) → Phase 7.
