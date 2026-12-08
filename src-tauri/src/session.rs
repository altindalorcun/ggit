//! Open-repository sessions and the per-session graph cache. Plain Rust (no
//! Tauri types) so it is testable without a runtime.
//!
//! A session is resettable: [`Sessions::invalidate`] bumps its generation and, when
//! refs or config changed, re-opens the gix handle; only when the graph's inputs (see
//! [`graph_inputs_digest`]) differ from the last re-open's does it bump the graph
//! generation and drop the cached graph. So the watcher's echo of a write the app
//! already invalidated refetches no graph (its `repo-changed` still says `refs`). A
//! graph build that finishes for a superseded graph generation is never cached.
//!
//! Both counters draw from one process-global sequence, so every value is unique
//! across sessions and a closed-then-reopened repository never reuses one. They are
//! monotonic per session: consumers compare with `<`, never `≠`.
//!
//! Every invalidation emits `repo-changed` through the [`SessionEvents`] sink given to
//! [`Sessions::attach`], which also turns on one filesystem watcher per session.

use crate::events::{OpProgress, RepoChanged, RepoWatchFailed, SessionEvents};
use crate::netops::{Detached, RunningOps};
use crate::ops::{PlanRegistry, RefreshBackoff};
use crate::watcher::{self, RepoWatcher, WatchTargets};
use ggit_core::diff::{self, CommitDetail, FileDiff};
use ggit_core::error::{serialize_error, ErrorKind, GitError};
use ggit_core::graph::{self, CommitInfo, GraphLayout, GraphRow};
use ggit_core::repo::{
    self, BranchDivergence, DivergenceCache, RefsSnapshot, Repo, RepoError, RepoId, RepoSummary,
};
use serde::{Serialize, Serializer};
use std::collections::hash_map::{DefaultHasher, Entry};
use std::collections::HashMap;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, RwLock};
use std::time::Instant;
use ts_rs::TS;

/// Largest page `get_graph_page` returns.
pub const MAX_PAGE: u32 = 2_000;

/// Extra graph builds attempted when invalidations land mid-build; after that the
/// last build is served, flagged with the (stale) graph generation it was built for.
const MAX_GRAPH_RETRIES: u32 = 2;

/// How long a failed watcher start waits before its one retry.
const WATCH_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);

/// Source of every session generation and graph generation in this process.
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

fn next_generation() -> u64 {
    NEXT_GENERATION.fetch_add(1, SeqCst)
}

/// Error crossing IPC as `{ kind, message }`.
#[derive(Debug)]
pub enum AppError {
    Repo(RepoError),
    /// A git CLI failure; keeps `GitError`'s kinds.
    Git(GitError),
    /// No open session for the given repository id.
    NotOpen(String),
    /// A blocking task panicked or was cancelled.
    Internal(String),
    /// `run_plan` with a plan id that is unknown, already used or expired, or whose files
    /// changed since the preview; the message says which.
    PlanExpired(String),
    /// A write needs git and none is usable.
    GitUnavailable,
    /// Another network operation runs in the repository; nothing ran.
    Busy,
    /// A failed write whose git output `ops::classify_error` recognized.
    Op {
        kind: ErrorKind,
        message: String,
    },
}

impl AppError {
    /// The plan id is unknown, already used or expired.
    pub fn plan_expired() -> Self {
        AppError::PlanExpired("this operation expired or already ran; review it again".into())
    }

    pub fn kind(&self) -> ErrorKind {
        match self {
            AppError::Repo(e) => e.kind(),
            AppError::Git(e) => e.kind(),
            AppError::NotOpen(_) => ErrorKind::NotOpen,
            AppError::Internal(_) => ErrorKind::Internal,
            AppError::PlanExpired(_) => ErrorKind::PlanExpired,
            AppError::GitUnavailable => ErrorKind::GitUnavailable,
            AppError::Busy => ErrorKind::Busy,
            AppError::Op { kind, .. } => *kind,
        }
    }
}

impl From<RepoError> for AppError {
    fn from(e: RepoError) -> Self {
        AppError::Repo(e)
    }
}

impl From<GitError> for AppError {
    fn from(e: GitError) -> Self {
        AppError::Git(e)
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let message = match self {
            AppError::Repo(e) => e.to_string(),
            AppError::Git(e) => e.to_string(),
            AppError::NotOpen(id) => format!("repository is not open: {id}"),
            AppError::Internal(msg) => msg.clone(),
            AppError::PlanExpired(msg) => msg.clone(),
            AppError::GitUnavailable => "git is not available".to_string(),
            AppError::Busy => "another network operation is running in this repository".to_string(),
            AppError::Op { message, .. } => message.clone(),
        };
        f.write_str(&message)
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serialize_error(serializer, self.kind(), &self.to_string())
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CommitSummary {
    pub id: String,
    /// First 7 hex characters of `id`.
    pub short_id: String,
    pub parents: Vec<String>,
    pub summary: String,
    pub author_name: String,
    pub author_email: String,
    /// Unix seconds.
    #[ts(type = "number")]
    pub author_time: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GraphPageRow {
    pub index: u32,
    pub commit: CommitSummary,
    pub graph: GraphRow,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GraphPage {
    pub total: u32,
    pub max_lanes: u16,
    pub rows: Vec<GraphPageRow>,
    /// Graph generation this page was built for. Monotonic; compare with `<`, never
    /// `≠`; events may arrive out of order. A page whose `graphGeneration` is below the
    /// highest `repo-changed` `graphGeneration` seen is stale.
    #[ts(type = "number")]
    pub graph_generation: u64,
}

/// Result of `find_commit_row`, tagged like a `GraphPage` so the row index can be
/// checked against the pages it indexes.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CommitRow {
    /// Row of the commit in the graph, or `null` when it is not in the graph.
    pub row: Option<u32>,
    /// Graph generation the row index belongs to. Monotonic; compare with `<`, never
    /// `≠`; events may arrive out of order.
    #[ts(type = "number")]
    pub graph_generation: u64,
}

/// Walk + layout of a repository, cached per session until refs or config change.
pub struct CachedGraph {
    pub commits: Vec<CommitInfo>,
    pub layout: GraphLayout,
    index: HashMap<String, u32>,
    /// The session's graph generation when the build started.
    built_for: u64,
}

impl CachedGraph {
    fn build(repo: &Repo, built_for: u64) -> Result<Self, RepoError> {
        Ok(Self::from_commits(graph::walk_all(repo)?, built_for))
    }

    fn from_commits(commits: Vec<CommitInfo>, built_for: u64) -> Self {
        let layout = graph::layout(&commits);
        let index = commits
            .iter()
            .enumerate()
            .map(|(i, c)| (c.id.clone(), i as u32))
            .collect();
        Self {
            commits,
            layout,
            index,
            built_for,
        }
    }

    pub fn row_of(&self, commit_id: &str) -> Option<u32> {
        self.index.get(commit_id).copied()
    }

    pub fn page(&self, start: u32, count: u32) -> GraphPage {
        let total = self.commits.len();
        let start = (start as usize).min(total);
        let end = start
            .saturating_add(count.min(MAX_PAGE) as usize)
            .min(total);
        let rows = (start..end)
            .map(|i| {
                let c = &self.commits[i];
                GraphPageRow {
                    index: i as u32,
                    commit: CommitSummary {
                        id: c.id.clone(),
                        short_id: c.id.chars().take(7).collect(),
                        parents: c.parents.clone(),
                        summary: c.summary.clone(),
                        author_name: c.author_name.clone(),
                        author_email: c.author_email.clone(),
                        author_time: c.author_time,
                    },
                    graph: self.layout.rows[i].clone(),
                }
            })
            .collect();
        GraphPage {
            total: total as u32,
            max_lanes: self.layout.max_lanes,
            rows,
            graph_generation: self.built_for,
        }
    }
}

/// What changed on disk. `refs` or `config` re-opens the gix handle (and drops the
/// cached graph when its inputs changed); anything else (`worktree` only) just bumps
/// the generation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct InvalidateScope {
    pub refs: bool,
    pub worktree: bool,
    pub config: bool,
}

impl InvalidateScope {
    /// Everything may have changed (manual refresh).
    pub const ALL: Self = Self {
        refs: true,
        worktree: true,
        config: true,
    };
}

/// Unique per call: stands in for graph inputs that could not be read, so a re-open
/// that cannot read them always counts as a change.
static UNREADABLE: AtomicU64 = AtomicU64::new(0);

/// Hash of what the graph is built from: HEAD's
/// symbolic name (or `"detached"`) and oid, every reference's full name and target (an
/// oid, or the symbolic target), sorted by name, and the bytes of the `shallow` file if
/// present. Equal digests mean a re-open would build the same graph. Inputs that cannot
/// be read hash a fresh value, so they never compare equal.
fn graph_inputs_digest(repo: &Repo) -> u64 {
    let g = repo.gix();
    let mut h = DefaultHasher::new();
    let unreadable = || UNREADABLE.fetch_add(1, SeqCst);
    match g.head() {
        Ok(head) => {
            match head.referent_name() {
                Some(name) => name.as_bstr().hash(&mut h),
                None => "detached".hash(&mut h),
            }
            head.id().map(|id| id.detach()).hash(&mut h);
        }
        Err(_) => unreadable().hash(&mut h),
    }
    let mut refs: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    match g.references().as_ref().map(|p| p.all()) {
        Ok(Ok(all)) => {
            for r in all {
                let Ok(r) = r else {
                    unreadable().hash(&mut h);
                    continue;
                };
                let target = r.target();
                let target = match target.try_id() {
                    Some(id) => id.as_bytes().to_vec(),
                    None => target
                        .try_name()
                        .map(|n| n.as_bstr().to_vec())
                        .unwrap_or_default(),
                };
                refs.push((r.name().as_bstr().to_vec(), target));
            }
        }
        _ => unreadable().hash(&mut h),
    }
    refs.sort_unstable();
    refs.hash(&mut h);
    match g.shallow_file().map(std::fs::read) {
        Ok(Ok(bytes)) => Some(bytes).hash(&mut h),
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => None::<Vec<u8>>.hash(&mut h),
        _ => unreadable().hash(&mut h),
    }
    h.finish()
}

pub struct RepoSession {
    /// Canonical root the session was opened at; re-opened from here. Writes run here.
    pub(crate) root: PathBuf,
    /// Advanced by every invalidation (from [`NEXT_GENERATION`]).
    generation: AtomicU64,
    /// Advanced only by re-opens that find the graph's inputs changed, or that failed
    /// or recovered. A cached graph is valid while its `built_for` equals this.
    graph_generation: AtomicU64,
    /// [`graph_inputs_digest`] as of the last successful open or re-open; `None` while
    /// the repository does not open. Written under the invalidation guard.
    last_graph_inputs: Mutex<Option<u64>>,
    /// Serializes invalidations so handle swaps and generation bumps land in one order.
    /// Never held across an `.await`.
    invalidation: Mutex<()>,
    /// Swapped (never mutated) on re-open; in-flight readers keep their old `Arc`.
    repo: RwLock<Arc<Repo>>,
    /// Why the last re-open failed (e.g. `.git` was deleted); reads fail with it until a
    /// re-open succeeds.
    broken: Mutex<Option<RepoError>>,
    /// Builds run under this async mutex, so concurrent requests share one build.
    graph: tokio::sync::Mutex<Option<Arc<CachedGraph>>>,
    /// Held for the whole of every write to this repository (a pull included; a fetch
    /// or push only while its plan is verified).
    pub(crate) write_lock: tokio::sync::Mutex<()>,
    /// Held for the whole of a fetch, pull or push; never waited for: a second one is
    /// `busy`.
    pub(crate) network_lock: tokio::sync::Mutex<()>,
    /// Plans issued to the UI and not yet run.
    pub(crate) plans: PlanRegistry,
    /// Throttle and backoff of the background `git update-index --refresh`.
    pub(crate) index_refresh: Mutex<RefreshBackoff>,
    /// Memoized ahead/behind counts; locked only inside blocking tasks (a count can take
    /// seconds) and cleared on close.
    divergence: Mutex<DivergenceCache>,
    pub(crate) events: Arc<dyn SessionEvents>,
    /// Dropped on close, which stops it.
    watcher: Mutex<Option<RepoWatcher>>,
    /// `repo-watch-failed` was emitted (it is sent at most once).
    watch_failed: AtomicBool,
    /// The missing root folder was reported (logged and emitted at most once).
    root_gone: AtomicBool,
    /// `close` ran; a watcher that finishes starting afterwards is dropped at once.
    closed: AtomicBool,
    #[cfg(test)]
    pub(crate) hooks: TestHooks,
}

impl RepoSession {
    /// `graph_inputs` is [`graph_inputs_digest`] of `repo`, taken when it was opened.
    fn new(repo: Repo, graph_inputs: u64, events: Arc<dyn SessionEvents>) -> Self {
        let seed = next_generation();
        Self {
            root: PathBuf::from(repo.id()),
            generation: AtomicU64::new(seed),
            graph_generation: AtomicU64::new(seed),
            last_graph_inputs: Mutex::new(Some(graph_inputs)),
            invalidation: Mutex::new(()),
            repo: RwLock::new(Arc::new(repo)),
            broken: Mutex::new(None),
            graph: tokio::sync::Mutex::new(None),
            write_lock: tokio::sync::Mutex::new(()),
            network_lock: tokio::sync::Mutex::new(()),
            plans: PlanRegistry::default(),
            index_refresh: Mutex::new(RefreshBackoff::default()),
            divergence: Mutex::new(DivergenceCache::default()),
            events,
            watcher: Mutex::new(None),
            watch_failed: AtomicBool::new(false),
            root_gone: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            #[cfg(test)]
            hooks: TestHooks::default(),
        }
    }

    /// The repository id (its canonical root).
    pub(crate) fn id(&self) -> RepoId {
        self.root.to_string_lossy().into_owned()
    }

    /// Snapshot of the current gix handle, or the error of the last failed re-open.
    pub(crate) fn repo(&self) -> Result<Arc<Repo>, AppError> {
        if let Some(e) = self
            .broken
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
        {
            return Err(AppError::Repo(e));
        }
        Ok(self
            .repo
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone())
    }

    /// The session's clock (tests move it forward).
    pub(crate) fn now(&self) -> Instant {
        let now = Instant::now();
        #[cfg(test)]
        let now = now + *self.hooks.clock_offset.lock().unwrap();
        now
    }

    fn invalidation_guard(&self) -> MutexGuard<'_, ()> {
        self.invalidation
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Advances the generation (and the graph generation when the graph's inputs
    /// changed) and returns both as of this bump. The caller holds the invalidation
    /// guard, so the pair is consistent and each counter only grows.
    fn bump(&self, graph_inputs_changed: bool) -> Generations {
        let next = next_generation();
        let graph_generation = if graph_inputs_changed {
            self.graph_generation.store(next, SeqCst);
            next
        } else {
            self.graph_generation.load(SeqCst)
        };
        self.generation.store(next, SeqCst);
        Generations {
            generation: next,
            graph_generation,
        }
    }

    /// Blocking: re-opens the gix handle (picks up new config, remotes, packed refs)
    /// and swaps it in. The graph generation advances (marking the graph stale) only
    /// when [`graph_inputs_digest`] differs from the last open's, when this open
    /// failed or recovered from a failed one, or with `force_graph`. When the
    /// repository no longer opens at its root (`.git` deleted, the folder gone), reads
    /// fail with the returned error until a later re-open succeeds.
    fn reopen(&self, force_graph: bool) -> (Generations, Option<RepoError>) {
        let _guard = self.invalidation_guard();
        let (digest, error) = match repo::open(&self.root) {
            // Discovery walks upward; finding an enclosing repository is a failure too.
            Ok(fresh) if Path::new(&fresh.id()) == self.root => {
                let digest = graph_inputs_digest(&fresh);
                // Swapped before the bump, so a builder that sees the new graph generation
                // also snapshots the new handle.
                *self.repo.write().unwrap_or_else(PoisonError::into_inner) = Arc::new(fresh);
                (Some(digest), None)
            }
            Ok(_) => (None, Some(RepoError::NotARepository(self.id()))),
            Err(e) => (None, Some(e)),
        };
        *self.broken.lock().unwrap_or_else(PoisonError::into_inner) = error.clone();
        let mut last = self
            .last_graph_inputs
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        // A failed open stores `None`, so both it and the recovery after it bump.
        let changed = force_graph || digest.is_none() || *last != digest;
        *last = digest;
        (self.bump(changed), error)
    }

    /// Runs on an async worker. It takes the std invalidation mutex, so while a
    /// concurrent `reopen` holds it this blocks the worker for the length of a
    /// `repo::open` (about 0.4 ms). It never holds the mutex across an `.await`.
    fn bump_worktree(&self) -> Generations {
        let _guard = self.invalidation_guard();
        self.bump(false)
    }

    /// Frees a stale cached graph now if no build holds the slot; otherwise the next
    /// `graph()` call notices it is stale.
    fn release_stale_graph(&self) {
        if let Ok(mut slot) = self.graph.try_lock() {
            let current = self.graph_generation.load(SeqCst);
            if slot.as_ref().is_some_and(|g| g.built_for != current) {
                *slot = None;
            }
        }
    }

    /// The graph for the current graph generation. Concurrent callers share one build.
    /// A build that finishes after its inputs were invalidated is discarded and redone,
    /// at most [`MAX_GRAPH_RETRIES`] times; after that it is served uncached, still
    /// tagged (`built_for`) with the older graph generation it was built for.
    async fn graph(&self) -> Result<Arc<CachedGraph>, AppError> {
        let mut slot = self.graph.lock().await;
        let mut retries = 0;
        loop {
            let built_for = self.graph_generation.load(SeqCst);
            if let Some(g) = slot.as_ref().filter(|g| g.built_for == built_for) {
                return Ok(g.clone());
            }
            *slot = None;
            let repo = self.repo()?;
            #[cfg(test)]
            self.hooks.builds.fetch_add(1, SeqCst);
            let built = Arc::new(blocking(move || CachedGraph::build(&repo, built_for)).await?);
            #[cfg(test)]
            self.hooks.after_build().await;

            if self.graph_generation.load(SeqCst) == built_for {
                *slot = Some(built.clone());
                return Ok(built);
            }
            if retries == MAX_GRAPH_RETRIES {
                // Invalidations keep landing mid-build: serve this build uncached; its
                // older `graphGeneration` tells the UI to refetch.
                return Ok(built);
            }
            retries += 1;
        }
    }

    /// Resets what `scope` says changed, emits `repo-changed` and returns its payload.
    /// Requests already in flight finish against the old handle; a graph they build is
    /// not cached. When the root folder is gone, also reports a watch failure.
    pub(crate) async fn invalidate(
        self: &Arc<Self>,
        scope: InvalidateScope,
    ) -> Result<RepoChanged, AppError> {
        self.invalidate_with(scope, false).await
    }

    /// [`RepoSession::invalidate`]; with `force_graph` (and a refs or config `scope`)
    /// the graph generation advances even when the graph's inputs look unchanged.
    async fn invalidate_with(
        self: &Arc<Self>,
        scope: InvalidateScope,
        force_graph: bool,
    ) -> Result<RepoChanged, AppError> {
        let generations = if scope.refs || scope.config {
            let s = self.clone();
            let (generations, error) = blocking(move || Ok(s.reopen(force_graph))).await?;
            if let Some(e) = error {
                log::warn!("ggit: re-opening {} failed: {e}", self.root.display());
            }
            self.release_stale_graph();
            generations
        } else {
            self.bump_worktree()
        };
        let changed = RepoChanged {
            repo_id: self.id(),
            generation: generations.generation,
            graph_generation: generations.graph_generation,
            // Stays as asked even when the graph generation did not move: the refs
            // snapshot also carries the operation state and the conflicted count.
            refs: scope.refs,
            worktree: scope.worktree,
            config: scope.config,
        };
        self.events.repo_changed(&changed);
        if !self.root.is_dir() && !self.root_gone.swap(true, SeqCst) {
            self.report_watch_failure(format!(
                "the repository folder no longer exists: {}",
                self.root.display()
            ));
        }
        Ok(changed)
    }

    /// Logs a watcher problem and tells the UI once per session.
    fn report_watch_failure(&self, message: String) {
        #[cfg(test)]
        self.hooks.watch_failure_reports.fetch_add(1, SeqCst);
        log::warn!("ggit: watching {} failed: {message}", self.root.display());
        if !self.watch_failed.swap(true, SeqCst) {
            self.events.repo_watch_failed(&RepoWatchFailed {
                repo_id: self.id(),
                message,
            });
        }
    }

    /// Starts this session's watcher, retrying once after [`WATCH_RETRY_DELAY`]; a
    /// second failure is reported, never returned. Each batch invalidates on the
    /// current Tokio runtime.
    async fn start_watching(self: &Arc<Self>) {
        let targets = match self.repo() {
            Ok(repo) => {
                let g = repo.gix();
                WatchTargets::new(self.root.clone(), g.git_dir(), g.common_dir())
            }
            Err(e) => return self.report_watch_failure(e.to_string()),
        };
        let mut started = self.try_start_watcher(targets.clone()).await;
        if started.is_err() {
            tokio::time::sleep(self.watch_retry_delay()).await;
            #[cfg(test)]
            {
                let before = self.hooks.before_watch_retry.lock().unwrap().take();
                if let Some(f) = before {
                    f();
                }
            }
            if !self.closed.load(SeqCst) {
                started = self.try_start_watcher(targets).await;
            }
        }
        match started {
            Ok(w) => {
                let mut slot = self.watcher.lock().unwrap_or_else(PoisonError::into_inner);
                // `close` sets `closed` before it empties the slot, so checking under the
                // lock never leaves a watcher behind in a closed session.
                let late = if self.closed.load(SeqCst) {
                    Some(w)
                } else {
                    *slot = Some(w);
                    None
                };
                drop(slot);
                drop(late);
            }
            // Closed while waiting to retry: nobody is left to tell.
            Err(_) if self.closed.load(SeqCst) => {}
            Err(message) => self.report_watch_failure(message),
        }
        #[cfg(test)]
        self.hooks.watch_starts.fetch_add(1, SeqCst);
    }

    /// One attempt at starting the watcher.
    async fn try_start_watcher(
        self: &Arc<Self>,
        targets: WatchTargets,
    ) -> Result<RepoWatcher, String> {
        #[cfg(test)]
        self.hooks.watch_attempts.fetch_add(1, SeqCst);
        let runtime = tokio::runtime::Handle::current();
        let on_change = {
            let weak = Arc::downgrade(self);
            move |scope| {
                if let Some(session) = weak.upgrade() {
                    runtime.spawn(async move {
                        // Only a panicked blocking task fails here; the next event retries.
                        let _ = session.invalidate(scope).await;
                    });
                }
            }
        };
        let on_error = {
            let weak = Arc::downgrade(self);
            move |message: String| {
                if let Some(session) = weak.upgrade() {
                    session.report_watch_failure(message);
                }
            }
        };
        match blocking(move || Ok(watcher::start(targets, on_change, on_error))).await {
            Ok(started) => started,
            Err(e) => Err(e.to_string()),
        }
    }

    fn watch_retry_delay(&self) -> std::time::Duration {
        let delay = WATCH_RETRY_DELAY;
        #[cfg(test)]
        let delay = delay.min(*self.hooks.watch_retry_delay.lock().unwrap());
        delay
    }

    pub(crate) fn divergence_cache(&self) -> MutexGuard<'_, DivergenceCache> {
        self.divergence
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn stop_watching(&self) {
        self.closed.store(true, SeqCst);
        // A count in progress holds the lock; it clears the cache itself once it sees
        // `closed`, so close never waits for it.
        if let Ok(mut cache) = self.divergence.try_lock() {
            cache.clear();
        }
        let watcher = self
            .watcher
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        drop(watcher);
    }
}

/// Drops events (sessions built without [`Sessions::attach`], e.g. in tests).
struct NoEvents;

impl SessionEvents for NoEvents {
    fn repo_changed(&self, _: &RepoChanged) {}
    fn repo_watch_failed(&self, _: &RepoWatchFailed) {}
    fn op_progress(&self, _: &OpProgress) {}
}

/// A session's two counters as of one invalidation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Generations {
    generation: u64,
    graph_generation: u64,
}

/// `(reached, resume)` pair of a test pause point.
#[cfg(test)]
pub(crate) type Pause = (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>);

/// Test-only instrumentation of graph builds and plan runs.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct TestHooks {
    builds: std::sync::atomic::AtomicUsize,
    /// `(reached, resume)`: the next build signals `reached` once it has finished and
    /// waits for `resume` before deciding whether to cache.
    pause: Mutex<Option<Pause>>,
    /// Added to [`RepoSession::now`].
    pub(crate) clock_offset: Mutex<std::time::Duration>,
    /// Timeout of the git runner each index refresh ran with, in order.
    pub(crate) refresh_timeouts: Mutex<Vec<std::time::Duration>>,
    /// Timeout of the git runner each `run_plan` executed with, in order.
    pub(crate) run_timeouts: Mutex<Vec<std::time::Duration>>,
    /// Like `pause`, for the next `run_plan` once it holds the write lock.
    pub(crate) run_pause: Mutex<Option<Pause>>,
    /// Finished `start_watching` calls.
    watch_starts: std::sync::atomic::AtomicUsize,
    /// Attempts at starting a watcher (a failed start is retried once).
    watch_attempts: std::sync::atomic::AtomicUsize,
    /// Caps [`WATCH_RETRY_DELAY`] (zero unless a test sets it).
    watch_retry_delay: Mutex<std::time::Duration>,
    /// Runs once between a failed watcher start and its retry.
    #[allow(clippy::type_complexity)]
    before_watch_retry: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Calls of `report_watch_failure` (each one logs).
    watch_failure_reports: std::sync::atomic::AtomicUsize,
}

#[cfg(test)]
impl TestHooks {
    /// Called by `run_plan` once it holds the write lock.
    pub(crate) async fn on_run(&self, timeout: std::time::Duration) {
        self.run_timeouts.lock().unwrap().push(timeout);
        let pause = self.run_pause.lock().unwrap().take();
        if let Some((reached, resume)) = pause {
            reached.notify_one();
            resume.notified().await;
        }
    }

    async fn after_build(&self) {
        let pause = self.pause.lock().unwrap().take();
        if let Some((reached, resume)) = pause {
            reached.notify_one();
            resume.notified().await;
        }
    }
}

#[cfg(test)]
impl RepoSession {
    fn pause_next_build(&self) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let pair = (
            Arc::new(tokio::sync::Notify::new()),
            Arc::new(tokio::sync::Notify::new()),
        );
        *self.hooks.pause.lock().unwrap() = Some(pair.clone());
        pair
    }
}

/// Runs `f` on the blocking pool; a panic becomes `AppError::Internal`.
pub(crate) async fn blocking<T, F>(f: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, RepoError> + Send + 'static,
{
    match tokio::task::spawn_blocking(f).await {
        Ok(r) => r.map_err(AppError::Repo),
        Err(e) => Err(AppError::Internal(format!("background task failed: {e}"))),
    }
}

#[derive(Default)]
pub struct Sessions {
    map: Mutex<HashMap<RepoId, Arc<RepoSession>>>,
    runtime: OnceLock<SessionRuntime>,
    /// Network operations running now (repository-bound and clones), for `cancel_plan`.
    pub(crate) running: RunningOps,
    /// Clone and init plans: single-use and short-lived like a session's.
    pub(crate) detached: PlanRegistry<Detached>,
}

/// Set once by [`Sessions::attach`].
struct SessionRuntime {
    events: Arc<dyn SessionEvents>,
    watch: bool,
}

impl Sessions {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<RepoId, Arc<RepoSession>>> {
        // A poisoned map is still structurally valid; keep serving.
        self.map.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn get(&self, id: &str) -> Result<Arc<RepoSession>, AppError> {
        self.lock()
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::NotOpen(id.to_string()))
    }

    /// Sends every session's events to `events` from now on and, with `watch`, gives
    /// each session opened after this call a filesystem watcher. The first call wins.
    pub fn attach(&self, events: Arc<dyn SessionEvents>, watch: bool) {
        let _ = self.runtime.set(SessionRuntime { events, watch });
    }

    /// Where events go: the sink given to [`Sessions::attach`], else nowhere.
    pub(crate) fn events(&self) -> Arc<dyn SessionEvents> {
        match self.runtime.get() {
            Some(r) => r.events.clone(),
            None => Arc::new(NoEvents),
        }
    }

    /// Opens (or reuses) the session for the repository containing `path`. A new
    /// session starts its watcher (when attached with `watch`) in the background, so the
    /// first page is not delayed by it.
    pub async fn open(&self, path: String) -> Result<RepoSummary, AppError> {
        let (repo, summary, graph_inputs) = blocking(move || {
            let repo = repo::open(&PathBuf::from(path))?;
            let summary = repo.summary()?;
            let graph_inputs = graph_inputs_digest(&repo);
            Ok((repo, summary, graph_inputs))
        })
        .await?;
        let events = self.events();
        let watch = self.runtime.get().is_some_and(|r| r.watch);
        let created = match self.lock().entry(summary.id.clone()) {
            Entry::Occupied(_) => None,
            Entry::Vacant(v) => {
                let session = RepoSession::new(repo, graph_inputs, events);
                Some(v.insert(Arc::new(session)).clone())
            }
        };
        if let Some(session) = created.filter(|_| watch) {
            tokio::spawn(async move { session.start_watching().await });
        }
        Ok(summary)
    }

    /// Forgets the session, stops its watcher and cancels its running network
    /// operations: a pull left running could overlap a write of a session opened again.
    pub fn close(&self, id: &str) {
        self.running.cancel_repo(id);
        let removed = self.lock().remove(id);
        if let Some(session) = removed {
            session.stop_watching();
        }
    }

    /// Resets what `scope` says changed, emits `repo-changed` and returns its payload.
    /// Requests already in flight finish against the old handle; a graph they build is
    /// not cached. The app invalidates through the session (watcher, plans) or
    /// [`Sessions::refresh`]; tests use this.
    #[cfg(test)]
    pub async fn invalidate(
        &self,
        id: &str,
        scope: InvalidateScope,
    ) -> Result<RepoChanged, AppError> {
        self.get(id)?.invalidate(scope).await
    }

    /// Manual refresh: invalidates everything and always drops the cached graph, even
    /// when the refs look unchanged. A build that read the refs mid-change (they moved
    /// and moved back within one watcher batch) is otherwise never replaced.
    pub async fn refresh(&self, id: &str) -> Result<RepoChanged, AppError> {
        self.get(id)?
            .invalidate_with(InvalidateScope::ALL, true)
            .await
    }

    /// Runs `f` while holding the repository's write lock, so writes to one
    /// repository never overlap. Not reentrant: calling `with_write_lock` for the same
    /// repository inside `f` deadlocks.
    pub async fn with_write_lock<T, F, Fut>(&self, id: &str, f: F) -> Result<T, AppError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, AppError>>,
    {
        let session = self.get(id)?;
        let _guard = session.write_lock.lock().await;
        f().await
    }

    pub async fn refs(&self, id: &str) -> Result<RefsSnapshot, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || repo.refs()).await
    }

    /// Ahead/behind of every local branch against its upstream, memoized per session by
    /// `(tip, upstream)`. Kept out of [`Sessions::refs`]: a count can take seconds.
    pub async fn branch_divergence(&self, id: &str) -> Result<Vec<BranchDivergence>, AppError> {
        let session = self.get(id)?;
        let repo = session.repo()?;
        blocking(move || {
            let mut cache = session.divergence_cache();
            let out = repo.branch_divergence(&mut cache);
            if session.closed.load(SeqCst) {
                cache.clear();
            }
            out
        })
        .await
    }

    pub async fn graph_page(
        &self,
        id: &str,
        start: u32,
        count: u32,
    ) -> Result<GraphPage, AppError> {
        let graph = self.get(id)?.graph().await?;
        Ok(graph.page(start, count))
    }

    pub async fn commit_detail(
        &self,
        id: &str,
        commit_id: String,
    ) -> Result<CommitDetail, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || diff::commit_detail(&repo, &commit_id)).await
    }

    pub async fn file_diff(
        &self,
        id: &str,
        commit_id: String,
        path: String,
    ) -> Result<FileDiff, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || diff::file_diff(&repo, &commit_id, &path)).await
    }

    /// [`Sessions::commit_detail`] for a stash: its untracked files are listed too.
    pub async fn stash_detail(&self, id: &str, stash_id: String) -> Result<CommitDetail, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || diff::stash_detail(&repo, &stash_id)).await
    }

    pub async fn stash_file_diff(
        &self,
        id: &str,
        stash_id: String,
        path: String,
    ) -> Result<FileDiff, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || diff::stash_file_diff(&repo, &stash_id, &path)).await
    }

    pub async fn find_commit_row(&self, id: &str, commit_id: &str) -> Result<CommitRow, AppError> {
        let graph = self.get(id)?.graph().await?;
        Ok(CommitRow {
            row: graph.row_of(commit_id),
            graph_generation: graph.built_for,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::testing::{eventually, Recorder};
    use ggit_core::repo::HeadState;
    use ggit_core::testing::TestRepo;
    use std::sync::atomic::Ordering;
    use tokio::sync::Notify;

    fn ten_commits() -> (TestRepo, Vec<String>) {
        let t = TestRepo::new();
        let ids = (0..10)
            .map(|i| t.commit("f.txt", &i.to_string(), &format!("c{i}")))
            .collect();
        (t, ids)
    }

    async fn open(s: &Sessions, t: &TestRepo) -> String {
        s.open(t.path().to_string_lossy().into_owned())
            .await
            .unwrap()
            .id
    }

    #[tokio::test]
    async fn graph_page_slices_and_clamps() {
        let (t, _) = ten_commits();
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let p = s.graph_page(&id, 8, 5).await.unwrap();
        assert_eq!(p.total, 10);
        assert_eq!(p.rows.iter().map(|r| r.index).collect::<Vec<_>>(), [8, 9]);
        assert_eq!(p.rows[0].commit.short_id.len(), 7);
        assert!(p.rows[0].commit.id.starts_with(&p.rows[0].commit.short_id));
        let p = s.graph_page(&id, 50, 5).await.unwrap();
        assert_eq!((p.total, p.rows.len()), (10, 0));
        assert_eq!(MAX_PAGE, 2_000);
    }

    #[test]
    fn page_count_is_clamped_to_max_page() {
        // A linear synthetic history longer than MAX_PAGE, newest first.
        let n = MAX_PAGE as usize + 500;
        let commits: Vec<CommitInfo> = (0..n)
            .map(|i| CommitInfo {
                id: format!("{i:040x}"),
                parents: if i + 1 < n {
                    vec![format!("{:040x}", i + 1)]
                } else {
                    vec![]
                },
                summary: format!("c{i}"),
                author_name: "A".into(),
                author_email: "a@example.com".into(),
                author_time: 0,
            })
            .collect();
        let g = CachedGraph::from_commits(commits, 1);
        // u32::MAX must not overflow or exceed MAX_PAGE rows
        let p = g.page(0, u32::MAX);
        assert_eq!(p.rows.len(), 2000);
        assert_eq!(p.total as usize, n);
        assert_eq!(g.page(2_400, u32::MAX).rows.len(), 100);
        assert_eq!(g.page(0, 0).rows.len(), 0);
    }

    #[tokio::test]
    async fn branch_divergence_is_memoized_until_close() {
        let origin = TestRepo::new();
        origin.commit("a.txt", "a", "base");
        let t = origin.clone_to();
        t.commit("b.txt", "b", "local");
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let walks = |s: &Sessions| s.get(&id).unwrap().divergence_cache().walks();
        let d = s.branch_divergence(&id).await.unwrap();
        assert_eq!((d[0].ahead, d[0].behind), (Some(1), Some(0)));
        assert_eq!(walks(&s), 2);
        assert_eq!(s.branch_divergence(&id).await.unwrap(), d);
        assert_eq!(walks(&s), 2, "the second read is a cache hit");
        let session = s.get(&id).unwrap();
        s.close(&id);
        assert!(
            session.divergence_cache().is_empty(),
            "close clears the cache"
        );
    }

    #[tokio::test]
    async fn open_same_repo_twice_reuses_session() {
        let (t, _) = ten_commits();
        let s = Sessions::new();
        let a = open(&s, &t).await;
        let b = open(&s, &t).await;
        assert_eq!(a, b);
        assert_eq!(s.len(), 1);
        s.close(&a);
        assert_eq!(s.len(), 0);
    }

    #[tokio::test]
    async fn find_commit_row_returns_index() {
        let (t, ids) = ten_commits();
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let g = s.graph_page(&id, 0, 1).await.unwrap().graph_generation;
        let row = |r| CommitRow {
            row: r,
            graph_generation: g,
        };
        assert_eq!(s.find_commit_row(&id, &ids[9]).await.unwrap(), row(Some(0)));
        assert_eq!(s.find_commit_row(&id, &ids[0]).await.unwrap(), row(Some(9)));
        assert_eq!(s.find_commit_row(&id, "deadbeef").await.unwrap(), row(None));
    }

    #[tokio::test]
    async fn errors_serialize_as_kind_and_message() {
        let s = Sessions::new();
        let v = serde_json::to_value(s.refs("/nope").await.unwrap_err()).unwrap();
        assert_eq!(v["kind"], "notOpen");
        let v = serde_json::to_value(AppError::Internal("boom".into())).unwrap();
        assert_eq!(
            (v["kind"].as_str(), v["message"].as_str()),
            (Some("internal"), Some("boom"))
        );
    }

    #[tokio::test]
    async fn panic_in_blocking_task_becomes_internal_error() {
        let e = blocking::<(), _>(|| panic!("boom")).await.unwrap_err();
        assert!(matches!(e, AppError::Internal(_)));
    }

    fn refs_scope() -> InvalidateScope {
        InvalidateScope {
            refs: true,
            worktree: false,
            config: false,
        }
    }

    fn builds(s: &Sessions, id: &str) -> usize {
        s.get(id).unwrap().hooks.builds.load(Ordering::SeqCst)
    }

    fn worktree_scope() -> InvalidateScope {
        InvalidateScope {
            refs: false,
            worktree: true,
            config: false,
        }
    }

    fn config_scope() -> InvalidateScope {
        InvalidateScope {
            refs: false,
            worktree: false,
            config: true,
        }
    }

    #[tokio::test]
    async fn refs_invalidate_bumps_generation_and_rebuilds_graph() {
        let (t, _) = ten_commits();
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let before = s.graph_page(&id, 0, 100).await.unwrap();
        assert_eq!(before.total, 10);

        let new = t.commit("f.txt", "new", "after open");
        let changed = s.invalidate(&id, refs_scope()).await.unwrap();
        assert!(changed.generation > before.graph_generation);
        assert!(changed.graph_generation > before.graph_generation);
        assert_eq!(changed.repo_id, id);
        assert!(changed.refs && !changed.worktree && !changed.config);

        let p = s.graph_page(&id, 0, 100).await.unwrap();
        assert_eq!(
            (p.total, p.graph_generation),
            (11, changed.graph_generation)
        );
        assert_eq!(p.rows[0].commit.id, new);
        assert_eq!(builds(&s, &id), 2);
    }

    #[tokio::test]
    async fn worktree_invalidate_bumps_generation_without_rebuilding_graph() {
        let (t, _) = ten_commits();
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let before = s.graph_page(&id, 0, 10).await.unwrap();
        let changed = s.invalidate(&id, worktree_scope()).await.unwrap();
        assert!(changed.generation > before.graph_generation);
        assert_eq!(changed.graph_generation, before.graph_generation);
        let p = s.graph_page(&id, 0, 10).await.unwrap();
        assert_eq!(p.graph_generation, before.graph_generation);
        assert_eq!(builds(&s, &id), 1);
    }

    #[tokio::test]
    async fn graph_generation_moves_only_on_refs_or_config() {
        let (t, _) = ten_commits();
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let w1 = s.invalidate(&id, worktree_scope()).await.unwrap();
        t.commit("f.txt", "new", "after open");
        let r = s.invalidate(&id, refs_scope()).await.unwrap();
        t.branch("other");
        let w2 = s.invalidate(&id, worktree_scope()).await.unwrap();
        let c = s.invalidate(&id, config_scope()).await.unwrap();
        // `generation` rises on every invalidate.
        assert!(w1.generation < r.generation);
        assert!(r.generation < w2.generation);
        assert!(w2.generation < c.generation);
        // `graphGeneration` rises on refs and config only.
        assert!(w1.graph_generation < r.graph_generation);
        assert_eq!(w2.graph_generation, r.graph_generation);
        assert!(w2.graph_generation < c.graph_generation);
    }

    #[tokio::test]
    async fn generations_are_unique_across_sessions_and_reopen() {
        let ((t, _), (u, _)) = (ten_commits(), ten_commits());
        let s = Sessions::new();
        let (a, b) = (open(&s, &t).await, open(&s, &u).await);
        let ga = s.invalidate(&a, refs_scope()).await.unwrap();
        let gb = s.invalidate(&b, refs_scope()).await.unwrap();
        assert!(ga.generation < gb.generation);
        assert!(ga.graph_generation < gb.graph_generation);

        let before = s.graph_page(&a, 0, 1).await.unwrap().graph_generation;
        s.close(&a);
        let a = open(&s, &t).await;
        // A re-opened session never reuses a generation the UI may still hold.
        let after = s.graph_page(&a, 0, 1).await.unwrap().graph_generation;
        assert!(after > before && after > gb.generation);
    }

    #[tokio::test]
    async fn in_flight_build_for_old_generation_is_not_served() {
        let (t, _) = ten_commits();
        let s = Arc::new(Sessions::new());
        let id = open(&s, &t).await;
        let (reached, resume) = s.get(&id).unwrap().pause_next_build();

        let task = {
            let (s, id) = (s.clone(), id.clone());
            tokio::spawn(async move { s.graph_page(&id, 0, 100).await })
        };
        // The first build has finished for the open generation but is not stored yet.
        reached.notified().await;
        let new = t.commit("f.txt", "new", "during build");
        let changed = s.invalidate(&id, refs_scope()).await.unwrap();
        resume.notify_one();

        let p = task.await.unwrap().unwrap();
        assert_eq!(
            (p.total, p.graph_generation),
            (11, changed.graph_generation)
        );
        assert_eq!(p.rows[0].commit.id, new);
        assert_eq!(builds(&s, &id), 2);
    }

    #[tokio::test]
    async fn graph_is_served_flagged_stale_when_invalidations_outpace_retries() {
        let (t, _) = ten_commits();
        let s = Arc::new(Sessions::new());
        let id = open(&s, &t).await;
        let session = s.get(&id).unwrap();
        let (mut reached, mut resume) = session.pause_next_build();
        let task = {
            let (s, id) = (s.clone(), id.clone());
            tokio::spawn(async move { s.graph_page(&id, 0, 5).await })
        };
        // Invalidate during the first build and both retries.
        let mut changes = Vec::new();
        for i in 0..=MAX_GRAPH_RETRIES {
            reached.notified().await;
            t.commit("f.txt", &format!("new {i}"), "during build");
            changes.push(s.invalidate(&id, refs_scope()).await.unwrap());
            let next = session.pause_next_build();
            resume.notify_one();
            (reached, resume) = next;
        }
        let p = task.await.unwrap().unwrap();
        // The last build was for the second invalidation; the session is past it.
        assert_eq!(p.graph_generation, changes[1].graph_generation);
        assert!(p.graph_generation < changes[2].graph_generation);
        assert_eq!(builds(&s, &id), 3);

        // Not cached: the next request builds for the current graph generation.
        resume.notify_one();
        let p = s.graph_page(&id, 0, 5).await.unwrap();
        assert_eq!(p.graph_generation, changes[2].graph_generation);
        assert_eq!(builds(&s, &id), 4);
    }

    #[tokio::test]
    async fn refs_head_reflects_checkout_after_open() {
        let (t, ids) = ten_commits();
        t.branch("feature");
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let head = s.refs(&id).await.unwrap().head;
        assert_eq!(
            head,
            HeadState::Branch {
                name: "main".into(),
                target: Some(ids[9].clone())
            }
        );
        t.checkout("feature");
        s.invalidate(&id, refs_scope()).await.unwrap();
        let head = s.refs(&id).await.unwrap().head;
        assert_eq!(
            head,
            HeadState::Branch {
                name: "feature".into(),
                target: Some(ids[9].clone())
            }
        );
    }

    #[tokio::test]
    async fn config_invalidate_makes_new_remote_and_upstream_visible() {
        let upstream = TestRepo::new();
        upstream.commit("a.txt", "a", "first");
        let t = TestRepo::new();
        t.commit("b.txt", "b", "local");
        let s = Sessions::new();
        let id = open(&s, &t).await;
        assert!(s.refs(&id).await.unwrap().remotes.is_empty());

        let url = upstream.path().to_string_lossy().into_owned();
        t.git(&["remote", "add", "origin", &url]);
        t.git(&["fetch", "-q", "origin"]);
        t.git(&["branch", "-q", "--set-upstream-to=origin/main", "main"]);
        s.invalidate(&id, config_scope()).await.unwrap();

        let refs = s.refs(&id).await.unwrap();
        assert_eq!(refs.remotes.len(), 1);
        assert_eq!(refs.remotes[0].remote, "origin");
        assert_eq!(refs.local[0].upstream.as_deref(), Some("origin/main"));
    }

    #[tokio::test]
    async fn close_during_build_does_not_panic() {
        let (t, _) = ten_commits();
        let s = Arc::new(Sessions::new());
        let id = open(&s, &t).await;
        let (reached, resume) = s.get(&id).unwrap().pause_next_build();
        let task = {
            let (s, id) = (s.clone(), id.clone());
            tokio::spawn(async move { s.graph_page(&id, 0, 5).await })
        };
        reached.notified().await;
        s.close(&id);
        resume.notify_one();
        // The in-flight request finishes against the session it already holds.
        let p = task.await.unwrap().unwrap();
        assert_eq!(p.total, 10);
        assert!(matches!(
            s.graph_page(&id, 0, 5).await,
            Err(AppError::NotOpen(_))
        ));
        assert!(matches!(
            s.invalidate(&id, InvalidateScope::ALL).await,
            Err(AppError::NotOpen(_))
        ));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_graph_pages_after_invalidate_build_once() {
        let (t, _) = ten_commits();
        let s = Arc::new(Sessions::new());
        let id = open(&s, &t).await;
        s.graph_page(&id, 0, 10).await.unwrap();
        t.commit("f.txt", "new", "after open");
        let changed = s.invalidate(&id, refs_scope()).await.unwrap();

        let tasks: Vec<_> = (0..8)
            .map(|_| {
                let (s, id) = (s.clone(), id.clone());
                tokio::spawn(async move { s.graph_page(&id, 0, 10).await })
            })
            .collect();
        for task in tasks {
            let p = task.await.unwrap().unwrap();
            assert_eq!(
                (p.total, p.graph_generation),
                (11, changed.graph_generation)
            );
        }
        assert_eq!(builds(&s, &id), 2);
    }

    #[tokio::test]
    async fn write_lock_serializes_holders() {
        let (t, _) = ten_commits();
        let s = Arc::new(Sessions::new());
        let id = open(&s, &t).await;
        let log = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let (entered, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));

        let a = {
            let (s, id, log) = (s.clone(), id.clone(), log.clone());
            let (entered, release) = (entered.clone(), release.clone());
            tokio::spawn(async move {
                s.with_write_lock(&id, || async move {
                    log.lock().unwrap().push("a:start");
                    entered.notify_one();
                    release.notified().await;
                    log.lock().unwrap().push("a:end");
                    Ok(())
                })
                .await
            })
        };
        entered.notified().await;
        assert!(s.get(&id).unwrap().write_lock.try_lock().is_err());
        let b = {
            let (s, id, log) = (s.clone(), id.clone(), log.clone());
            tokio::spawn(async move {
                s.with_write_lock(&id, || async move {
                    log.lock().unwrap().push("b:start");
                    log.lock().unwrap().push("b:end");
                    Ok(())
                })
                .await
            })
        };
        // `a` holds the lock, so `b` (and anyone else) must wait for it.
        assert!(s.get(&id).unwrap().write_lock.try_lock().is_err());
        assert_eq!(*log.lock().unwrap(), ["a:start"]);
        release.notify_one();
        a.await.unwrap().unwrap();
        b.await.unwrap().unwrap();
        assert_eq!(
            *log.lock().unwrap(),
            ["a:start", "a:end", "b:start", "b:end"]
        );
        assert!(matches!(
            s.with_write_lock("/nope", || async { Ok(()) }).await,
            Err(AppError::NotOpen(_))
        ));
    }

    fn recording_sessions(watch: bool) -> (Arc<Sessions>, Arc<Recorder>) {
        let s = Arc::new(Sessions::new());
        let rec = Arc::new(Recorder::default());
        s.attach(rec.clone(), watch);
        (s, rec)
    }

    #[tokio::test]
    async fn invalidate_emits_repo_changed() {
        let (t, _) = ten_commits();
        let (s, rec) = recording_sessions(false);
        let id = open(&s, &t).await;
        let changed = s.invalidate(&id, worktree_scope()).await.unwrap();
        assert_eq!(rec.changed(), [changed]);
        assert!(rec.failed().is_empty());
    }

    #[tokio::test]
    async fn failed_reopen_still_bumps_generations_and_reads_surface_the_error() {
        let (t, _) = ten_commits();
        let (s, rec) = recording_sessions(false);
        let id = open(&s, &t).await;
        let before = s.graph_page(&id, 0, 10).await.unwrap().graph_generation;

        std::fs::remove_dir_all(t.path().join(".git")).unwrap();
        let changed = s.invalidate(&id, refs_scope()).await.unwrap();
        assert!(changed.generation > before);
        assert!(changed.graph_generation > before);
        assert_eq!(rec.changed(), [changed]);
        // The stale graph is dropped, and reads fail with the re-open error.
        assert!(s.get(&id).unwrap().graph.try_lock().unwrap().is_none());
        let kind = |e: AppError| e.kind();
        assert_eq!(
            s.refs(&id).await.map_err(kind).unwrap_err(),
            ErrorKind::NotARepository
        );
        assert_eq!(
            s.graph_page(&id, 0, 10).await.map_err(kind).unwrap_err(),
            ErrorKind::NotARepository
        );
        assert_eq!(builds(&s, &id), 1);
        // The folder itself still exists: no watch failure.
        assert!(rec.failed().is_empty());

        // A repository back at the root heals the session on the next re-open.
        t.git(&["init", "-q", "-b", "main"]);
        let head = t.commit("g.txt", "g", "again");
        s.invalidate(&id, config_scope()).await.unwrap();
        let refs = s.refs(&id).await.unwrap();
        assert_eq!(refs.local[0].target, head);
    }

    #[tokio::test]
    async fn graph_input_changes_bump_the_graph_generation_and_echoes_do_not() {
        let (t, ids) = ten_commits();
        for name in ["other", "same", "x"] {
            t.branch(name);
        }
        let (s, rec) = recording_sessions(false);
        let id = open(&s, &t).await;
        let mut graph = s.graph_page(&id, 0, 1).await.unwrap().graph_generation;
        let shallow = format!("{}\n", ids[0]);
        let changes: [(&str, &dyn Fn()); 5] = [
            ("checkout to a branch at the same commit", &|| {
                t.checkout("same")
            }),
            ("commit --amend --no-edit", &|| {
                t.git(&["commit", "-q", "--amend", "--no-edit"]);
            }),
            ("branch -f other HEAD~1", &|| {
                t.git(&["branch", "-f", "other", "HEAD~1"]);
            }),
            ("pack-refs --all, then update-ref x HEAD~1", &|| {
                t.git(&["pack-refs", "--all"]);
                t.git(&["update-ref", "refs/heads/x", "HEAD~1"]);
            }),
            ("writing .git/shallow", &|| {
                std::fs::write(t.path().join(".git/shallow"), &shallow).unwrap()
            }),
        ];
        for (what, change) in changes {
            change();
            let c = s.invalidate(&id, refs_scope()).await.unwrap();
            assert!(c.graph_generation > graph, "{what}: {c:?}");
            assert!(c.refs, "{what}: {c:?}");
            graph = c.graph_generation;
            // Nothing changed since: the echo moves the generation only.
            let echo = s.invalidate(&id, refs_scope()).await.unwrap();
            assert!(echo.generation > c.generation, "{what}: {echo:?}");
            assert_eq!(echo.graph_generation, graph, "{what}: {echo:?}");
            assert_eq!(rec.changed().last(), Some(&echo));
        }
    }

    #[tokio::test]
    async fn manual_refresh_rebuilds_the_graph_even_when_refs_are_unchanged() {
        let (t, _) = ten_commits();
        let (s, rec) = recording_sessions(false);
        let id = open(&s, &t).await;
        let graph = s.graph_page(&id, 0, 1).await.unwrap().graph_generation;

        // The watcher's `ALL` (a rescan) stays gated on the digest.
        let rescan = s.invalidate(&id, InvalidateScope::ALL).await.unwrap();
        assert_eq!(rescan.graph_generation, graph, "{rescan:?}");

        let refreshed = s.refresh(&id).await.unwrap();
        assert!(refreshed.generation > rescan.generation, "{refreshed:?}");
        assert!(refreshed.graph_generation > graph, "{refreshed:?}");
        assert!(refreshed.refs && refreshed.worktree && refreshed.config);
        assert_eq!(rec.changed().last(), Some(&refreshed));
        let p = s.graph_page(&id, 0, 1).await.unwrap();
        assert_eq!(p.graph_generation, refreshed.graph_generation);
        assert_eq!(builds(&s, &id), 2);
    }

    #[tokio::test]
    async fn failed_and_recovered_opens_bump_the_graph_generation() {
        let (t, _) = ten_commits();
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let before = s.graph_page(&id, 0, 1).await.unwrap().graph_generation;
        let (git, away) = (t.path().join(".git"), t.path().join("git-away"));

        std::fs::rename(&git, &away).unwrap();
        let failed = s.invalidate(&id, refs_scope()).await.unwrap();
        assert!(failed.graph_generation > before, "{failed:?}");
        let again = s.invalidate(&id, refs_scope()).await.unwrap();
        assert!(
            again.graph_generation > failed.graph_generation,
            "{again:?}"
        );

        // The same refs as before it broke, but the session recovered: the graph refetches.
        std::fs::rename(&away, &git).unwrap();
        let healed = s.invalidate(&id, refs_scope()).await.unwrap();
        assert!(
            healed.graph_generation > again.graph_generation,
            "{healed:?}"
        );
        let echo = s.invalidate(&id, refs_scope()).await.unwrap();
        assert_eq!(echo.graph_generation, healed.graph_generation);
    }

    #[tokio::test]
    async fn vanished_root_reports_watch_failure_once() {
        let (t, _) = ten_commits();
        let (s, rec) = recording_sessions(false);
        let id = open(&s, &t).await;
        std::fs::remove_dir_all(t.path()).unwrap();
        let a = s.invalidate(&id, InvalidateScope::ALL).await.unwrap();
        let b = s.invalidate(&id, worktree_scope()).await.unwrap();
        assert_eq!(rec.changed(), [a, b]);
        s.invalidate(&id, worktree_scope()).await.unwrap();
        let failed = rec.failed();
        assert_eq!(failed.len(), 1, "{failed:?}");
        assert_eq!(failed[0].repo_id, id);
        assert!(failed[0].message.contains("no longer exists"), "{failed:?}");
        // Logged once too, however many invalidations follow.
        let reports = &s.get(&id).unwrap().hooks.watch_failure_reports;
        assert_eq!(reports.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn open_does_not_wait_for_the_watcher_and_close_during_start_drops_it() {
        let (t, _) = ten_commits();
        let (s, rec) = recording_sessions(true);
        let id = open(&s, &t).await;
        let session = s.get(&id).unwrap();
        // Single-threaded runtime: the spawned start has not run yet.
        assert!(session.watcher.lock().unwrap().is_none());
        s.close(&id);
        eventually("the watcher start to finish", || {
            session.hooks.watch_starts.load(Ordering::SeqCst) == 1
        })
        .await;
        assert!(session.watcher.lock().unwrap().is_none());
        assert!(rec.failed().is_empty());
    }

    #[tokio::test]
    async fn open_starts_a_watcher_whose_batches_invalidate_and_close_stops_it() {
        let (t, _) = ten_commits();
        let (s, rec) = recording_sessions(true);
        let id = open(&s, &t).await;
        let session = s.get(&id).unwrap();
        eventually("the watcher to start", || {
            session.watcher.lock().unwrap().is_some()
        })
        .await;

        std::fs::write(t.path().join("new.txt"), "x").unwrap();
        eventually("a worktree repo-changed", || {
            rec.changed().iter().any(|c| c.worktree && c.repo_id == id)
        })
        .await;
        t.commit("f.txt", "more", "from the CLI");
        eventually("a refs repo-changed", || {
            rec.changed().iter().any(|c| c.refs)
        })
        .await;
        assert!(rec.failed().is_empty());

        // Re-opening the same repository keeps the one watcher.
        open(&s, &t).await;
        s.close(&id);
        assert!(session.watcher.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn watcher_start_failure_is_reported_once() {
        let (t, _) = ten_commits();
        let (s, rec) = recording_sessions(false);
        let id = open(&s, &t).await;
        let session = s.get(&id).unwrap();
        std::fs::remove_dir_all(t.path()).unwrap();
        session.start_watching().await;
        session.start_watching().await;
        assert!(session.watcher.lock().unwrap().is_none());
        // Each start tried twice; the failures were logged each time, emitted once.
        assert_eq!(session.hooks.watch_attempts.load(Ordering::SeqCst), 4);
        assert_eq!(
            session.hooks.watch_failure_reports.load(Ordering::SeqCst),
            2
        );
        let failed = rec.failed();
        assert_eq!(failed.len(), 1, "{failed:?}");
        assert_eq!(failed[0].repo_id, id);
    }

    #[tokio::test]
    async fn a_failed_watcher_start_is_retried_once_after_a_delay() {
        let (t, _) = ten_commits();
        let (s, rec) = recording_sessions(false);
        let id = open(&s, &t).await;
        let session = s.get(&id).unwrap();
        // The root is away for the first attempt and back for the retry.
        let away = t.path().with_extension("away");
        std::fs::rename(t.path(), &away).unwrap();
        let delay = std::time::Duration::from_millis(50);
        *session.hooks.watch_retry_delay.lock().unwrap() = delay;
        let root = t.path().to_path_buf();
        *session.hooks.before_watch_retry.lock().unwrap() =
            Some(Box::new(move || std::fs::rename(&away, &root).unwrap()));
        let started = std::time::Instant::now();
        session.start_watching().await;
        assert!(started.elapsed() >= delay);
        assert_eq!(session.hooks.watch_attempts.load(Ordering::SeqCst), 2);
        assert!(session.watcher.lock().unwrap().is_some());
        assert!(rec.failed().is_empty(), "{:?}", rec.failed());
        assert_eq!(
            session.hooks.watch_failure_reports.load(Ordering::SeqCst),
            0
        );
    }

    #[test]
    fn git_errors_keep_their_kind() {
        let v = serde_json::to_value(AppError::from(GitError::Timeout { after_ms: 5 })).unwrap();
        assert_eq!(v["kind"], "timeout");
        assert_eq!(AppError::NotOpen("x".into()).kind(), ErrorKind::NotOpen);
    }

    #[test]
    fn write_errors_serialize_with_their_kinds() {
        let kind = |e: AppError| serde_json::to_value(e).unwrap()["kind"].clone();
        assert_eq!(kind(AppError::plan_expired()), "planExpired");
        assert_eq!(kind(AppError::GitUnavailable), "gitUnavailable");
        let v = serde_json::to_value(AppError::Op {
            kind: ErrorKind::NothingToCommit,
            message: "nothing to commit".into(),
        })
        .unwrap();
        assert_eq!(
            (v["kind"].as_str(), v["message"].as_str()),
            (Some("nothingToCommit"), Some("nothing to commit"))
        );
    }

    /// First-paint benchmark (not a regression test): `open_repository` followed by
    /// `get_graph_page(0, 500)` as the app pays it. Run with
    /// `GGIT_BENCH_REPO=<repo> cargo test --release -p ggit bench_first_page -- --ignored --nocapture`.
    #[test]
    #[ignore = "benchmark; needs GGIT_BENCH_REPO"]
    fn bench_first_page() {
        let Some(path) = std::env::var_os("GGIT_BENCH_REPO") else {
            eprintln!("bench_first_page: GGIT_BENCH_REPO is not set; skipping");
            return;
        };
        let t0 = std::time::Instant::now();
        let repo = repo::open(std::path::Path::new(&path)).expect("open");
        let open = t0.elapsed();
        let t1 = std::time::Instant::now();
        let cached = CachedGraph::build(&repo, 1).expect("build");
        let build = t1.elapsed();
        let t2 = std::time::Instant::now();
        let page = cached.page(0, 500);
        let page_t = t2.elapsed();
        let t3 = std::time::Instant::now();
        let json = serde_json::to_string(&page).expect("json");
        let ser = t3.elapsed();
        let ms = |d: std::time::Duration| d.as_secs_f64() * 1000.0;
        println!("commits={}", cached.commits.len());
        println!("open_ms={:.1}", ms(open));
        println!("cached_graph_build_ms={:.1}", ms(build));
        println!("page_build_ms={:.1}", ms(page_t));
        println!("serialize_ms={:.1}", ms(ser));
        println!("first_page_ms={:.1}", ms(open + build + page_t + ser));
        println!("json_bytes={}", json.len());
    }
}
