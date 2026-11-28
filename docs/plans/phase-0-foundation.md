# Phase 0 — Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Tauri 2 app that boots on macOS into ggit's empty app shell, with design tokens/primitives, English+Turkish i18n, and a working git CLI runner whose every invocation appears in the Command Log panel.

**Architecture:** Cargo workspace with a Tauri-free `ggit-core` library and the `src-tauri` shell; React + TypeScript (Vite) UI under `src/`. Rust→TS types via `ts-rs`.

**Tech Stack:** Tauri 2, Rust (stable 1.100), tokio, thiserror, serde, ts-rs; React 19, TypeScript (strict), Vite, CSS Modules, motion, i18next/react-i18next, zustand, @tanstack/react-query, lucide-react, Vitest + Testing Library.

**Spec:** [../SPEC.md](../SPEC.md)

## Global Constraints

- License GPL-3.0-only; every dependency must be GPL-3.0-compatible (MIT/Apache-2.0/BSD/ISC/MPL-2.0 OK).
- Platforms: macOS 12+, Debian 12+ (webkit2gtk-4.1); no POSIX-only assumptions in code paths that Windows will need (use `std::path`, no shelling through `sh -c`).
- `ggit-core` must not depend on `tauri`.
- All mutating git operations go through `GitCli` (ADR-0002). Never invoke git through a shell; pass args as a vector.
- TypeScript `strict: true`; no `any` in committed code.
- UI strings only via i18n keys (`t('...')`); no hard-coded user-visible English in components.
- Git terms (commit, branch, merge, stash, rebase, push, pull, fetch, tag, HEAD) are not translated in `tr.json`.
- Base font size 13px, system font stack and monospace stack exactly as in SPEC §3.
- Package manager: npm. Rust PATH: `export PATH="$HOME/.cargo/bin:$PATH"`.
- Commit only the paths you touched; Conventional Commits messages; end messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. `git` not on PATH → app still boots; `app_info.gitVersion` is `null`; no panic.
2. A git command that fails (non-zero exit) → Command Log entry shows exit code and stderr; runner returns an error the UI can render, not a panic.
3. Git output with non-UTF-8 bytes → decoded lossily, never panics.
4. Turkish locale (`tr-TR`) on the OS → UI starts in Turkish; unknown locale (`de-DE`) → English.
5. `prefers-reduced-motion: reduce` → primitives (Dialog, Toast) use opacity-only transitions.

---

### Task 0.1: Workspace scaffold

**Files:**
- Create: `Cargo.toml` (workspace: members `crates/ggit-core`, `src-tauri`), `crates/ggit-core/{Cargo.toml,src/lib.rs}`, `src-tauri/**` (Tauri 2 app, identifier `dev.goldenbranch.ggit`, productName `ggit`), `package.json`, `vite.config.ts`, `tsconfig*.json`, `index.html`, `src/main.tsx`, `src/App.tsx`, `.gitignore`, `rustfmt.toml`, `eslint.config.js`, `.prettierrc`, `vitest.config.ts` (or inside vite config), `src/test/setup.ts`, `LICENSE` (full GPL-3.0 text), `README.md`.
- Test: `crates/ggit-core/src/lib.rs` (unit), `src/App.test.tsx`.

**Interfaces:**
- Produces: `ggit_core::VERSION: &str` (= `env!("CARGO_PKG_VERSION")`); npm scripts `dev`, `build`, `tauri`, `test` (vitest run), `typecheck` (tsc --noEmit), `lint` (eslint), `format`.

- [ ] **Step 1:** Scaffold with `npm create tauri-app@latest` (React + TS template) or by hand, then restructure into the workspace layout above. Window: title `ggit`, default 1280×800, min 960×600.
- [ ] **Step 2:** Write tests: Rust `version_is_semver` asserts `VERSION.split('.').count() == 3`; Vitest `App renders without crashing` asserts the root element is in the document.
- [ ] **Step 3:** Run `cargo test --workspace` → PASS; `npm test` → PASS; `npm run typecheck` and `npm run lint` → clean; `cargo clippy --workspace -- -D warnings` → clean.
- [ ] **Step 4:** Verify the app compiles: `npm run tauri build -- --debug --no-bundle` succeeds.
- [ ] **Step 5:** Commit `chore: scaffold ggit workspace (Tauri 2 + React + ggit-core)`.

### Task 0.2: git CLI runner and Command Log (Rust core + Tauri bridge)

**Files:**
- Create: `crates/ggit-core/src/cli/mod.rs`, `crates/ggit-core/src/cli/log.rs`, `crates/ggit-core/src/error.rs`, `crates/ggit-core/tests/cli.rs`
- Create: `src-tauri/src/commands/mod.rs`, `src-tauri/src/commands/app.rs`, `src-tauri/src/state.rs`
- Create: `src/ipc/bindings/` (ts-rs output), `src/ipc/commands.ts`, `src/ipc/events.ts`
- Modify: `src-tauri/src/lib.rs` (register state, commands)

**Interfaces:**
- Produces (Rust, `ggit_core::cli`):
  - `pub struct GitCli` with `pub fn discover(sink: Arc<dyn CommandSink>) -> Result<GitCli, GitError>` (finds `git` on PATH; `which` crate allowed), `pub fn with_path(git: PathBuf, sink: Arc<dyn CommandSink>) -> GitCli`, `pub async fn version(&self) -> Result<GitVersion, GitError>`, `pub async fn run(&self, cwd: &Path, args: &[&str]) -> Result<CommandOutput, GitError>` (Ok for any exit code once spawned), `pub async fn run_checked(&self, cwd: &Path, args: &[&str]) -> Result<CommandOutput, GitError>` (non-zero → `GitError::Failed`).
  - `pub struct CommandOutput { pub exit_code: i32, pub stdout: String, pub stderr: String }` (lossy UTF-8).
  - `pub struct GitVersion { pub major: u32, pub minor: u32, pub patch: u32, pub raw: String }`, `pub fn parse_git_version(s: &str) -> Option<GitVersion>` (handles `git version 2.54.0 (Apple Git-157)` and `git version 2.39.5`).
  - `pub trait CommandSink: Send + Sync { fn record(&self, entry: CommandLogEntry); }`
  - `#[derive(Serialize, Clone, TS)] #[serde(rename_all = "camelCase")] pub struct CommandLogEntry { pub id: u64, pub cwd: String, pub args: Vec<String>, pub started_at_ms: u64, pub duration_ms: u64, pub exit_code: Option<i32>, pub stdout: String, pub stderr: String }` (`exit_code: None` when spawn failed; `id` from a process-wide atomic counter).
  - `pub enum GitError` (thiserror): `NotFound`, `Spawn(String)`, `Failed { exit_code: i32, stderr: String }`, `Io(String)`. Serializable to the UI as `{ kind, message }`.
  - Env applied to every run: `GIT_TERMINAL_PROMPT=0` (replaced by askpass in Phase 4), `GIT_OPTIONAL_LOCKS=0` is NOT set for writes.
- Produces (Tauri): command `app_info() -> AppInfo { appVersion: string, gitVersion: string | null, platform: "macos" | "linux" | "windows" }`; event `"command-log"` with payload `CommandLogEntry`. A `TauriSink` implementing `CommandSink` emits that event.
- Produces (TS): `appInfo(): Promise<AppInfo>` in `src/ipc/commands.ts`; `onCommandLog(cb: (e: CommandLogEntry) => void): Promise<UnlistenFn>` in `src/ipc/events.ts`. Types imported from `src/ipc/bindings/`.

- [ ] **Step 1: Write failing tests** in `crates/ggit-core/tests/cli.rs` with a `VecSink` (Mutex<Vec<CommandLogEntry>>):
  - `version_parses_apple_and_plain`: `parse_git_version("git version 2.54.0 (Apple Git-157)")` → `(2,54,0)`; `"git version 2.39.5"` → `(2,39,5)`; `"nonsense"` → `None`.
  - `run_records_successful_command`: `run(tmp, &["--version"])` → `exit_code == 0`, stdout starts with `"git version"`, sink has 1 entry with `args == ["--version"]`, `exit_code == Some(0)`.
  - `run_checked_failure_carries_stderr`: in a non-repo temp dir `run_checked(tmp, &["log"])` → `Err(GitError::Failed { exit_code: 128, stderr })` with `stderr` containing `"not a git repository"`; sink entry has `exit_code == Some(128)`.
  - `missing_git_binary_is_spawn_error`: `GitCli::with_path("/nonexistent/git".into(), sink)` → `run` returns `Err(GitError::Spawn(_))`, sink entry `exit_code == None`.
  - `non_utf8_output_is_lossy`: `git init` a temp repo, create a file whose name contains byte `0xFF` (Unix only, `#[cfg(unix)]`), `run(&["ls-files", "-o"])` → Ok, no panic.
- [ ] **Step 2:** Run `cargo test -p ggit-core` → FAIL (unresolved items).
- [ ] **Step 3:** Implement `ggit_core::cli` per Interfaces using `tokio::process::Command` (`kill_on_drop(true)`).
- [ ] **Step 4:** Run `cargo test -p ggit-core` → PASS.
- [ ] **Step 5:** Implement Tauri `app_info`, `TauriSink`, managed `AppState { git: Option<GitCli> }` (None when git missing — app must still boot). Generate TS bindings (`cargo test -p ggit-core export_bindings` or ts-rs `#[ts(export, export_to = "../../src/ipc/bindings/")]`) and write the TS wrappers.
- [ ] **Step 6:** Vitest `src/ipc/commands.test.ts` using `mockIPC` from `@tauri-apps/api/mocks`: `appInfo()` resolves to the mocked `{ appVersion: "0.1.0", gitVersion: null, platform: "linux" }` unchanged.
- [ ] **Step 7:** `cargo clippy --workspace -- -D warnings`, `npm test`, `npm run typecheck` → clean. Commit `feat(core): git CLI runner with command log events`.

### Task 0.3: Design tokens, motion presets, primitives

**Files:**
- Create: `src/design/tokens.css`, `src/design/global.css`, `src/design/motion.ts`, `src/design/primitives/{Button,IconButton,Tooltip,Dialog,Toast,TextField,Kbd}/{index.tsx,*.module.css}`, `src/design/primitives/index.ts`, tests beside each component (`*.test.tsx`).
- Read: `assets/brand/BRAND.md` for gold accent values (if absent, use `--accent: #C9971C` light / `#E5B53A` dark as placeholders and leave a `/* TODO(brand) */` marker — the orchestrator will reconcile).

**Interfaces:**
- Produces CSS custom properties (both `:root` light and `@media (prefers-color-scheme: dark)` + `[data-theme="dark"|"light"]` overrides): `--bg-window`, `--bg-sidebar`, `--bg-panel`, `--bg-elevated`, `--bg-hover`, `--bg-selected`, `--text-primary`, `--text-secondary`, `--text-tertiary`, `--separator`, `--accent`, `--accent-hover`, `--accent-pressed`, `--accent-contrast`, `--danger`, `--warning`, `--success`, `--focus-ring`, `--lane-0` … `--lane-7`, `--diff-add-bg`, `--diff-del-bg`, `--diff-add-text`, `--diff-del-text`, `--radius-sm|md|lg`, `--space-1..8` (4px grid), `--font-ui`, `--font-mono`, `--text-xs|sm|md|lg|xl` with matching `--tracking-*` and `--leading-*`, `--shadow-popover`, `--shadow-dialog`.
- Produces `src/design/motion.ts`: `export const spring = { default: { type: "spring", bounce: 0, duration: 0.35 }, snappy: { type: "spring", bounce: 0, duration: 0.25 }, momentum: { type: "spring", bounce: 0.2, duration: 0.4 } }` and `useReducedMotionSafe(variants)` returning opacity-only variants when reduced motion is on.
- Produces primitives:
  - `<Button variant="primary"|"secondary"|"ghost"|"danger" size="sm"|"md" loading? />`
  - `<IconButton icon={LucideIcon} label: string />` (label = aria-label + tooltip)
  - `<Tooltip content: ReactNode command?: string shortcut?: string>` — renders explanation, optional `command` in monospace (this is the "Action tooltip shows git command" requirement), optional shortcut via `<Kbd>`; opens after 500ms hover, instantly on focus; origin anchored to trigger.
  - `<Dialog open onOpenChange title description? actions />` — focus trap, Esc closes, scrim, spring scale-from-0.96 + fade; reduced-motion fade only.
  - `<RiskyActionDialog open title consequence: string command?: string confirmLabel onConfirm onCancel />` built on Dialog; confirm button `danger` variant; default focus on Cancel.
  - `toast(message, { kind: "success"|"error"|"info" })` + `<Toaster />`.
  - `<TextField label value onChange error? />`, `<Kbd keys: string[] />` (renders ⌘/Ctrl per platform).
  Use Radix UI primitives (`@radix-ui/react-dialog`, `@radix-ui/react-tooltip`) for a11y behavior if desired (MIT).

- [ ] **Step 1: Write failing tests:**
  - `Button`: pressing Enter/Space triggers onClick; `loading` sets `aria-busy="true"` and disables.
  - `IconButton`: has accessible name equal to `label`.
  - `Tooltip`: on focus of trigger, content and `command` text (`"git pull --ff-only"`) become visible.
  - `Dialog`: Esc calls `onOpenChange(false)`; focus moves inside the dialog on open.
  - `RiskyActionDialog`: Cancel is focused by default; confirm calls `onConfirm` once; `consequence` text is rendered.
  - `Kbd`: with platform mocked to mac renders `⌘`, otherwise `Ctrl`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3:** Implement tokens and primitives (apple-design principles: pressed state on pointer-down `scale(0.97)` 100ms; critically damped springs; popovers scale from trigger; visible focus ring using `--focus-ring`; `prefers-reduced-motion`, `prefers-reduced-transparency`, `prefers-contrast: more` media queries in tokens/global).
- [ ] **Step 4:** `npm test`, `npm run typecheck`, `npm run lint` → clean.
- [ ] **Step 5:** Commit `feat(design): tokens, motion presets and core primitives`.

### Task 0.4: i18n (English + Turkish)

**Files:**
- Create: `src/i18n/index.ts`, `src/i18n/locales/en.json`, `src/i18n/locales/tr.json`, `src/i18n/i18n.test.ts`
- Modify: `src/main.tsx` (init before render), `src-tauri` capabilities to allow `@tauri-apps/plugin-os` `locale`.

**Interfaces:**
- Produces: `initI18n(osLocale: string | null, override?: "en" | "tr" | null): Promise<i18n>`; `resolveLanguage(osLocale: string | null, override?: "en"|"tr"|null): "en" | "tr"` (`tr`, `tr-TR`, `tr_TR` → `"tr"`; anything else/null → `"en"`; override wins).
- Key namespace convention: `app.*`, `welcome.*`, `toolbar.*`, `sidebar.*`, `commandLog.*`, `dialog.*`, `common.*`.

- [ ] **Step 1: Failing tests:** `resolveLanguage("tr-TR") === "tr"`, `resolveLanguage("tr_TR") === "tr"`, `resolveLanguage("de-DE") === "en"`, `resolveLanguage(null) === "en"`, `resolveLanguage("tr-TR", "en") === "en"`; key-parity test: every key in `en.json` exists in `tr.json` and vice versa (deep).
- [ ] **Step 2:** `npm test` → FAIL. **Step 3:** implement. **Step 4:** PASS + typecheck.
- [ ] **Step 5:** Commit `feat(i18n): English and Turkish with OS locale detection`.

### Task 0.5: App shell, Welcome Screen skeleton, Command Log panel

**Files:**
- Create: `src/app/AppShell.tsx` (+ `.module.css`), `src/app/Toolbar.tsx`, `src/app/TabBar.tsx`, `src/app/store/tabs.ts`, `src/features/welcome/WelcomeScreen.tsx`, `src/features/command-log/{CommandLogPanel.tsx,store.ts,CommandLogPanel.module.css}`, tests beside them.
- Modify: `src/App.tsx`, `src-tauri/tauri.conf.json` (macOS: `titleBarStyle: "Overlay"`, `hiddenTitle: true`, traffic lights inset; window effects/vibrancy for sidebar on macOS), `src-tauri/src/lib.rs` if window effects need code.

**Interfaces:**
- Consumes: primitives (0.3), i18n keys (0.4), `onCommandLog` + `appInfo` (0.2).
- Produces:
  - `useTabs` (zustand): `{ tabs: RepoTab[]; activeId: string | null; openTab(path: string): string; closeTab(id: string): void; activate(id: string): void }`, `RepoTab = { id: string; path: string; name: string }` (name = last path segment; opening an already-open path activates it instead of duplicating).
  - `useCommandLog` (zustand): `{ entries: CommandLogEntry[]; open: boolean; append(e): void; clear(): void; toggle(): void }`, capped at 1000 entries (drops oldest).
  - Layout regions with stable test ids: `toolbar`, `sidebar`, `main`, `detail`, `command-log`. Resizable sidebar/detail (`react-resizable-panels` allowed), sizes persisted to localStorage.
  - With no tabs: `main` shows `WelcomeScreen` (title, "Open Repository", "Clone", "New Repository", Tutorial card — buttons are inert placeholders in Phase 0) and sidebar/detail are hidden.
  - Command Log panel: toggled by toolbar button and ⌘J / Ctrl+J; each row shows `git <args>`, exit code badge (success/failed), duration; expanding a row shows stdout/stderr in monospace.

- [ ] **Step 1: Failing tests:**
  - tabs store: `openTab("/a/b/repo")` returns id, `tabs[0].name === "repo"`, `activeId === id`; opening same path twice keeps `tabs.length === 1`; closing active tab activates its neighbor or `null`.
  - command log store: appending 1001 entries keeps 1000 and the first remaining has `id === 2` (when ids 1..1001 appended).
  - `AppShell` with no tabs renders `WelcomeScreen` heading (i18n key `welcome.title`) and no `sidebar` test id.
  - `CommandLogPanel` renders `git log` and a failed badge for an entry `{ args: ["log"], exitCode: 128 }`.
- [ ] **Step 2:** FAIL. **Step 3:** implement (apple-design: translucent toolbar, sidebar vibrancy on macOS with solid fallback, panel open/close via spring along the same path, reduced-motion fallbacks). **Step 4:** PASS + typecheck + lint.
- [ ] **Step 5:** Launch `npm run tauri dev`, confirm the window opens with the Welcome Screen; take a screenshot (`screencapture -l <windowid>` or `screencapture -x`) into the scratchpad for the orchestrator.
- [ ] **Step 6:** Commit `feat(app): app shell, tabs, welcome skeleton and command log panel`.

## Dependency order
0.1 → (0.2 ∥ 0.3 ∥ 0.4) → 0.5. Tasks 0.2 (Rust + `src/ipc`) , 0.3 (`src/design`), 0.4 (`src/i18n`) touch disjoint paths except `package.json`/`src/main.tsx`; whoever needs a new npm dependency installs it and commits only `package.json` + `package-lock.json` hunks they added. If a commit fails due to a concurrent index lock, retry.
