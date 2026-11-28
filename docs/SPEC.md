# ggit — Product & Technical Specification (v1)

Vocabulary: see [GLOSSARY.md](../GLOSSARY.md). Decisions: see [docs/adr](./adr).

## 1. Product

ggit (goldenbranch git) is an open-source (GPL-3.0) desktop Git client, in the spirit of GitKraken, that lets people use Git through a visual interface instead of the terminal. Teaching is a supporting feature (Tutorial, tooltips, Command Log), not the product's purpose.

### Platforms
- v1: macOS 12+ (Apple Silicon + Intel), Debian 12+ / Ubuntu 22.04+ (x86_64, arm64).
- Later: Windows 10+. Nothing in v1 may assume a POSIX-only path, shell or filesystem behavior without an abstraction that a Windows implementation can fill.
- Runtime requirement: a system `git` ≥ 2.30 on PATH (checked on first launch).

### v1 feature scope
1. **Repositories:** open local repo, clone (URL + destination), init; multiple Repository Tabs in one window, restored on relaunch; recent repositories list.
2. **Commit graph:** all refs, lane-based graph, virtualized; branch/tag/HEAD/remote labels; select a commit → detail panel (message, author, date, SHA, parents, changed files, diff).
3. **Working copy:** live status (filesystem watcher); stage/unstage per file and per hunk; discard (Risky Action); commit, amend; diff viewer (unified, with intra-line highlight).
4. **Branches & tags:** create (from any commit), checkout, delete (Risky), rename; create/delete tags; drag-and-drop not required in v1.
5. **Merge:** merge a branch into current; fast-forward when possible.
6. **Stash:** push (with message, include untracked option), apply, pop, drop (Risky).
7. **Remotes:** fetch (all), pull, push (with upstream setup), force-with-lease push (Risky). Pull obeys `pull.rebase`/`pull.ff`; if unset, `--ff-only`, and on divergence a dialog offers Merge or Rebase with "remember my choice".
8. **Conflicts:** detect conflicted state; per-file Ours/Theirs; per-hunk choose side; simple result editor; "open in external mergetool"; continue/abort merge.
9. **Auth:** delegated to system git (ssh-agent, credential helpers). When git needs a password/passphrase/token, ggit shows an in-app prompt via an askpass helper.
10. **Welcome Screen:** recent repos, Open / Clone / New, Tutorial card (prominent on first launch). First-run check: git installed? `user.name`/`user.email` set? If not → setup step.
11. **Tutorial:** Missions on a Practice Repository (temp dir + local bare repo as remote): init → edit file → stage → commit → branch → commit on branch → merge → create & resolve conflict → push to remote. Each Mission: goal, user performs the Action in the real UI, then ggit explains what happened and shows the terminal equivalent. Skippable; relaunchable from Help menu; progress persisted.
12. **Command transparency:** Command Log panel (bottom, toggleable) lists every git command ggit ran with cwd, exit code, duration, stdout/stderr. Setting "Show Command Preview before running" (default **on**). Every Action's tooltip shows a one-line explanation + its git command.
13. **Risky Actions** (force push, branch delete, hard reset, discard, stash drop) require a confirmation dialog stating exactly what will be lost.
14. **Command palette** (⌘K / Ctrl+K) for all Actions; keyboard shortcuts for common Actions.
15. **i18n:** English + Turkish from day one, default follows OS locale, switchable in Settings. Git terms (commit, branch, merge, stash, rebase…) are not translated.
16. **Settings:** language, theme (system/light/dark), Command Preview toggle, external editor, external mergetool, default clone directory.
17. **Privacy:** no telemetry, no network calls except those git itself makes. Local log file for diagnostics.

### Out of scope for v1
Interactive rebase, cherry-pick, revert UI, reflog UI, submodules, worktrees, LFS UI, blame/history-of-file, built-in file editor, GitHub/GitLab/Bitbucket integrations, auto-update, code signing.

### Performance budgets (measured on Apple Silicon, release build)
- Graph first paint < 1s for a 100k-commit repository; scroll at 60fps.
- Status refresh < 300ms for a 50k-file working tree.
- Idle CPU ≈ 0; changes detected via filesystem watcher (debounced), not polling.
- Benchmark repos: a synthetic 100k-commit repo (generated) and a real large repo (e.g. linux kernel clone) for manual checks.

## 2. Architecture

```
ggit/
├── Cargo.toml                 # Rust workspace
├── crates/ggit-core/          # Pure Rust library: NO Tauri dependency
│   ├── src/read/              # gitoxide-based reads: log walk, refs, status, diff
│   ├── src/graph/             # lane assignment / graph layout
│   ├── src/cli/               # git CLI runner (all writes), command log events
│   ├── src/ops/               # one module per Action family: commit, branch, stash, remote, merge, conflict
│   └── tests/                 # integration tests against temp repos built with the git CLI
├── src-tauri/                 # Tauri 2 shell: IPC commands, events, window, watcher, askpass bridge
├── src/                       # React + TypeScript UI
│   ├── app/                   # shell layout, tabs, routing between Welcome / Repo
│   ├── features/<feature>/    # graph, changes, commit-detail, branches, remotes, stash, conflicts, tutorial, settings, command-log, palette
│   ├── ipc/                   # typed invoke/event wrappers + generated types
│   ├── design/                # tokens.css, primitives (Button, Dialog, Tooltip…), motion presets
│   └── i18n/                  # en.json, tr.json
└── docs/
```

- **Reads** (gitoxide `gix`) and **writes** (`git` CLI) per ADR-0002. After every write, `ggit-core` emits a repo-changed signal; the UI refetches.
- **IPC:** Tauri commands return serde-serialized structs; TypeScript types generated from Rust with `ts-rs` into `src/ipc/bindings/` (generated files committed). Long operations (clone, fetch, push) stream progress via Tauri events.
- **Command Log events:** every CLI invocation emits `{ id, repoPath, args, startedAt, durationMs, exitCode, stdout, stderr }`.
- **Graph:** Rust walks commits (topo + date order) and computes lanes; the UI requests pages of rows by index range; rows render in a virtualized list with the graph column drawn on a canvas per visible window.
- **UI state:** TanStack Query for repo data (keyed per repo, invalidated by repo-changed events); Zustand for UI state (tabs, selection, panels).
- **Styling:** CSS Modules + design tokens as CSS custom properties. No CSS framework.
- **Motion:** `motion` library springs.
- **i18n:** `i18next` + `react-i18next`.
- **Testing:** `cargo test` (unit + integration on real temp repos); Vitest + Testing Library for UI with `@tauri-apps/api/mocks`; manual/visual checks of the running app. Linux builds and tests verified in a Debian 12 Docker container.

## 3. Design language

Apple-grade restraint (apple-design skill), GitKraken-like layout.

- **Layout:** title/toolbar row (Repository Tabs + Actions: Pull, Push, Fetch, Branch, Stash, Pop) · left sidebar (Local branches, Remotes, Tags, Stashes) · center commit graph · right detail panel (commit detail or Changes/staging + commit composer) · bottom Command Log (collapsible).
- **Type:** system font stack (`-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "Segoe UI", Ubuntu, Cantarell, sans-serif`); monospace `ui-monospace, "SF Mono", Menlo, "DejaVu Sans Mono", Consolas, monospace`. Base UI size 13px (macOS standard); size-specific tracking; dense leading for lists.
- **Color:** light/dark following system; gold brand accent (exact values from `assets/brand/BRAND.md`); graph lane palette of 8 distinguishable hues that work in both themes.
- **Materials:** sidebar uses macOS vibrancy (Tauri window effects) on macOS, solid fallback on Linux; toolbars translucent with content scrolling underneath; respect `prefers-reduced-transparency`.
- **Motion:** springs, critically damped by default (`bounce: 0, duration ≈ 0.3–0.4`); popovers/menus scale from their trigger; panels enter and exit along the same path; press feedback on pointer-down; never block input during transitions; `prefers-reduced-motion` → cross-fades.
- **Feedback:** status (progress for network ops), completion (subtle toast), warning (Risky Action dialog), error (inline with git's stderr, expandable).
- **Accessibility:** full keyboard navigation, visible focus rings, ARIA roles on graph rows/lists, contrast ≥ WCAG AA.
