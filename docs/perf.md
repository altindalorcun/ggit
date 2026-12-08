# Performance: 100k-commit graph

Budget (SPEC): graph first paint < 1 s for a 100k-commit repository (release build, Apple Silicon); 60 fps scrolling.

## Machine

- CPU: Apple M2 Pro (`sysctl -n machdep.cpu.brand_string`)
- RAM: 16 GiB (`sysctl -n hw.memsize` = 17179869184)
- Release profile (`cargo ... --release`), warm filesystem cache, repo on local SSD.

## Benchmark repository

`scripts/make-bench-repo.sh <dir> [count]` generates it with `git fast-import`
(fixed dates from 2020-09-13 at 10-minute steps, author `Bench <bench@example.com>`; commit ids are identical on
every run of the same awk implementation, about 3 s). Refuses to write into a non-empty directory.

- 100,000 commits: `main` plus 19 long-lived branches (`b1`..`b19`), 2,000 merge commits (every 50th commit merges a
  rotating branch into `main`; branches keep growing afterwards).
- Summaries 20-72 characters, about a quarter of commits have a 1-3 line body.

```sh
scripts/make-bench-repo.sh "$SCRATCH/bench-repo"
```

## Results

Each measurement run 3 times; median reported (individual runs in parentheses).

### Core: open, walk, layout

```sh
cargo run --release -p ggit-core --example bench_graph -- "$SCRATCH/bench-repo"
```

| Metric | Median (ms) | Runs |
| --- | --- | --- |
| open_ms | 0.4 | 1.8, 0.4, 0.4 |
| walk_ms | 296.5 | 311.8, 296.5, 292.5 |
| layout_ms | 25.2 | 25.2, 24.9, 25.2 |
| total_ms | 321.7 | 338.7, 321.7, 318.0 |

commits = 100000, max_lanes = 20. This history is a worst case for lane width: 20 branches are interleaved
concurrently and never retired, so the layout stays at 20 lanes throughout. Typical repositories are far narrower.

### First page, as the app pays it

`open_repository` then `get_graph_page(0, 500)`: `repo::open`, `CachedGraph::build` (walk + layout + id index),
`CachedGraph::page(0, 500)`, and `serde_json::to_string` of the page (the IPC payload).

```sh
GGIT_BENCH_REPO="$SCRATCH/bench-repo" \
  cargo test --release -p ggit bench_first_page -- --ignored --nocapture
```

| Metric | Median | Runs |
| --- | --- | --- |
| open_ms | 0.4 | 1.6, 0.4, 0.4 |
| cached_graph_build_ms | 324.5 | 392.9, 324.5, 323.3 |
| page_build_ms | 0.1 | 0.1, 0.1, 0.1 |
| serialize_ms | 0.6 | 0.6, 0.6, 0.6 |
| **first_page_ms** | **325.6** | 395.3, 325.6, 324.3 |
| json_bytes (500 rows) | 653,886 | constant |

### Budget check

first_page_ms (median 325.6 ms, worst run 395 ms) is well under the 1000 ms budget, leaving more than 600 ms for
IPC transfer, JSON parse and first render. No optimization was needed, so there are no before/after numbers.
Note the 100k-row walk and layout are computed once per session and cached; later pages cost about 0.7 ms.

### Scrolling

Not re-measured here. From Task 1.6 (100k mocked rows in the virtualized list): p95 frame time 17.4 ms.

### Real-app check

The release app (`npm run tauri build -- --no-bundle`, binary `target/release/ggit`) builds and launches, and the
window is visible through the accessibility tree. Opening the 100k repo requires the native folder dialog, and no
timing mark may be added to product code, so time-to-first-rows in the real webview was not observed. The figures
above rely on the Rust-side first-page measurement plus Task 1.6's scroll numbers. IPC transfer and JS parse of
the roughly 650 KB payload are not included in `first_page_ms`.

## Working-tree status (Task 2.3)

Budget: status refresh < 300 ms warm for a 50k-file working tree (release).

Repo: `scripts/make-bench-worktree.sh <dir>` (50,000 committed files over 1,000 nested dirs; 500 modified, 250 of
those staged, 250 untracked), measured on an Apple-silicon Mac with `gix` status (tree-to-index, index-to-worktree
and dirwalk in parallel, worktree rename tracking off):

```sh
scripts/make-bench-worktree.sh "$SCRATCH/bench-worktree"
cargo build --release -p ggit-core --example bench_status
target/release/examples/bench_status "$SCRATCH/bench-worktree"
```

| Metric | Median (3 warm) | Runs |
| --- | --- | --- |
| **status_ms** | **54.2** | 55.0, 53.7, 54.2 |
| status_ms, first run (cold process, warm FS cache) | 84.2 | single run |

Result counts: 250 staged, 250 unstaged, 250 untracked, 0 conflicted (identical to `git status --porcelain=v2`,
which takes about 109 ms wall on the same tree). Well under budget, so no optimization was needed; stat-cache
"racy git" hashing is left enabled.

## Refs read (Phase 3 final review)

`get_refs` runs on every refs change (writes, watcher echoes, index changes during a merge), so it must not walk
history. Ahead/behind used to be computed inside it: gix walks the whole hidden side before yielding, so the
10,000 cap bounded the count but not the work. It is now a separate read, `get_branch_divergence`, memoized per
session by `(tip, upstream)` and fetched by the UI in the background (the sidebar never waits for it).

Repo: the 100k bench repo with diverged upstreams: every `bN` tracks `origin/bN` = `main`'s tip (about 95k commits
behind, 5 to 31 ahead), and `main` sits at the root commit tracking the old tip (99,596 behind):

```sh
scripts/make-bench-repo.sh "$SCRATCH/bench-repo" && cd "$SCRATCH/bench-repo"
git config remote.origin.url /nonexistent
git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
tip=$(git rev-parse main); root=$(git rev-list --max-parents=0 main)
git update-ref refs/remotes/origin/main "$tip"; git update-ref refs/heads/main "$root"
for b in $(seq -f "b%g" 1 19); do
  git update-ref "refs/remotes/origin/$b" "$tip"
  git config "branch.$b.remote" origin; git config "branch.$b.merge" "refs/heads/$b"
done
git config branch.main.remote origin; git config branch.main.merge refs/heads/main
```

Measured with a throwaway release-build example (not committed) calling `Repo::refs` and
`Repo::branch_divergence`, 3 runs each, same machine as above:

| Metric | Median (ms) | Runs |
| --- | --- | --- |
| refs read, before (ahead/behind inside `refs()`) | 5,662.7 | 5,761.5, 5,661.0, 5,662.7 |
| **refs read, after** | **3.1** | 5.5, 3.1, 2.6 |
| `branch_divergence`, cold cache | 5,657.2 | 5,703.8, 5,643.0, 5,657.2 |
| `branch_divergence`, warm cache (same tips) | 1.1 | 1.1, 1.1, 1.1 |

The cold divergence read costs what the old refs read did, but once per `(tip, upstream)` pair per session, off the
refs path and in `spawn_blocking`; the badges appear when it resolves. The stash and merge-abort plan checks under
the write lock no longer read refs at all.

## Status on diverged branches (Phase 4, task 4.0)

`status()` used to count HEAD's ahead/behind with two uncapped rev-walks on every refresh, so on the diverged
layout above (`main` at the root commit, upstream about 99.6k commits ahead) a refresh cost about the same as the
cold divergence read (roughly 5.6 s). `WorkingStatus` now carries only `upstream` (the name, from config and
refs, no history); HEAD's counts come from `get_branch_divergence`, memoized, like every other branch.

Measured on the same bench repo with the ignored release test
`GGIT_BENCH_REPO=<repo> cargo test --release -p ggit-core --test status bench_status -- --ignored --nocapture`
(the test asserts under 300 ms):

| Metric | Runs (ms) |
| --- | --- |
| `status()` on the diverged layout (clean worktree, 3 calls in one process) | 5.8 (cold), 0.7, 0.6; second run 1.0, 0.4, 0.4 |

The bench repo's worktree is small, so this isolates the removed walk; the 50k-file tree cost is the 54 ms above.
A unit test (`status_does_not_walk_history`) points the upstream at a missing object, so any walk would fail.

## Phase 7 re-measurement

Measured on the finished Phase 7 branch (same machine as above, release profile, warm filesystem cache), with the
procedures documented earlier in this file. 3 runs each; median reported (individual runs in parentheses).

| Metric | Budget | Median | Runs |
| --- | --- | --- | --- |
| bench_graph `total_ms` (open + walk + layout, 100k commits) | none (first page < 1 s) | 326.9 ms | 358.4, 326.9, 326.8 |
| bench_graph `walk_ms` | | 300.7 ms | 330.4, 300.7, 300.6 |
| bench_graph `layout_ms` | | 25.8 ms | 25.8, 25.8, 25.8 |
| bench_first_page `first_page_ms` | < 1000 ms | 333.3 ms | 363.8, 333.3, 332.0 |
| bench_first_page `cached_graph_build_ms` | | 332.2 ms | 360.8, 332.2, 330.9 |
| bench_first_page `json_bytes` (500 rows) | | 653,906 | constant |
| bench_status `status_ms` (50k-file tree) | < 300 ms | 53.6 ms | 129.2, 53.6, 52.3 |
| Idle CPU, Welcome Screen (release app, main process plus its 3 WebKit helpers) | mean < 1 % | sum of means 0.0 % | 61 samples each, all 0.0 (per process mean 0.0, max 0.0) |

All budgets are met. The graph and status numbers match the Phase 1 and Phase 2 results within noise (first page
325.6 ms then, 333.3 ms now). The 129.2 ms first status run is the first process after the bench worktree was
generated, so its filesystem cache was still cold; the two later runs are the warm figure.

Idle CPU: `npm run tauri build -- --no-bundle`, then `target/release/ggit` launched with no repository (the Welcome
Screen). The WebKit helpers are the processes matching `pgrep -f com.apple.WebKit` that appeared after launch
(a list taken before launch was subtracted): `com.apple.WebKit.GPU`, `.WebContent` and `.Networking`. They are
children of launchd, not of the app, so they were found this way. After a 10 s settle, `top -l 62 -s 1 -stats
pid,command,cpu` sampled the whole machine once a second; the first sample (average since boot) was dropped and the
four pids kept: 61 samples each. Main process, GPU, WebContent and Networking: every sample 0.0 %, so each mean and
max is 0.0 % and the summed mean is 0.0 %. The window was not looked at (no screen access). The helper pids were
identified by start time, so a WebKit process of another app started in the same seconds would not be told apart;
none of the three is expected to be one.
