//! Event names and payloads the backend emits to the UI. Keep the names in sync with
//! `src/ipc/events.ts`. Sessions produce payloads; only the helpers here touch Tauri.

use crate::askpass::{AskpassEvents, AskpassPrompt};
use ggit_core::cli::Progress;
use ggit_core::repo::RepoId;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use ts_rs::TS;

/// Command Log entries (`CommandLogEntry`).
pub const COMMAND_LOG_EVENT: &str = "command-log";

/// A repository session was invalidated (`RepoChanged`).
pub const REPO_CHANGED_EVENT: &str = "repo-changed";

/// A repository's filesystem watcher stopped working, or its folder disappeared
/// (`RepoWatchFailed`). Sent at most once per session.
pub const REPO_WATCH_FAILED_EVENT: &str = "repo-watch-failed";

/// git or ssh asks for a password, passphrase, username or host-key confirmation
/// (`AskpassPrompt`); answer with `answer_askpass`.
pub const ASKPASS_PROMPT_EVENT: &str = "askpass-prompt";

/// Progress of a running network operation (`OpProgress`), at most ten a second per
/// operation.
pub const OP_PROGRESS_EVENT: &str = "op-progress";

/// Payload of `repo-changed`, emitted after every `Sessions::invalidate`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepoChanged {
    pub repo_id: RepoId,
    /// Session generation after this invalidation; rises on every invalidation.
    /// Monotonic; compare with `<`, never `≠`; events may arrive out of order.
    #[ts(type = "number")]
    pub generation: u64,
    /// Graph generation after this invalidation; rises only when refs or config
    /// changed. Compare with `GraphPage.graphGeneration`. Monotonic; compare with `<`,
    /// never `≠`; events may arrive out of order.
    #[ts(type = "number")]
    pub graph_generation: u64,
    pub refs: bool,
    pub worktree: bool,
    pub config: bool,
}

/// Payload of `repo-watch-failed`: the UI no longer gets automatic updates for this
/// repository (manual refresh still works) and should say so.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepoWatchFailed {
    pub repo_id: RepoId,
    pub message: String,
}

/// Payload of `op-progress`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct OpProgress {
    /// The running plan, as `run_plan` / `run_detached_plan` got it.
    pub plan_id: String,
    /// `None` for a clone, which belongs to no open repository.
    pub repo_id: Option<RepoId>,
    pub progress: Progress,
}

/// Where sessions send their events. Plain Rust, so sessions stay testable without a
/// Tauri runtime; [`TauriEvents`] forwards to the UI.
pub trait SessionEvents: Send + Sync {
    fn repo_changed(&self, changed: &RepoChanged);
    fn repo_watch_failed(&self, failed: &RepoWatchFailed);
    /// Called inline from git's stderr reader: must not block.
    fn op_progress(&self, progress: &OpProgress);
}

/// Emits session events to every window. A closed window must not fail the caller, so
/// a failed emit is dropped.
pub struct TauriEvents {
    app: AppHandle,
}

impl TauriEvents {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl SessionEvents for TauriEvents {
    fn repo_changed(&self, changed: &RepoChanged) {
        let _ = self.app.emit(REPO_CHANGED_EVENT, changed);
    }

    fn repo_watch_failed(&self, failed: &RepoWatchFailed) {
        let _ = self.app.emit(REPO_WATCH_FAILED_EVENT, failed);
    }

    fn op_progress(&self, progress: &OpProgress) {
        let _ = self.app.emit(OP_PROGRESS_EVENT, progress);
    }
}

impl AskpassEvents for TauriEvents {
    fn askpass_prompt(&self, prompt: &AskpassPrompt) {
        let _ = self.app.emit(ASKPASS_PROMPT_EVENT, prompt);
    }
}

/// Test doubles shared by the session and ops tests.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    /// Records every event a session sends.
    #[derive(Default)]
    pub(crate) struct Recorder {
        pub changed: Mutex<Vec<RepoChanged>>,
        pub failed: Mutex<Vec<RepoWatchFailed>>,
        pub progress: Mutex<Vec<OpProgress>>,
    }

    impl Recorder {
        pub fn changed(&self) -> Vec<RepoChanged> {
            self.changed.lock().unwrap().clone()
        }

        pub fn failed(&self) -> Vec<RepoWatchFailed> {
            self.failed.lock().unwrap().clone()
        }

        pub fn progress(&self) -> Vec<OpProgress> {
            self.progress.lock().unwrap().clone()
        }
    }

    impl SessionEvents for Recorder {
        fn repo_changed(&self, changed: &RepoChanged) {
            self.changed.lock().unwrap().push(changed.clone());
        }

        fn repo_watch_failed(&self, failed: &RepoWatchFailed) {
            self.failed.lock().unwrap().push(failed.clone());
        }

        fn op_progress(&self, progress: &OpProgress) {
            self.progress.lock().unwrap().push(progress.clone());
        }
    }

    /// Polls `cond` every 20 ms for up to 5 s (generous: watcher latency plus the
    /// 150 ms debounce); panics with `what` if it never holds.
    pub(crate) async fn eventually(what: &str, cond: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !cond() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}
