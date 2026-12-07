use crate::askpass::AskpassServer;
use crate::events::COMMAND_LOG_EVENT;
use crate::session::{AppError, Sessions};
use ggit_core::cli::{env, CommandLogEntry, CommandSink, GitCli, GitVersion, MIN_GIT};
use std::collections::VecDeque;
use std::ffi::OsString;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

/// Forwards every Command Log entry to the UI as a `command-log` event.
pub struct TauriSink {
    app: AppHandle,
}

impl TauriSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl CommandSink for TauriSink {
    fn record(&self, entry: CommandLogEntry) {
        if let Some(state) = self.app.try_state::<AppState>() {
            state.backlog.push(entry.clone());
        }
        // A closed window must not break git operations; drop the event.
        let _ = self.app.emit(COMMAND_LOG_EVENT, entry);
    }
}

/// Most recent Command Log entries kept for the UI, which may subscribe after startup
/// commands (the git probe) have already run.
pub const BACKLOG_CAP: usize = 500;

#[derive(Default)]
pub struct CommandBacklog {
    entries: Mutex<VecDeque<CommandLogEntry>>,
}

impl CommandBacklog {
    pub fn push(&self, entry: CommandLogEntry) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if entries.len() == BACKLOG_CAP {
            entries.pop_front();
        }
        entries.push_back(entry);
    }

    /// Oldest first.
    pub fn snapshot(&self) -> Vec<CommandLogEntry> {
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.iter().cloned().collect()
    }
}

/// A git executable that was found AND answered `--version`: the only state in
/// which git counts as available.
#[derive(Clone)]
pub struct ReadyGit {
    pub cli: Arc<GitCli>,
    pub version: GitVersion,
}

/// Where the git probe currently stands.
#[derive(Clone)]
pub enum GitStatusState {
    Probing,
    /// No usable git (not found, or e.g. the macOS xcode-select shim without developer tools).
    Missing,
    /// Git answered `--version` but is older than [`MIN_GIT`]; no write runs with it.
    TooOld(GitVersion),
    Ready(ReadyGit),
}

/// Git readiness as reported to the UI.
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum GitStatus {
    Probing,
    Missing,
    /// Found, but older than the minimum (`MIN_GIT`).
    TooOld,
    Ready,
}

/// Produces the PATH git is searched on and runs with. Called off the async workers.
type PathProvider = Arc<dyn Fn() -> OsString + Send + Sync>;

/// Time allowed for the login shell to report its PATH.
const LOGIN_PATH_TIMEOUT: Duration = Duration::from_secs(3);

pub struct AppState {
    git: watch::Sender<GitStatusState>,
    /// Serializes probes so concurrent `reprobe_git` calls never overlap.
    probe_lock: tokio::sync::Mutex<()>,
    path_provider: PathProvider,
    pub sessions: Sessions,
    pub backlog: CommandBacklog,
    /// The askpass bridge, set once at startup; `None` if it could not start.
    askpass: OnceLock<AskpassServer>,
}

impl AppState {
    /// Production state: PATH is the login shell's PATH (resolved once, cached) merged
    /// with the inherited one, so a Finder-launched app still finds Homebrew's git.
    pub fn new() -> Self {
        let login: OnceLock<Option<OsString>> = OnceLock::new();
        Self::with_path_provider(Arc::new(move || {
            let login = login
                .get_or_init(|| env::resolve_login_path(None, LOGIN_PATH_TIMEOUT))
                .clone();
            env::effective_path(std::env::var_os("PATH"), login)
        }))
    }

    pub fn with_path_provider(path_provider: PathProvider) -> Self {
        Self {
            git: watch::channel(GitStatusState::Probing).0,
            probe_lock: tokio::sync::Mutex::new(()),
            path_provider,
            sessions: Sessions::new(),
            backlog: CommandBacklog::default(),
            askpass: OnceLock::new(),
        }
    }

    /// Produces the effective PATH (the login shell's, merged). Calling it may run the
    /// login shell the first time, so call it off the async workers.
    pub fn path_provider(&self) -> PathProvider {
        self.path_provider.clone()
    }

    /// Installs the askpass bridge (once, at startup; later calls are ignored).
    pub fn set_askpass(&self, server: AskpassServer) {
        let _ = self.askpass.set(server);
    }

    /// The askpass bridge, unless it failed to start.
    pub fn askpass(&self) -> Option<&AskpassServer> {
        self.askpass.get()
    }

    /// The ready git, or `None` while probing / when git is unusable.
    pub fn git(&self) -> Option<ReadyGit> {
        match &*self.git.borrow() {
            GitStatusState::Ready(g) => Some(g.clone()),
            _ => None,
        }
    }

    /// Version of the git that answered the probe (ready or too old), if any.
    pub fn git_version(&self) -> Option<GitVersion> {
        match &*self.git.borrow() {
            GitStatusState::Ready(g) => Some(g.version.clone()),
            GitStatusState::TooOld(v) => Some(v.clone()),
            _ => None,
        }
    }

    /// Whether the probe is running, found no usable git, or found one.
    pub fn git_status(&self) -> GitStatus {
        match &*self.git.borrow() {
            GitStatusState::Probing => GitStatus::Probing,
            GitStatusState::Missing => GitStatus::Missing,
            GitStatusState::TooOld(_) => GitStatus::TooOld,
            GitStatusState::Ready(_) => GitStatus::Ready,
        }
    }

    /// Git for a write: the ready git; while a probe runs, waits for it up to `wait`.
    /// Anything else is `gitUnavailable`.
    pub async fn git_for_write(&self, wait: Duration) -> Result<Arc<GitCli>, AppError> {
        let state = self.git.borrow().clone();
        match state {
            GitStatusState::Ready(g) => Ok(g.cli),
            GitStatusState::Missing | GitStatusState::TooOld(_) => Err(AppError::GitUnavailable),
            GitStatusState::Probing => {
                match tokio::time::timeout(wait, self.wait_git_ready()).await {
                    Ok(Some(g)) => Ok(g.cli),
                    _ => Err(AppError::GitUnavailable),
                }
            }
        }
    }

    /// Resolves once no probe is running; `Some` when git is ready.
    pub async fn wait_git_ready(&self) -> Option<ReadyGit> {
        let mut rx = self.git.subscribe();
        let state = rx
            .wait_for(|s| !matches!(s, GitStatusState::Probing))
            .await
            .ok()?;
        match &*state {
            GitStatusState::Ready(g) => Some(g.clone()),
            _ => None,
        }
    }

    /// Finds git and runs `--version` (so `app_info` never spawns git and pollutes the
    /// Command Log), publishing `Probing` then `Ready` or `Missing`. Safe to call again
    /// (e.g. after installing git); concurrent calls run one after another.
    pub async fn probe_git(&self, sink: Arc<dyn CommandSink>) {
        let _guard = self.probe_lock.lock().await;
        self.git.send_replace(GitStatusState::Probing);
        let provider = self.path_provider.clone();
        // The login shell is a blocking child process; keep it off the async workers.
        let path = tokio::task::spawn_blocking(move || provider())
            .await
            .unwrap_or_default();
        let found = match GitCli::discover_in(&path, sink) {
            Ok(cli) => cli.version().await.ok().map(|version| (cli, version)),
            Err(_) => None,
        };
        self.git.send_replace(match found {
            Some((_, version)) if !version.at_least(MIN_GIT) => GitStatusState::TooOld(version),
            Some((cli, version)) => GitStatusState::Ready(ReadyGit {
                cli: Arc::new(cli),
                version,
            }),
            None => GitStatusState::Missing,
        });
    }
}

pub fn command_sink(app: AppHandle) -> Arc<dyn CommandSink> {
    Arc::new(TauriSink::new(app))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct NullSink;
    impl CommandSink for NullSink {
        fn record(&self, _entry: CommandLogEntry) {}
    }

    fn state_with_path(path: Arc<Mutex<OsString>>) -> AppState {
        AppState::with_path_provider(Arc::new(move || path.lock().unwrap().clone()))
    }

    fn log_entry(id: u64) -> CommandLogEntry {
        CommandLogEntry {
            id,
            cwd: String::new(),
            args: vec![],
            started_at_ms: 0,
            duration_ms: 0,
            exit_code: Some(0),
            stdout: String::new(),
            stderr: String::new(),
            repo_id: None,
            stdout_truncated: false,
            stderr_truncated: false,
        }
    }

    #[test]
    fn backlog_is_capped_and_ordered() {
        let backlog = CommandBacklog::default();
        for id in 1..=(BACKLOG_CAP as u64 + 3) {
            backlog.push(log_entry(id));
        }
        let ids: Vec<u64> = backlog.snapshot().iter().map(|e| e.id).collect();
        assert_eq!(ids.len(), BACKLOG_CAP);
        assert_eq!(ids[0], 4);
        assert_eq!(*ids.last().unwrap(), BACKLOG_CAP as u64 + 3);
        assert!(ids.windows(2).all(|w| w[0] < w[1]));
    }

    #[tokio::test]
    async fn probe_is_missing_without_git_then_ready_after_reprobe() {
        let empty = tempfile::tempdir().unwrap();
        let with_git = tempfile::tempdir().unwrap();
        let fake = with_git.path().join("git");
        ggit_core::testing::write_executable(&fake, "#!/bin/sh\necho 'git version 2.40.1'\n");

        let path = Arc::new(Mutex::new(empty.path().as_os_str().to_owned()));
        let state = state_with_path(path.clone());
        assert_eq!(state.git_status(), GitStatus::Probing);

        state.probe_git(Arc::new(NullSink)).await;
        assert_eq!(state.git_status(), GitStatus::Missing);
        assert!(state.wait_git_ready().await.is_none());

        *path.lock().unwrap() = with_git.path().as_os_str().to_owned();
        state.probe_git(Arc::new(NullSink)).await;
        assert_eq!(state.git_status(), GitStatus::Ready);
        assert_eq!(state.git_version().unwrap().raw, "git version 2.40.1");
        assert!(state.wait_git_ready().await.is_some());
    }

    #[tokio::test]
    async fn a_git_older_than_the_floor_is_too_old_and_refuses_writes() {
        let with_git = tempfile::tempdir().unwrap();
        let fake = with_git.path().join("git");
        ggit_core::testing::write_executable(&fake, "#!/bin/sh\necho 'git version 2.24.1'\n");
        let path = Arc::new(Mutex::new(with_git.path().as_os_str().to_owned()));
        let state = state_with_path(path);
        state.probe_git(Arc::new(NullSink)).await;
        assert_eq!(state.git_status(), GitStatus::TooOld);
        assert_eq!(state.git_version().unwrap().raw, "git version 2.24.1");
        assert!(state.git().is_none());
        assert!(state.wait_git_ready().await.is_none());
        let err = state.git_for_write(Duration::from_millis(50)).await.err();
        assert_eq!(
            err.map(|e| e.kind()),
            Some(ggit_core::error::ErrorKind::GitUnavailable)
        );
    }

    #[tokio::test]
    async fn writes_need_a_ready_git() {
        let kind = |r: Result<Arc<GitCli>, AppError>| r.err().map(|e| e.kind());
        let wait = Duration::from_millis(50);
        let empty = tempfile::tempdir().unwrap();
        let path = Arc::new(Mutex::new(empty.path().as_os_str().to_owned()));
        let state = state_with_path(path.clone());
        // Still probing (no probe ever finishes here): waits, then gives up.
        assert_eq!(
            kind(state.git_for_write(wait).await),
            Some(ggit_core::error::ErrorKind::GitUnavailable)
        );
        state.probe_git(Arc::new(NullSink)).await;
        assert_eq!(
            kind(state.git_for_write(wait).await),
            Some(ggit_core::error::ErrorKind::GitUnavailable)
        );

        let with_git = tempfile::tempdir().unwrap();
        let fake = with_git.path().join("git");
        ggit_core::testing::write_executable(&fake, "#!/bin/sh\necho 'git version 2.40.1'\n");
        *path.lock().unwrap() = with_git.path().as_os_str().to_owned();
        state.probe_git(Arc::new(NullSink)).await;
        assert_eq!(kind(state.git_for_write(wait).await), None);
    }

    #[tokio::test]
    async fn a_write_waits_for_a_running_probe() {
        let with_git = tempfile::tempdir().unwrap();
        let fake = with_git.path().join("git");
        ggit_core::testing::write_executable(&fake, "#!/bin/sh\necho 'git version 2.40.1'\n");
        let path = Arc::new(Mutex::new(with_git.path().as_os_str().to_owned()));
        let state = Arc::new(state_with_path(path));
        let prober = state.clone();
        let probe = tokio::spawn(async move { prober.probe_git(Arc::new(NullSink)).await });
        assert!(state.git_for_write(Duration::from_secs(5)).await.is_ok());
        probe.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_probes_do_not_overlap() {
        let with_git = tempfile::tempdir().unwrap();
        let fake = with_git.path().join("git");
        // Records start/end markers; overlapping probes would interleave them.
        let log = with_git.path().join("log");
        ggit_core::testing::write_executable(&fake, &format!(
                "#!/bin/sh\necho start >> {l}\n/bin/sleep 0.2\necho end >> {l}\necho 'git version 2.40.1'\n",
                l = log.display()
            ),);
        let path = Arc::new(Mutex::new(with_git.path().as_os_str().to_owned()));
        let state = Arc::new(state_with_path(path));
        let (a, b) = (state.clone(), state.clone());
        let t1 = tokio::spawn(async move { a.probe_git(Arc::new(NullSink)).await });
        let t2 = tokio::spawn(async move { b.probe_git(Arc::new(NullSink)).await });
        t1.await.unwrap();
        t2.await.unwrap();
        let lines: Vec<String> = std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        assert_eq!(lines, ["start", "end", "start", "end"]);
    }
}
