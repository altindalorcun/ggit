//! Event names and payloads the backend emits to the UI. Keep the names in sync with
//! `src/ipc/events.ts`. Sessions produce payloads; only the helpers here touch Tauri.

use ggit_core::repo::RepoId;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use ts_rs::TS;

/// Command Log entries (`CommandLogEntry`).
pub const COMMAND_LOG_EVENT: &str = "command-log";

/// A repository session was invalidated (`RepoChanged`).
pub const REPO_CHANGED_EVENT: &str = "repo-changed";

/// Payload of `repo-changed`, emitted after every `Sessions::invalidate`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepoChanged {
    pub repo_id: RepoId,
    /// The session generation after the invalidation.
    #[ts(type = "number")]
    pub generation: u64,
    pub refs: bool,
    pub worktree: bool,
    pub config: bool,
}

/// Tells the UI a repository changed. A closed window must not fail the caller, so a
/// failed emit is dropped.
pub fn emit_repo_changed(app: &AppHandle, changed: &RepoChanged) {
    let _ = app.emit(REPO_CHANGED_EVENT, changed);
}
