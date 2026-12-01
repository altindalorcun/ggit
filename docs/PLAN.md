# ggit — Roadmap & Progress

Spec: [SPEC.md](./SPEC.md) · Glossary: [../GLOSSARY.md](../GLOSSARY.md) · ADRs: [adr/](./adr)

**Resuming after an interruption (e.g. usage limit):** read this file top to bottom, find the first unchecked task in the current phase, check `git log --oneline -20` to confirm what actually landed, then continue. The Progress Log at the bottom is the source of truth for what was verified.

## Execution model
The orchestrator (main Claude session) plans, dispatches one implementer sub-agent per task, then a reviewer sub-agent per task, and records results here. Each phase has its own detailed plan in `docs/plans/`. Sub-agents commit only the paths they touched (`git add <paths>`, never `git add -A`).

Environment notes for every agent:
- Rust: `export PATH="$HOME/.cargo/bin:$PATH"` (rustup installed without profile changes).
- Node 25 / npm 11. Package manager: **npm**.
- Docker is available for Debian 12 build/test verification.

## Phases

| # | Phase | Delivers | Plan |
|---|-------|----------|------|
| 0 | Foundation | Workspace, Tauri app boots, design tokens + primitives, i18n, app shell, git CLI runner + Command Log | [phase-0-foundation.md](./plans/phase-0-foundation.md) |
| 1 | Open repo & graph | Welcome Screen, open repo, Repository Tabs, gitoxide log walk, lane layout, virtualized graph, sidebar refs, commit detail + diff, perf benchmark | [phase-1-open-repo-and-graph.md](./plans/phase-1-open-repo-and-graph.md) |
| 2 | Working copy | Login-shell PATH resolution for GUI launches (macOS Finder/Dock) before the first write, status via gitoxide, fs watcher, stage/unstage file & hunk, discard, commit/amend, Command Preview, Command Log entries tagged by repo + stdout truncation | [phase-2-working-copy.md](./plans/phase-2-working-copy.md) |
| 3 | Branches, tags, stash, merge | Branch CRUD/checkout, tags, stash, merge, Risky Action dialogs, Action tooltips, ⌘K palette | [phase-3-branches-tags-stash-merge.md](./plans/phase-3-branches-tags-stash-merge.md) |
| 4 | Remotes | Clone, init, fetch/pull/push, askpass prompt, divergence dialog, progress streaming | — |
| 5 | Conflicts | Conflict detection, ours/theirs per file & hunk, result editor, mergetool, continue/abort | — |
| 6 | First run & Tutorial | git/identity check, Settings, Tutorial Missions on Practice Repository | — |
| 7 | Packaging & polish | .dmg / .deb / AppImage, Debian 12 verification in Docker, perf pass, a11y, i18n completeness | — |

## Progress Log
<!-- Newest last. One line per verified task: date · phase.task · result · commit -->
- 2026-11-28 · setup · grilling complete, SPEC + ADR-0001/0002 + GLOSSARY written, Rust 1.100 installed, git repo initialised
- 2026-11-28 · phase 0 · all 5 tasks + final review fix wave complete; 88 TS tests + Rust suites green; release build renders under CSP (verified via AX tree) · main @ phase-0-foundation
- 2026-11-28 · phase 1 · 8 tasks + final review fix wave complete; 212 TS tests + Rust suites green; graph first page 326 ms on 100k commits (docs/perf.md) · main @ phase-1-open-repo-and-graph
  - Pending human check (screen was locked): release-app time-to-first-rows, copy-SHA in WKWebView, native AX dump → docs/manual-checks.md (Phase 2.10)
  - Rulings taken: dangling refs skipped (not fatal); diff caps 8 MiB/side + 1.5 s Myers deadline + 5,000 lines + 2,000-char highlight cap; tab repoId null until restored, restore merges by tab id and drops tabs whose canonical path drifted; unloaded selection resolved via findCommitRow; graph pages GC after 45 s; lanes ≥ 12 clamped with edge fade; large-commit file list virtualization + selection debounce deferred to Phase 2
- 2026-12-01 · phase 2 · 12 tasks (2.1–2.10 + 2.6b Linux inotify + 2.8b bounded argv) + final review fix wave complete; 373 TS tests + 324 Rust tests green; status 54 ms warm on 50k files (docs/perf.md) · main @ phase-2-working-copy
  - Pending human checks: docs/manual-checks.md M1–M15 (screen locked throughout; AX end-to-end not run)
  - Rulings taken: one Rust ErrorKind enum for all IPC errors; writes = backend-built single-use plans (5 min TTL, run-time byte-equal rebuild, amend pinned to HEAD); discard-hunk only when the filter round-trip is identity, external drivers never run; custom no-tick watcher + non-recursive inotify on Linux with ENOSPC fallback; non-commit plans invalidate only the worktree; path lists chunked at 24 KiB of path bytes; WIP row always at the top, own lane when HEAD isn't the newest commit; batch actions = one plan; conflicted files read-only until Phase 5; post-commit selection stays on WIP while changes remain; Command Log keeps a 500-entry shell backlog
  - Must fix in Phase 3: remote names containing '/' (Phase 1 carry-over)
  - Deferred to Phase 3: wire describeCommand tooltips to Stage/Unstage/Discard/hunk buttons (spec §1.12); risky-dialog file names should escape hidden chars like command lines; possible double graph bump after commit (run_plan + watcher)
  - Deferred to Windows work: dunce/verbatim `\\?\` paths, NTFS ADS/8.3 names in path helper, Windows quoting overhead in argv budget, job-object kill
  - Deferred minors (can wait): global core.excludesFile not watched; info/ re-arm doesn't force resync; stop queued behind event backlog; timeout drops partial output; C1 chars as \xHH; isHidden gaps (tag chars, fillers, NBSP); stdin preview body unescaped; Clear doesn't clear shell backlog; backlog worst case ~64 MB; WIP free lane vs 12-lane cap; no Shift+Arrow range select; no "N of M ran" on mid-plan failure; scroll lost on tab switch; relative date doesn't tick; tab overflow (Phase 7)
