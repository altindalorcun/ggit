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
| 3 | Branches, tags, stash, merge | Branch CRUD/checkout, tags, stash, merge, Risky Action dialogs, Action tooltips, ⌘K palette | — |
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
