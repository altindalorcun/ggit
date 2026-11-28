//! Open-repository sessions and the per-session graph cache. Plain Rust (no
//! Tauri types) so it is testable without a runtime.
//!
//! A session is resettable: [`Sessions::invalidate`] bumps its generation and, when
//! refs or config changed, re-opens the gix handle and drops the cached graph. A graph
//! build that finishes for a superseded generation is never cached.

use crate::events::RepoChanged;
use ggit_core::diff::{self, CommitDetail, FileDiff};
use ggit_core::error::{serialize_error, ErrorKind, GitError};
use ggit_core::graph::{self, CommitInfo, GraphLayout, GraphRow};
use ggit_core::repo::{self, RefsSnapshot, Repo, RepoError, RepoId, RepoSummary};
use serde::{Serialize, Serializer};
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use ts_rs::TS;

/// Largest page `get_graph_page` returns.
pub const MAX_PAGE: u32 = 2_000;

/// Extra graph builds attempted when invalidations land mid-build; after that the
/// last build is served, flagged with the (stale) generation it was built for.
const MAX_GRAPH_RETRIES: u32 = 2;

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
}

impl AppError {
    pub fn kind(&self) -> ErrorKind {
        match self {
            AppError::Repo(e) => e.kind(),
            AppError::Git(e) => e.kind(),
            AppError::NotOpen(_) => ErrorKind::NotOpen,
            AppError::Internal(_) => ErrorKind::Internal,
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

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let message = match self {
            AppError::Repo(e) => e.to_string(),
            AppError::Git(e) => e.to_string(),
            AppError::NotOpen(id) => format!("repository is not open: {id}"),
            AppError::Internal(msg) => msg.clone(),
        };
        serialize_error(serializer, self.kind(), &message)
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
    /// Session generation this page is valid for. A page whose generation differs from
    /// the latest `repo-changed` generation is stale and should be refetched.
    #[ts(type = "number")]
    pub generation: u64,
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

    pub fn page(&self, start: u32, count: u32, generation: u64) -> GraphPage {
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
            generation,
        }
    }
}

/// What changed on disk. `refs` or `config` re-opens the gix handle and drops the
/// cached graph; anything else (`worktree` only) just bumps the generation.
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

pub struct RepoSession {
    /// Canonical root the session was opened at; re-opened from here.
    root: PathBuf,
    /// Bumped by every invalidation; starts at 1.
    generation: AtomicU64,
    /// Generation of the last invalidation that changed the graph's inputs (refs or
    /// config). A cached graph is valid while its `built_for` equals this.
    graph_generation: AtomicU64,
    /// Serializes invalidations so handle swaps and generation bumps land in one order.
    /// Never held across an `.await`.
    invalidation: Mutex<()>,
    /// Swapped (never mutated) on re-open; in-flight readers keep their old `Arc`.
    repo: RwLock<Arc<Repo>>,
    /// Builds run under this async mutex, so concurrent requests share one build.
    graph: tokio::sync::Mutex<Option<Arc<CachedGraph>>>,
    /// Held for the whole of every write to this repository.
    write_lock: tokio::sync::Mutex<()>,
    #[cfg(test)]
    hooks: TestHooks,
}

impl RepoSession {
    fn new(repo: Repo) -> Self {
        Self {
            root: PathBuf::from(repo.id()),
            generation: AtomicU64::new(1),
            graph_generation: AtomicU64::new(1),
            invalidation: Mutex::new(()),
            repo: RwLock::new(Arc::new(repo)),
            graph: tokio::sync::Mutex::new(None),
            write_lock: tokio::sync::Mutex::new(()),
            #[cfg(test)]
            hooks: TestHooks::default(),
        }
    }

    /// Snapshot of the current gix handle.
    fn repo(&self) -> Arc<Repo> {
        self.repo
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn invalidation_guard(&self) -> MutexGuard<'_, ()> {
        self.invalidation
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Advances the generation; the caller holds the invalidation guard.
    fn bump(&self, graph_inputs_changed: bool) -> u64 {
        let next = self.generation.load(SeqCst) + 1;
        if graph_inputs_changed {
            self.graph_generation.store(next, SeqCst);
        }
        // Published last: a reader that sees `next` also sees a stale graph as stale.
        self.generation.store(next, SeqCst);
        next
    }

    /// Blocking: re-opens the gix handle (picks up new config, remotes, packed refs),
    /// swaps it in and marks the graph stale.
    fn reopen(&self) -> Result<u64, RepoError> {
        let _guard = self.invalidation_guard();
        let fresh = Arc::new(repo::open(&self.root)?);
        // Swapped before the bump, so a builder that sees the new generation also
        // snapshots the new handle.
        *self.repo.write().unwrap_or_else(PoisonError::into_inner) = fresh;
        Ok(self.bump(true))
    }

    fn bump_worktree(&self) -> u64 {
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

    /// The graph for the current generation, plus the generation to report with it.
    /// Concurrent callers share one build. A build that finishes after its inputs were
    /// invalidated is discarded and redone, at most [`MAX_GRAPH_RETRIES`] times.
    async fn graph(&self) -> Result<(Arc<CachedGraph>, u64), AppError> {
        let mut slot = self.graph.lock().await;
        let mut retries = 0;
        loop {
            // `generation` before `graph_generation`: pairs with the store order in `bump`.
            let generation = self.generation.load(SeqCst);
            let built_for = self.graph_generation.load(SeqCst);
            if let Some(g) = slot.as_ref().filter(|g| g.built_for == built_for) {
                return Ok((g.clone(), generation));
            }
            *slot = None;
            let repo = self.repo();
            #[cfg(test)]
            self.hooks.builds.fetch_add(1, SeqCst);
            let built = Arc::new(blocking(move || CachedGraph::build(&repo, built_for)).await?);
            #[cfg(test)]
            self.hooks.after_build().await;

            let generation = self.generation.load(SeqCst);
            if self.graph_generation.load(SeqCst) == built_for {
                *slot = Some(built.clone());
                return Ok((built, generation));
            }
            if retries == MAX_GRAPH_RETRIES {
                // Invalidations keep landing mid-build: serve this build uncached,
                // flagged with the generation it was built for so the UI refetches.
                return Ok((built, built_for));
            }
            retries += 1;
        }
    }
}

/// Test-only instrumentation of graph builds.
#[cfg(test)]
#[derive(Default)]
struct TestHooks {
    builds: std::sync::atomic::AtomicUsize,
    /// `(reached, resume)`: the next build signals `reached` once it has finished and
    /// waits for `resume` before deciding whether to cache.
    pause: Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
}

#[cfg(test)]
impl TestHooks {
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
async fn blocking<T, F>(f: F) -> Result<T, AppError>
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

    fn get(&self, id: &str) -> Result<Arc<RepoSession>, AppError> {
        self.lock()
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::NotOpen(id.to_string()))
    }

    /// Opens (or reuses) the session for the repository containing `path`.
    pub async fn open(&self, path: String) -> Result<RepoSummary, AppError> {
        let (repo, summary) = blocking(move || {
            let repo = repo::open(&PathBuf::from(path))?;
            let summary = repo.summary()?;
            Ok((repo, summary))
        })
        .await?;
        self.lock()
            .entry(summary.id.clone())
            .or_insert_with(|| Arc::new(RepoSession::new(repo)));
        Ok(summary)
    }

    pub fn close(&self, id: &str) {
        self.lock().remove(id);
    }

    /// Resets what `scope` says changed and returns the `repo-changed` payload for the
    /// caller to emit. Requests already in flight finish against the old handle; a
    /// graph they build is not cached.
    pub async fn invalidate(
        &self,
        id: &str,
        scope: InvalidateScope,
    ) -> Result<RepoChanged, AppError> {
        let session = self.get(id)?;
        let generation = if scope.refs || scope.config {
            let s = session.clone();
            let generation = blocking(move || s.reopen()).await?;
            session.release_stale_graph();
            generation
        } else {
            session.bump_worktree()
        };
        Ok(RepoChanged {
            repo_id: id.to_string(),
            generation,
            refs: scope.refs,
            worktree: scope.worktree,
            config: scope.config,
        })
    }

    /// Runs `f` while holding the repository's write lock, so writes to one
    /// repository never overlap.
    #[allow(dead_code)] // used by write commands from Task 2.6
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
        let repo = self.get(id)?.repo();
        blocking(move || repo.refs()).await
    }

    pub async fn graph_page(
        &self,
        id: &str,
        start: u32,
        count: u32,
    ) -> Result<GraphPage, AppError> {
        let (graph, generation) = self.get(id)?.graph().await?;
        Ok(graph.page(start, count, generation))
    }

    pub async fn commit_detail(
        &self,
        id: &str,
        commit_id: String,
    ) -> Result<CommitDetail, AppError> {
        let repo = self.get(id)?.repo();
        blocking(move || diff::commit_detail(&repo, &commit_id)).await
    }

    pub async fn file_diff(
        &self,
        id: &str,
        commit_id: String,
        path: String,
    ) -> Result<FileDiff, AppError> {
        let repo = self.get(id)?.repo();
        blocking(move || diff::file_diff(&repo, &commit_id, &path)).await
    }

    pub async fn find_commit_row(
        &self,
        id: &str,
        commit_id: &str,
    ) -> Result<Option<u32>, AppError> {
        let (graph, _) = self.get(id)?.graph().await?;
        Ok(graph.row_of(commit_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
        let p = g.page(0, u32::MAX, 1);
        assert_eq!(p.rows.len(), 2000);
        assert_eq!(p.total as usize, n);
        assert_eq!(g.page(2_400, u32::MAX, 1).rows.len(), 100);
        assert_eq!(g.page(0, 0, 1).rows.len(), 0);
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
        assert_eq!(s.find_commit_row(&id, &ids[9]).await.unwrap(), Some(0));
        assert_eq!(s.find_commit_row(&id, &ids[0]).await.unwrap(), Some(9));
        assert_eq!(s.find_commit_row(&id, "deadbeef").await.unwrap(), None);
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

    #[tokio::test]
    async fn refs_invalidate_bumps_generation_and_rebuilds_graph() {
        let (t, _) = ten_commits();
        let s = Sessions::new();
        let id = open(&s, &t).await;
        let p = s.graph_page(&id, 0, 100).await.unwrap();
        assert_eq!((p.total, p.generation), (10, 1));

        let new = t.commit("f.txt", "new", "after open");
        let changed = s.invalidate(&id, refs_scope()).await.unwrap();
        assert_eq!(changed.generation, 2);
        assert_eq!(changed.repo_id, id);
        assert!(changed.refs && !changed.worktree && !changed.config);

        let p = s.graph_page(&id, 0, 100).await.unwrap();
        assert_eq!((p.total, p.generation), (11, 2));
        assert_eq!(p.rows[0].commit.id, new);
        assert_eq!(builds(&s, &id), 2);
    }

    #[tokio::test]
    async fn worktree_invalidate_bumps_generation_without_rebuilding_graph() {
        let (t, _) = ten_commits();
        let s = Sessions::new();
        let id = open(&s, &t).await;
        s.graph_page(&id, 0, 10).await.unwrap();
        let scope = InvalidateScope {
            refs: false,
            worktree: true,
            config: false,
        };
        assert_eq!(s.invalidate(&id, scope).await.unwrap().generation, 2);
        let p = s.graph_page(&id, 0, 10).await.unwrap();
        // Still valid: served under the current generation so the UI does not refetch forever.
        assert_eq!(p.generation, 2);
        assert_eq!(builds(&s, &id), 1);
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
        // The first build has finished for generation 1 but has not been stored yet.
        reached.notified().await;
        let new = t.commit("f.txt", "new", "during build");
        assert_eq!(s.invalidate(&id, refs_scope()).await.unwrap().generation, 2);
        resume.notify_one();

        let p = task.await.unwrap().unwrap();
        assert_eq!((p.total, p.generation), (11, 2));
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
        for _ in 0..=MAX_GRAPH_RETRIES {
            reached.notified().await;
            s.invalidate(&id, refs_scope()).await.unwrap();
            let next = session.pause_next_build();
            resume.notify_one();
            (reached, resume) = next;
        }
        let p = task.await.unwrap().unwrap();
        // The last build was for generation 3; the session is already at 4.
        assert_eq!(p.generation, 3);
        assert_eq!(builds(&s, &id), 3);

        // Not cached: the next request builds for the current generation.
        resume.notify_one();
        let p = s.graph_page(&id, 0, 5).await.unwrap();
        assert_eq!(p.generation, 4);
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
        let scope = InvalidateScope {
            refs: false,
            worktree: false,
            config: true,
        };
        assert_eq!(s.invalidate(&id, scope).await.unwrap().generation, 2);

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
        s.invalidate(&id, refs_scope()).await.unwrap();

        let tasks: Vec<_> = (0..8)
            .map(|_| {
                let (s, id) = (s.clone(), id.clone());
                tokio::spawn(async move { s.graph_page(&id, 0, 10).await })
            })
            .collect();
        for task in tasks {
            let p = task.await.unwrap().unwrap();
            assert_eq!((p.total, p.generation), (11, 2));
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
        // Let `b` run up to the lock; it must not get in while `a` holds it.
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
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

    #[test]
    fn git_errors_keep_their_kind() {
        let v = serde_json::to_value(AppError::from(GitError::Timeout { after_ms: 5 })).unwrap();
        assert_eq!(v["kind"], "timeout");
        assert_eq!(AppError::NotOpen("x".into()).kind(), ErrorKind::NotOpen);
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
        let page = cached.page(0, 500, 1);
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
