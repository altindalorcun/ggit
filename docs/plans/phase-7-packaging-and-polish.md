# Phase 7 — Packaging & Polish Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ggit ships as an installable `.dmg` (macOS 12+, Apple Silicon + Intel), `.deb` and AppImage (Debian 12+ / Ubuntu 22.04+, x86_64 + arm64). These are verified by installing and launching them in clean environments. The release also closes v1's remaining gaps: a local diagnostics log, the deferred performance and polish items, and accessibility and i18n checks that run in CI.

**Architecture:**
- **Packaging** stays in Tauri's bundler. `tauri.conf.json` carries the metadata and the Debian dependency on `git`.
- **Icons** come from `assets/brand`. The macOS master is used for `.icns`; the Linux variant is used for the PNGs and `.ico`.
- **Verification:**
  - A local Docker script builds the Linux packages on Ubuntu 22.04, the oldest glibc we support. It then installs and launches them under Xvfb in clean `debian:bookworm` and `ubuntu:22.04` containers.
  - A GitHub Actions release workflow does the same for x86_64 and arm64, and builds a universal macOS `.dmg`.
  - On a `v*` tag, the workflow attaches everything to a **draft** release.
- **Diagnostics log:** `tauri-plugin-log` writes to the OS log directory. Each file is capped at 1 MiB, and one older file is kept.
- **Polish:**
  - Rust: graph refreshes are de-duplicated by comparing a digest of the graph's inputs.
  - TS: the banner inset no longer re-renders the graph every frame.
  - Lint rules and jsdom tests lock in accessibility and i18n.

**Tech Stack:** Tauri 2 bundler (`dmg`, `deb`, `appimage`), `tauri-plugin-log` + `log` crate, Docker (`ubuntu:22.04`, `debian:bookworm`, Xvfb), GitHub Actions, `eslint-plugin-jsx-a11y`, `eslint-plugin-i18next`, `axe-core`, Vitest.

**Spec:** [../SPEC.md](../SPEC.md)
- **§1 Platforms:**
  - v1 runs on macOS 12+ (Apple Silicon + Intel) and Debian 12+ / Ubuntu 22.04+ (x86_64, arm64).
  - The runtime needs a system `git` ≥ 2.30.
  - Nothing may assume POSIX-only behaviour without an abstraction.
- **§1 item 15:** i18n in English and Turkish; git terms are not translated.
- **§1 item 17:** privacy. No telemetry and no network calls except git's own. A local log file for diagnostics.
- **§1 Out of scope:** auto-update and code signing.
- **§1 Performance budgets:**
  - graph first paint < 1 s on a 100k-commit repository;
  - 60 fps scrolling;
  - status refresh < 300 ms on a 50k-file tree;
  - idle CPU ≈ 0.
- **§3 Accessibility:** full keyboard navigation, visible focus rings, ARIA roles on graph rows/lists, contrast ≥ WCAG AA. Respect `prefers-reduced-motion` and `prefers-reduced-transparency`.
- **Roadmap row 7 (docs/PLAN.md):** `.dmg` / `.deb` / AppImage, Debian 12 verification in Docker, a performance pass, a11y, i18n completeness. It also carries the items deferred to Phase 7 in the Progress Log:
  - the double graph bump after writes;
  - HEAD over-pinning;
  - the toolbar Command Log button that bypasses the registry;
  - duplicated tooltip composition;
  - the banner inset re-render;
  - tab overflow.

## Rulings taken in this plan (flag to the user at review)

1. **The version stays `0.1.0`.** Choosing the release number and pushing the tag are the user's calls. The release workflow refuses a tag that doesn't match `tauri.conf.json`'s version.
2. **Unsigned artifacts.** Code signing is out of scope in the spec. The README explains Gatekeeper's "Open Anyway" and AppImage's FUSE requirement.
3. **Linux packages are built on Ubuntu 22.04**, locally in Docker and in CI. A binary built against Debian 12's glibc 2.36 would not start on Ubuntu 22.04's glibc 2.35.
4. **Local Docker verification covers the host's architecture only** (arm64 on this Mac). x86_64 is verified in CI; emulating amd64 under QEMU is too slow to be useful.
5. **The release workflow creates a draft release only, and only on a `v*` tag.** Publishing stays manual. Pull requests that touch packaging files run the build-and-smoke jobs without releasing.
6. **The log holds metadata, never content.** It records:
   - lifecycle events: start, version, OS/arch, the git probe;
   - warnings that are `eprintln!` today;
   - panics;
   - failed git invocations, with redacted args (`redact_args`), exit code and duration.

   It never records stdout/stderr bodies, askpass input, or file contents.
7. **Graph refreshes are de-duplicated in Rust, not by a timer.** A re-open bumps the graph generation only when a digest of the graph's inputs changed. Those inputs are every ref's name and target, HEAD's symbolic target and oid, and `.git/shallow`. A suppression window would also hide a real terminal commit made within it.
8. **Tab overflow scrolls.** The tab strip scrolls horizontally: the wheel maps to horizontal, the edges fade, and the active tab is scrolled into view. There is no overflow menu; ⌘1–9 and the palette already reach every tab.

## Global Constraints

- **Platforms:** macOS 12+ universal (`aarch64` + `x86_64`); Debian 12+ / Ubuntu 22.04+ on `amd64` and `arm64`.
- **The `.deb` declares `Depends: git (>= 1:2.30)`.** Debian's git package has epoch `1:`.
- **Bundle identifier `dev.goldenbranch.ggit`, product name `ggit`, license `GPL-3.0-only`.** All three stay unchanged.
- **No network calls from the app** other than git's own. The log plugin writes locally only, with no webview or remote targets.
- **No auto-update and no signing or notarization steps.**
- **Cross-layer rules carried from Phases 4–6:**
  - `ggit-core` has no `tauri` dependency (the `log` facade is fine).
  - Never hold a std lock across `.await`.
  - New error kinds are variants of the one `ErrorKind`, with en + tr copy in the formal "siz" register.
  - Git terms stay untranslated.
  - Ref, file and label strings pass `escapeHidden`.
  - TS strict, no `any`.
  - Windows-ready: no POSIX-only path assumptions.
  - Generated bindings are committed (`npm run check:bindings`).
- **UI design:** use the apple-design skill.
  - Critically damped springs; reduced motion → cross-fades.
  - Full keyboard path, visible focus, WCAG AA.
- **Verification before claiming done:** `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `cargo fmt --all --check`, `cargo test --workspace`, `cargo clippy --workspace --all-targets --all-features -- -D warnings`.
- Rust needs `export PATH="$HOME/.cargo/bin:$PATH"`.
- Commit only the paths you touched. Use Conventional Commits, ending with the session trailer lines given in the dispatch.
- Work on branch `phase-7-packaging-and-polish`.

## Review Focus

1. **The oldest supported Linux:** the `.deb` and AppImage built here start on a clean Ubuntu 22.04 and a clean Debian 12, and `apt` pulls in `git`. *(Tasks 7.2 and 7.3: the smoke step requires the process to be alive after 15 s under Xvfb.)*
2. **A clean Mac:** the `.app` inside the `.dmg` runs natively on both Apple Silicon and Intel, and declares macOS 12. *(Task 7.1 checks `lipo -archs` = `x86_64 arm64` and `LSMinimumSystemVersion` = `12.0`; Task 7.3 does the same in CI.)*
3. **The log never holds a secret, and never grows past about 2 MiB:**
   - a failed `git push https://user:pw@host/x.git` is logged as `https://user:***@host/x.git`;
   - stdout and stderr bodies never appear.

   *(Task 7.4 tests.)*
4. **De-duplication must not drop a real change.** Each of these still bumps the graph:
   - `git commit --amend` with the same tree;
   - `git branch -f other HEAD~1`;
   - `git checkout` between two branches at the same commit (only HEAD's symbolic target changes);
   - `git pack-refs --all` followed by a ref update;
   - `git fetch --deepen`, which changes `.git/shallow`.

   *(Task 7.5 tests.)*
5. **A release tag that doesn't match the app's version** (`v0.2.0` while `tauri.conf.json` says `0.1.0`) fails the release job before anything is uploaded. *(Task 7.3.)*

---

### Task 7.1: Brand icons and bundle metadata

**Files:**
- Modify: `src-tauri/icons/*` (regenerated), `src-tauri/tauri.conf.json`
- Create: `src/packaging.test.ts`

**Interfaces:**
- Produces: `tauri.conf.json` `bundle` values that Tasks 7.2 and 7.3 build from.
- Produces: the artifact names Tauri derives from them: `ggit_<version>_<arch>.deb`, `ggit_<version>_<arch>.AppImage` and `ggit_<version>_<arch>.dmg`.

- [ ] **Step 1: Write the failing test** `src/packaging.test.ts`. It reads `src-tauri/tauri.conf.json` and asserts:
  - `bundle.targets` equals `["app", "dmg", "deb", "appimage"]`;
  - `bundle.category === "DeveloperTool"`;
  - `bundle.license === "GPL-3.0-only"`;
  - `bundle.licenseFile === "../LICENSE"`;
  - `bundle.homepage === "https://github.com/altindalorcun/ggit"`;
  - `bundle.publisher === "ggit contributors"`;
  - `bundle.copyright === "© 2026 ggit contributors"`;
  - `bundle.shortDescription === "A desktop Git client"`;
  - `bundle.macOS.minimumSystemVersion === "12.0"`;
  - `bundle.linux.deb.depends` contains `"git (>= 1:2.30)"`;
  - `bundle.linux.deb.section === "vcs"`;
  - `version === "0.1.0"`, and `identifier === "dev.goldenbranch.ggit"`.

  A second test asserts that every path in `bundle.icon` exists and that `icons/icon.png` is a 512×512 PNG, read from the IHDR bytes.
- [ ] **Step 2: Run** `npx vitest run src/packaging.test.ts`. Expected: FAIL on `targets`.
- [ ] **Step 3: Regenerate the icons** exactly as `assets/brand/BRAND.md` § "App icons per platform" says:
  - `npx tauri icon assets/brand/app-icon-1024.png` writes into `src-tauri/icons`;
  - `npx tauri icon assets/brand/app-icon-linux-1024.png -o <scratch dir>`;
  - copy that run's PNGs and `icon.ico` over the ones in `src-tauri/icons`, and keep `icon.icns` from the first run.

  Delete generated folders the app doesn't use (`android/`, `ios/`) if the CLI creates them.
- [ ] **Step 4: Set the bundle values** from Step 1 in `tauri.conf.json`, and add `longDescription`: "ggit lets you use Git through a visual interface: commit graph, staging, branches, stash, remotes, conflict resolution and a built-in Tutorial. Every action shows the git command it runs."
  - Keep `bundle.icon` listing `32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns` and `icon.ico`.
  - Set `bundle.linux.appimage.bundleMediaFramework` to `false`.
- [ ] **Step 5: Run** `npx vitest run src/packaging.test.ts`. Expected: PASS.
- [ ] **Step 6: Build a universal `.dmg` locally:**
  - `rustup target add x86_64-apple-darwin aarch64-apple-darwin`;
  - `CI=true npm run tauri build -- --target universal-apple-darwin --bundles app,dmg`. `CI=true` skips the Finder AppleScript styling, which needs permissions this machine lacks.

  Expected:
  - `target/universal-apple-darwin/release/bundle/dmg/ggit_0.1.0_universal.dmg` exists;
  - `lipo -archs` on `…/bundle/macos/ggit.app/Contents/MacOS/ggit` prints `x86_64 arm64`;
  - `/usr/libexec/PlistBuddy -c 'Print LSMinimumSystemVersion' …/ggit.app/Contents/Info.plist` prints `12.0`.

  Record these outputs in the report.
- [ ] **Step 7: Commit** the icons, `tauri.conf.json` and `src/packaging.test.ts`: `build(bundle): brand icons and package metadata`.

### Task 7.2: Linux packages built and smoke-tested in Docker

**Files:**
- Create: `scripts/linux/Dockerfile.package`, `scripts/linux-package.sh`
- Modify: `.gitignore` (add `target/linux-dist/` if `target/` isn't already ignored)

**Interfaces:**
- Consumes: Task 7.1's bundle config.
- Produces: `scripts/linux-package.sh`, which Task 7.12 and future releases run. It exits non-zero on any failed build or smoke.

- [ ] **Step 1: Write `scripts/linux/Dockerfile.package`:**
  - `FROM ubuntu:22.04`;
  - Node 24 from NodeSource (`https://deb.nodesource.com/setup_24.x`);
  - Rust `1.100.1` (same `ARG RUST_VERSION` as `scripts/linux/Dockerfile`);
  - Tauri's Linux build dependencies (the same apt list as `scripts/linux/Dockerfile`), plus `file`;
  - the unprivileged `builder` user and `/work`, as in the existing Dockerfile.
- [ ] **Step 2: Write `scripts/linux-package.sh`** with `set -euo pipefail`, the same docker checks and the same read-only repo mount pattern as `scripts/linux-check.sh`. It has two phases.
  - **Build:**
    - copy the sources into `/work` (excluding `target`, `node_modules` and `.git`);
    - `npm ci`;
    - `APPIMAGE_EXTRACT_AND_RUN=1 npm run tauri build -- --bundles deb,appimage`;
    - copy `*.deb` and `*.AppImage` to a writable bind mount `$repo/target/linux-dist/`.

    Cargo and npm caches go in named volumes `ggit-pkg-registry`, `ggit-pkg-target` and `ggit-pkg-npm`.
  - **Smoke:** for each of `debian:bookworm` and `ubuntu:22.04`, run a fresh container with `target/linux-dist` mounted read-only, as root. It must:
    - `apt-get update && apt-get install -y /dist/*.deb xvfb xauth`, which proves `git` is pulled in as a dependency;
    - assert `dpkg -s git` shows a version ≥ 2.30;
    - assert `/usr/bin/ggit` is executable;
    - assert `/usr/share/applications/ggit.desktop` exists and contains `Categories=` with `Development`;
    - assert an icon exists under `/usr/share/icons/hicolor/`;
    - as a non-root user, run `xvfb-run -a timeout 15 ggit` and require exit code `124` (still alive when killed). Any other code fails and prints the output.
    - then run the AppImage the same way with `--appimage-extract-and-run`.

    Set `WEBKIT_DISABLE_COMPOSITING_MODE=1` if WebKitGTK needs it under Xvfb; that is an environment workaround, not an app change.
- [ ] **Step 3: Run** `scripts/linux-package.sh`. Expected:
  - exit 0;
  - `target/linux-dist/` holds `ggit_0.1.0_arm64.deb` and `ggit_0.1.0_aarch64.AppImage`;
  - the log shows four smoke passes: deb and AppImage on each image.

  If Docker's disk is full, remove only the `ggit-pkg-*` volumes and retry. Never prune other images or volumes.
- [ ] **Step 4: Commit** the Dockerfile, the script and `.gitignore`: `build(linux): build and smoke-test .deb and AppImage in Docker`.

### Task 7.3: Release workflow

**Files:**
- Create: `.github/workflows/release.yml`, `scripts/check-release-version.mjs`
- Test: `src/releaseVersion.test.ts`

**Interfaces:**
- Consumes: Task 7.1's config, and Task 7.2's smoke commands (reuse the same assertions inline; Docker isn't needed on the runner).
- Produces: `checkReleaseVersion(tag: string, configVersion: string): string | null` (an error message, or `null` when they match), exported from `scripts/check-release-version.mjs`. Run as a CLI with `node scripts/check-release-version.mjs <tag>`, it exits 1 with the message on mismatch.

- [ ] **Step 1: Write failing tests** in `src/releaseVersion.test.ts`:
  - `checkReleaseVersion("v0.1.0", "0.1.0") === null`;
  - `checkReleaseVersion("v0.2.0", "0.1.0")` contains both versions;
  - `checkReleaseVersion("0.1.0", "0.1.0")` is not null (a missing `v` is refused);
  - `checkReleaseVersion("v0.1.0-rc.1", "0.1.0")` is not null.
- [ ] **Step 2: Run** `npx vitest run src/releaseVersion.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `scripts/check-release-version.mjs`, which reads `src-tauri/tauri.conf.json` when run as a CLI.
- [ ] **Step 4: Run the test.** Expected: PASS.
- [ ] **Step 5: Write `.github/workflows/release.yml`:**
  - **Triggers:**
    - `push: tags: ["v*"]`;
    - `workflow_dispatch`;
    - `pull_request` with `paths`: `.github/workflows/release.yml`, `src-tauri/tauri.conf.json`, `src-tauri/icons/**`, `scripts/linux/**`, `scripts/linux-package.sh`, `scripts/check-release-version.mjs`.
  - **Top-level settings:** `permissions: contents: read`, and `RUST_VERSION: 1.100.1` as in `ci.yml`.
  - **Job `macos`** (`macos-latest`):
    - Node 24 and the Rust toolchain with targets `aarch64-apple-darwin` and `x86_64-apple-darwin`;
    - `npm ci`, then `npm run tauri build -- --target universal-apple-darwin --bundles app,dmg`;
    - assert `lipo -archs` = `x86_64 arm64` and `LSMinimumSystemVersion` = `12.0`;
    - upload the `.dmg` as an artifact.
  - **Job `linux`** (matrix `ubuntu-22.04` and `ubuntu-22.04-arm`):
    - the build dependencies from `ci.yml`, `npm ci`, and `npm run tauri build -- --bundles deb,appimage`;
    - smoke: `sudo apt-get install -y ./…/*.deb xvfb`, the same assertions as Task 7.2 (exit `124` after `xvfb-run -a timeout 15 ggit`), and the AppImage via `--appimage-extract-and-run`;
    - upload the `.deb` and `.AppImage` as artifacts.
  - **Job `release`:**
    - runs only on tag pushes (`if: startsWith(github.ref, 'refs/tags/v')`), needs `macos` and `linux`, and has `permissions: contents: write`;
    - first runs `node scripts/check-release-version.mjs "$GITHUB_REF_NAME"`;
    - downloads the artifacts;
    - runs `gh release create "$GITHUB_REF_NAME" --draft --generate-notes <files>`.

    The version check also runs as the first step of `macos` and `linux` on tag pushes, so a mismatched tag builds nothing.
- [ ] **Step 6: Validate** the YAML with `npx --yes @action-validator/cli .github/workflows/release.yml`, or `actionlint` if installed. Expected: no errors. The real run happens on the phase PR through the `pull_request` paths trigger; record its result in Task 7.12.
- [ ] **Step 7: Commit:** `ci(release): build, smoke-test and draft-release the packages`.

### Task 7.4: Local diagnostics log

**Files:**
- Modify: `src-tauri/Cargo.toml`, `src-tauri/src/lib.rs`, `src-tauri/src/session.rs:476,505`, `src-tauri/src/askpass.rs:593`, `src-tauri/src/netops.rs:304`, `src-tauri/capabilities/default.json`
- Modify: `crates/ggit-core/Cargo.toml` (add `log = "0.4"`), and the git CLI runner in `crates/ggit-core/src/cli/` where each invocation finishes
- Create: `src-tauri/src/commands/diagnostics.rs` (`reveal_log_file`)
- Modify: `src/app/appMenu.ts` (Help submenu), `src/app/HelpMenu.tsx`, `src/ipc/` (wrapper), `src/i18n/locales/en.json`, `src/i18n/locales/tr.json`, `src/app/ErrorBoundary.tsx`, `src/main.tsx`, `package.json` (`@tauri-apps/plugin-log`)
- Test: `crates/ggit-core/src/cli/` unit test, `src-tauri/src/lib.rs` or `diagnostics.rs` unit tests, `src/app/appMenu.test.ts`, `src/app/HelpMenu.test.tsx`

**Interfaces:**
- Produces:
  - `ggit_core::cli::log_line(entry: &CommandLogEntry) -> Option<String>`: `None` for exit code 0; otherwise `"git <redacted args> exited <code> after <ms> ms in <cwd>"`. Use the existing redaction (`redact_args`) and the Command Log entry type the runner already builds; never stdout/stderr.
  - The Tauri command `reveal_log_file() -> Result<(), AppError>`, wrapped in TS as `revealLogFile(): Promise<void>`. On failure it returns `ErrorKind::OpenFailed`, the existing kind.
  - The i18n keys `appMenu.showLog` (en "Show Log File", tr "Günlük Dosyasını Göster") and `help.showLog` (same copy).

- [ ] **Step 1: Write failing Rust tests for `log_line`:**
  - an exit-0 entry gives `None`;
  - an exit-128 `push https://user:pw@host/x.git main` entry gives a line containing `https://user:***@host/x.git` (match the existing redaction's mask exactly), `exited 128`, and neither `pw` nor any of the entry's stdout or stderr text.
- [ ] **Step 2: Run** `cargo test -p ggit-core log_line`. Expected: FAIL.
- [ ] **Step 3: Implement `log_line`.** Call `log::warn!("{line}")` from the runner after each finished invocation whose `log_line` is `Some`.
- [ ] **Step 4: Register `tauri-plugin-log`** first in the builder in `lib.rs`:
  - target `TargetKind::LogDir { file_name: Some("ggit".into()) }` only (no Stdout in release; add `Stdout` under `cfg(debug_assertions)`);
  - level `Info`;
  - `max_file_size(1_048_576)` and `RotationStrategy::KeepOne`.

  Then:
  - in `.setup`, log one line: `ggit <version> on <os>/<arch>; git: <probe result>`;
  - install `std::panic::set_hook` that logs `panic at <location>: <message>` with `log::error!`, then calls the previous hook;
  - replace each listed `eprintln!` with `log::warn!` (same text);
  - add `log:default` to the capabilities.
- [ ] **Step 5: Write failing UI tests:**
  - the Help menu (native item list in `appMenu.test.ts` and `HelpMenu.test.tsx`) contains a "Show Log File" item that calls `revealLogFile`;
  - a rejected `revealLogFile` shows the `openFailed` toast.
- [ ] **Step 6: Implement:**
  - `reveal_log_file` (path from `app.path().app_log_dir()` joined with `ggit.log`; create the dir if missing; reveal the file if it exists, else the dir, via `tauri_plugin_opener::reveal_item_in_dir`);
  - the TS wrapper and the menu items;
  - the JS side: `ErrorBoundary` and `window` `error` / `unhandledrejection` call `error()` from `@tauri-apps/plugin-log` with the message and stack only.
- [ ] **Step 7: Run** the TS tests, `cargo test --workspace` and `npm run check:bindings`. Expected: PASS.
- [ ] **Step 8: Commit:** `feat(diagnostics): local log file with Help › Show Log File`.

### Task 7.5: One graph refresh per write

**Files:**
- Modify: `src-tauri/src/session.rs` (`reopen` ~395, `bump` ~377, `invalidate` 466-491)
- Test: `src-tauri/src/session.rs` tests (or the existing session test module)

**Interfaces:**
- Produces:
  - `fn graph_inputs_digest(repo: &Repo) -> u64` in `session.rs`. It hashes HEAD's symbolic name (or `"detached"`) and HEAD's oid, every reference's full name and target (an oid, or the symbolic target), and the bytes of `.git/shallow` if present. The repository's own state decides the order; sort the names.
  - `Session` gains `last_graph_inputs: Mutex<Option<u64>>`.
  - `reopen` bumps the graph generation only when the new digest differs from the stored one, or when the open failed or recovered.
  - `invalidate` sets `RepoChanged.refs` to `scope.refs && graph_inputs_changed`. `config` stays as is.
- Consumes: nothing new from earlier tasks.

- [ ] **Step 1: Write failing tests** on a real temp repo through the session:
  - **The echo:** after a commit plan runs and its invalidation is applied, a second `invalidate({ refs: true, worktree: true, config: false })` with no change on disk leaves `graph_generation` unchanged and emits `refs: false`.
  - **Real changes still bump.** Each of these, done with the test's git and followed by a `refs: true` invalidate, advances `graph_generation` and emits `refs: true` (Review Focus 4):
    - `commit --amend --no-edit`;
    - `branch -f other HEAD~1`;
    - `checkout` to a second branch at the same commit;
    - `pack-refs --all` then `update-ref refs/heads/x HEAD~1`;
    - writing `.git/shallow`.
  - **A failed open still bumps:** with `.git` renamed away, `invalidate` advances `graph_generation`.
- [ ] **Step 2: Run** `cargo test -p ggit session`. Expected: the echo test FAILS; the real-change tests pass already.
- [ ] **Step 3: Implement** as specified in Interfaces. The digest is computed inside `reopen`'s blocking section, under the invalidation guard. Never hold the guard across `.await`.
- [ ] **Step 4: Run** `cargo test --workspace`. Expected: PASS, including the existing generation and `whenRepoRefreshed` tests.
- [ ] **Step 5: Commit:** `perf(session): skip graph refetch when refs did not change`.

### Task 7.6: The merge banner no longer re-renders the graph every frame

**Files:**
- Modify: `src/features/merge/MergeBanner.tsx:37-49,195`, `src/app/AppShell.tsx:106-116`, `src/features/graph/GraphView.tsx:258-330,514,601,681`, `src/features/graph/GraphView.module.css`
- Test: `src/features/merge/MergeBanner.test.tsx`, `src/features/graph/GraphView.test.tsx`

**Interfaces:**
- Produces:
  - `MergeBanner` prop `onHeightChange(height: number)` is called only with **settled** heights: the natural height when its open animation completes, and `0` when its close completes.
  - A new `liveInsetRef` contract: `MergeBanner` writes the in-flight height to a CSS custom property `--banner-live-inset` (px) on the element `AppShell` passes as `insetHost: RefObject<HTMLElement>`.
  - `GraphGrid` keeps using the settled `topInset` for the virtualizer's `paddingStart` and `scrollPaddingStart`. Its rows container gets `transform: translateY(calc(var(--banner-live-inset, <settled>px) - <settled>px))`, so rows follow the banner during the animation without a React render.

- [ ] **Step 1: Write failing tests:**
  - `MergeBanner`: when 10 ResizeObserver callbacks fire during an animation, `onHeightChange` is called once with the settled height. Use the existing ResizeObserver mock pattern in the repo's tests and complete the animation via motion's `onAnimationComplete`. With reduced motion, it is called once.
  - `GraphView`: a React `Profiler` around `GraphView` records 1 commit (not 10) for the same sequence. `--banner-live-inset` is set on the host element.
- [ ] **Step 2: Run** those tests. Expected: FAIL.
- [ ] **Step 3: Implement** as specified in Interfaces. Remove the per-frame `setBannerHeight`. Keep the existing graph-scroll behaviour: when the banner opens at the top of the list, the first row stays visible.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `perf(merge): animate the banner inset without re-rendering the graph`.

### Task 7.7: Plans pin HEAD only when they depend on it

**Files:**
- Modify: `src-tauri/src/ops.rs` (`Fingerprint::Refs` 166-174, `verify` 761-776, `refs_plan` 611-623, `plan_create_branch` ~1079-1095, `plan_create_tag` ~1141-1160)
- Test: `src-tauri/src/ops.rs` test module

**Interfaces:**
- Produces:
  - `Fingerprint::Refs.head: Option<String>`. `None` means "HEAD's branch is not part of this plan" and `verify` skips the `head_symbolic` check.
  - `refs_plan(repo, names, action, pin_head: bool)`.
  - Callers:
    - `plan_create_branch` passes `pin_head = checkout || start == "HEAD"`, and includes `"HEAD"` in `names` only in that case;
    - `plan_create_tag` passes `pin_head = target == "HEAD"`;
    - every other caller (checkout, merge, pull, push, …) passes `true`.

- [ ] **Step 1: Write failing tests:**
  - **Branch from an oid, no checkout:** a `plan_create_branch` from a commit oid with `checkout = false`, then a commit on HEAD made by the test's git. The plan still runs, and the branch points at the oid.
  - **Tag on a named commit:** a `plan_create_tag` on a named commit, then `git switch` to another branch. The plan still runs.
  - **With checkout:** a `plan_create_branch` with `checkout = true`, then a commit on HEAD. The plan expires with the existing head-moved / plan-expired kind (unchanged).
- [ ] **Step 2: Run** `cargo test -p ggit ops`. Expected: the first two FAIL.
- [ ] **Step 3: Implement** as specified in Interfaces.
- [ ] **Step 4: Run** `cargo test --workspace`. Expected: PASS.
- [ ] **Step 5: Commit:** `fix(ops): pin HEAD only for plans that depend on it`.

### Task 7.8: One tooltip composer; the Command Log button goes through the registry

**Files:**
- Create: `src/features/actions/actionTooltip.ts`
- Modify: `src/app/Toolbar.tsx:104-125,168-193`, `src/features/actions/ActionButton.tsx:19-27`, `src/features/remotes/NetworkProgress.tsx:~138`, the CSS modules whose `.reason` style moves (`Toolbar.module.css:95`, `ActionButton.module.css:20`)
- Test: `src/features/actions/actionTooltip.test.tsx`, `src/app/Toolbar.test.tsx`

**Interfaces:**
- Produces: `actionTooltip(action: RepoAction): TooltipProps`. It returns `{ content, command, shortcut }`:
  - `content` is the description, plus the `disabledReason` line when disabled, rendered in one shared `.reason` style moved into the `Tooltip` primitive's CSS;
  - `command` is `action.command`;
  - `shortcut` is `action.shortcut`.

  `ToolbarAction`, `ActionButton` and `NetworkProgress` spread it into `<Tooltip>`.
- Consumes: `RepoAction` (`registry.ts:163`) and `useRepoActions`' `toggleCommandLog` action (`useRepoActions.ts:276`).

- [ ] **Step 1: Write failing tests:**
  - **`actionTooltip`:** an enabled action gives description, command and shortcut. A disabled action's content contains the reason. A non-git action has `command === null`.
  - **Toolbar:** the Command Log button is rendered from the registry action. It has the same label, the `aria-pressed` state that follows the panel, and the `Mod+J` shortcut, and clicking it calls the action's `perform`. Use a spy on the registry action rather than `useCommandLog.toggle` directly.
- [ ] **Step 2: Run** those tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Replace the hand-built Command Log `IconButton` with `ToolbarAction` for `toggleCommandLog`, adding an `aria-pressed` passthrough.
  - Route the three composers through `actionTooltip`.
  - Leave the hand-written explanatory tooltips that aren't registry actions (ChangesPanel, DiffView, ConflictView, …) unchanged.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `refactor(actions): one tooltip composer; Command Log button via registry`.

### Task 7.9: Tab strip overflow

**Files:**
- Modify: `src/app/TabBar.tsx:105-160`, `src/app/TabBar.module.css`
- Test: `src/app/TabBar.test.tsx`

**Interfaces:**
- Produces: the tab strip as a horizontal scroller (`overflow-x: auto`, no visible scrollbar).
  - The two grid layers (`.tablist`, `.closeLayer`) stay inside the scroller, so they keep their alignment.
  - A vertical wheel delta scrolls the strip horizontally.
  - Edge fades appear (CSS `mask-image`) only on a side that has hidden tabs.
  - On activation, by click, keyboard or ⌘1–9, the active tab is scrolled into view with `scrollIntoView({ block: "nearest", inline: "nearest" })`.
  - With reduced motion there is no smooth scrolling.

- [ ] **Step 1: Write failing tests** (jsdom; mock `scrollIntoView` and the element's `scrollWidth`/`clientWidth`):
  - activating the last of 20 tabs calls `scrollIntoView` with `inline: "nearest"` on that tab;
  - a wheel event with `deltaY: 120` changes `scrollLeft`;
  - the "fade-end" class or attribute is present when `scrollWidth > clientWidth` and `scrollLeft === 0`, and the "fade-start" one when scrolled to the end;
  - arrow-key navigation is unchanged (the existing tests keep passing).
- [ ] **Step 2: Run** `npx vitest run src/app/TabBar.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** as specified in Interfaces.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(tabs): scroll the tab strip when tabs overflow`.

### Task 7.10: Accessibility pass

**Files:**
- Modify: `eslint.config.js`, `package.json` (devDependencies `eslint-plugin-jsx-a11y`, `axe-core`), any component the new lint or axe checks flag, and `src/design/tokens.css` only if a contrast pair fails
- Create: `src/test/axe.ts`, `src/design/contrast.test.ts`, `src/a11y.test.tsx`

**Interfaces:**
- Produces: `expectNoAxeViolations(container: Element): Promise<void>` in `src/test/axe.ts`. It runs `axe-core` with the `color-contrast` rule disabled (jsdom has no layout), and on failure it lists each violation's id and target.

- [ ] **Step 1: Add `jsxA11y.flatConfigs.recommended`** to `eslint.config.js` for `src/**/*.tsx`, then run `npm run lint`. Fix every finding in the components. A rule may be turned off only with a one-line comment in the config naming the false positive.
- [ ] **Step 2: Write the contrast tests** in `src/design/contrast.test.ts`. They parse `tokens.css` and resolve each theme: `:root` for light, the `prefers-color-scheme: dark` block for dark, and the `prefers-contrast: more` block over each. Any `rgba` is composited over the pair's background. The test asserts, per theme:
  - `--text-primary` and `--text-secondary` on each of `--bg-window`, `--bg-panel`, `--bg-sidebar` and `--bg-elevated` are ≥ 4.5;
  - `--accent` on `--bg-window` and `--bg-panel` is ≥ 4.5;
  - `--accent-contrast` on `--accent` is ≥ 4.5;
  - `--focus-ring` on `--bg-window`, `--bg-panel` and `--bg-selected` is ≥ 3;
  - each `--lane-0` to `--lane-7` on `--bg-window` is ≥ 3.

  Use WCAG 2.x relative luminance.
- [ ] **Step 3: Run it.** For any failing pair, adjust only that token's lightness, keeping its hue and the brand values in `assets/brand/BRAND.md`. Re-run until it passes, and list every changed token with before/after ratios in the report.
- [ ] **Step 4: Write `src/a11y.test.tsx`.** It renders each surface with the existing test providers and mocks, and calls `expectNoAxeViolations`:
  - the Welcome Screen with recent repos;
  - the Settings dialog;
  - the Command Palette, open;
  - the Changes panel with staged and unstaged files;
  - the Command Log panel with entries;
  - a `RiskyActionDialog`;
  - the Tutorial panel;
  - the graph with a few rows.
- [ ] **Step 5: Run it, fix the violations in the components, and re-run.** Expected: PASS.
- [ ] **Step 6: Run** `npm run lint` and `npm test`. Expected: PASS.
- [ ] **Step 7: Commit** the tooling and tests (`test(a11y): …`) separately from the component fixes (`fix(a11y): …`).

### Task 7.11: i18n completeness

**Files:**
- Modify: `eslint.config.js`, `package.json` (`eslint-plugin-i18next`), `src/i18n/i18n.test.ts`, `src/i18n/locales/en.json`, `src/i18n/locales/tr.json`, and any component with a hard-coded user-visible string
- Create: `src/i18n/keys.test.ts`

**Interfaces:**
- Produces: `DYNAMIC_KEY_PREFIXES: readonly string[]`, exported from `src/i18n/keys.test.ts`. It lists the template-literal prefixes the app builds keys from:
  - `sidebar.aheadBehind.`
  - `tutorial.confirm.`
  - `tutorial.hints.`
  - `tutorial.missions.`
  - `diff.side.`
  - `diff.noneLeft.`
  - `detail.status.`
  - `merge.banner.`
  - `conflicts.`
  - `conflicts.kind.`
  - `welcome.clone.urlReasons.`
  - `welcome.clone.nameReasons.`
  - `actions.`
  - `errors.`

  Plus any others the scan finds.

- [ ] **Step 1: Write `src/i18n/keys.test.ts`.** It scans every non-test `src/**/*.{ts,tsx}` for literal keys: `t("…")`, `t('…')`, `i18nKey="…"`, and the `*Key: "…"` fields the registry and Mission copy use. It then asserts:
  - **Used keys exist:** each literal key exists in `en.json`. Plural keys count when `key_one` and `key_other` exist.
  - **Dynamic prefixes are real:** every template-literal key found starts with an entry of `DYNAMIC_KEY_PREFIXES`, and each prefix has at least one key in `en.json`.
  - **No dead copy:** every `en.json` key is used literally or falls under a dynamic prefix.
- [ ] **Step 2: Run it.** Fix missing keys by adding en + tr copy, in the formal "siz" register with git terms untranslated. Delete dead keys from both locales. Re-run until PASS.
- [ ] **Step 3: Add `i18next/no-literal-string`** in `mode: "jsx-text-only"` for `src/**/*.tsx` (tests excluded), then run `npm run lint`. Move each flagged UI string into the locales. Command examples that are literal git syntax (`placeholder="code"`, `placeholder="origin"`) may stay, with an inline disable naming why.
- [ ] **Step 4: Add a test to `src/i18n/i18n.test.ts`:**
  - every `_one` key has its `_other` in both locales;
  - no tr value contains an unreplaced English sentence: a tr value byte-equal to its en value is allowed only when it is in an explicit allowlist of git terms and command strings.
- [ ] **Step 5: Run** `npm run lint` and `npm test`. Expected: PASS.
- [ ] **Step 6: Commit:** `test(i18n): every key used, every used key translated`.

### Task 7.12: Measurements, docs and manual checks

**Files:**
- Modify: `docs/perf.md`, `README.md`, `docs/manual-checks.md`, `docs/PLAN.md` (phase table row 7 links this plan)

**Interfaces:**
- Consumes: Tasks 7.1–7.11. The measurements run on the finished branch.

- [ ] **Step 1: Re-measure** with the existing benchmarks:
  - `cargo run --release -p ggit-core --example bench_graph` and `--example bench_status`, on the repos `docs/perf.md` names (regenerate them with `scripts/make-bench-repo.sh` / `scripts/make-bench-worktree.sh` if missing);
  - the release app's idle CPU on the Welcome Screen: launch `target/release/ggit`, wait 10 s, then sample `ps -o %cpu= -p <pid>` once a second for 60 s.

  Add a "Phase 7" section to `docs/perf.md` with the medians against the budgets. Idle-CPU budget: mean < 1 %.
- [ ] **Step 2: Rewrite the README:**
  - **Install, per platform:**
    - `.dmg`: drag to Applications; on first launch, System Settings › Privacy & Security › Open Anyway, because the build is unsigned;
    - `.deb`: `sudo apt install ./ggit_<v>_<arch>.deb`, which pulls in `git`;
    - AppImage: `chmod +x`, plus `libfuse2` on Debian 12 / Ubuntu 22.04, or `--appimage-extract-and-run`.
  - **Requirements:** git ≥ 2.30.
  - **Where the log file is:** macOS `~/Library/Logs/dev.goldenbranch.ggit/ggit.log`; Linux `~/.local/share/dev.goldenbranch.ggit/logs/ggit.log`. Check against `app_log_dir` and correct if different.
  - **Building packages:** `scripts/linux-package.sh`, the universal dmg command, and the release workflow.
  - **Privacy:** no telemetry, and what the log holds.
- [ ] **Step 3: Add manual checks M38–M43** to `docs/manual-checks.md`, in the existing format (steps, expected, build):
  - M38: install the `.dmg` on a Mac without the dev environment and launch from Finder (Gatekeeper path, git found via login-shell PATH);
  - M39: Intel Mac or Rosetta launch of the universal app;
  - M40: install the `.deb` on desktop Debian 12 or Ubuntu 22.04, launch from the app grid, check the icon and the Help › Show Log File entry;
  - M41: the AppImage on the same machine;
  - M42: a keyboard-only pass (Welcome → open repo → stage → commit → push dialog) with VoiceOver or Orca reading the graph rows;
  - M43: 20 open tabs: the active tab stays visible, and the wheel scrolls.
- [ ] **Step 4: Update the phase table row 7** in `docs/PLAN.md` to link `phase-7-packaging-and-polish.md`.
- [ ] **Step 5: Commit:** `docs: phase 7 measurements, install guide and manual checks`.
