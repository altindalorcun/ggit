//! Open-repository sessions and the per-session graph cache. Plain Rust (no
//! Tauri types) so it is testable without a runtime.

use ggit_core::diff::{self, CommitDetail, FileDiff};
use ggit_core::graph::{self, CommitInfo, GraphLayout, GraphRow};
use ggit_core::repo::{self, RefsSnapshot, Repo, RepoError, RepoId, RepoSummary};
use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::OnceCell;
use ts_rs::TS;

/// Largest page `get_graph_page` returns.
pub const MAX_PAGE: u32 = 2_000;

/// Error crossing IPC as `{ kind, message }`.
#[derive(Debug)]
pub enum AppError {
    Repo(RepoError),
    /// No open session for the given repository id.
    NotOpen(String),
    /// A blocking task panicked or was cancelled.
    Internal(String),
}

impl From<RepoError> for AppError {
    fn from(e: RepoError) -> Self {
        AppError::Repo(e)
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let (kind, message) = match self {
            AppError::Repo(e) => return e.serialize(serializer),
            AppError::NotOpen(id) => ("notOpen", format!("repository is not open: {id}")),
            AppError::Internal(msg) => ("internal", msg.clone()),
        };
        let mut s = serializer.serialize_struct("AppError", 2)?;
        s.serialize_field("kind", kind)?;
        s.serialize_field("message", &message)?;
        s.end()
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
}

/// Walk + layout of a repository, computed once per session.
pub struct CachedGraph {
    pub commits: Vec<CommitInfo>,
    pub layout: GraphLayout,
    index: HashMap<String, u32>,
}

impl CachedGraph {
    fn build(repo: &Repo) -> Result<Self, RepoError> {
        Ok(Self::from_commits(graph::walk_all(repo)?))
    }

    fn from_commits(commits: Vec<CommitInfo>) -> Self {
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
        }
    }
}

pub struct RepoSession {
    repo: Arc<Repo>,
    graph: OnceCell<Arc<CachedGraph>>,
}

impl RepoSession {
    /// Computes the graph on first use; concurrent first calls share one computation.
    async fn graph(&self) -> Result<Arc<CachedGraph>, AppError> {
        self.graph
            .get_or_try_init(|| async {
                let repo = self.repo.clone();
                blocking(move || CachedGraph::build(&repo).map(Arc::new)).await
            })
            .await
            .cloned()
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

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<RepoId, Arc<RepoSession>>> {
        // A poisoned map is still structurally valid; keep serving.
        self.map.lock().unwrap_or_else(|p| p.into_inner())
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
        self.lock().entry(summary.id.clone()).or_insert_with(|| {
            Arc::new(RepoSession {
                repo: Arc::new(repo),
                graph: OnceCell::new(),
            })
        });
        Ok(summary)
    }

    pub fn close(&self, id: &str) {
        self.lock().remove(id);
    }

    pub async fn refs(&self, id: &str) -> Result<RefsSnapshot, AppError> {
        let repo = self.get(id)?.repo.clone();
        blocking(move || repo.refs()).await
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
        let repo = self.get(id)?.repo.clone();
        blocking(move || diff::commit_detail(&repo, &commit_id)).await
    }

    pub async fn file_diff(
        &self,
        id: &str,
        commit_id: String,
        path: String,
    ) -> Result<FileDiff, AppError> {
        let repo = self.get(id)?.repo.clone();
        blocking(move || diff::file_diff(&repo, &commit_id, &path)).await
    }

    pub async fn find_commit_row(
        &self,
        id: &str,
        commit_id: &str,
    ) -> Result<Option<u32>, AppError> {
        let graph = self.get(id)?.graph().await?;
        Ok(graph.row_of(commit_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ggit_core::testing::TestRepo;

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
        let g = CachedGraph::from_commits(commits);
        // u32::MAX must not overflow or exceed MAX_PAGE rows
        let p = g.page(0, u32::MAX);
        assert_eq!(p.rows.len(), 2000);
        assert_eq!(p.total as usize, n);
        assert_eq!(g.page(2_400, u32::MAX).rows.len(), 100);
        assert_eq!(g.page(0, 0).rows.len(), 0);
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
        let cached = CachedGraph::build(&repo).expect("build");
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
