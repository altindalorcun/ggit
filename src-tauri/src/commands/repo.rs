//! Repository commands: thin wrappers over [`crate::session::Sessions`].

use crate::events::RepoChanged;
use crate::session::{AppError, CommitRow, GraphPage};
use crate::state::AppState;
use ggit_core::diff::{CommitDetail, FileDiff};
use ggit_core::repo::{BranchDivergence, RefsSnapshot, RepoId, RepoSummary};
use tauri::State;

/// Opens (or reuses) a session; a new one starts watching the repository.
#[tauri::command]
pub async fn open_repository(
    state: State<'_, AppState>,
    path: String,
) -> Result<RepoSummary, AppError> {
    state.sessions.open(path).await
}

/// Closes the session and stops its watcher; its running network operations and their
/// credential prompts are cancelled (`cancel_plan` for each).
#[tauri::command]
pub async fn close_repository(state: State<'_, AppState>, id: RepoId) -> Result<(), AppError> {
    state.sessions.close(&id);
    if let Some(askpass) = state.askpass() {
        askpass.cancel_repo(&id);
    }
    Ok(())
}

#[tauri::command]
pub async fn get_refs(state: State<'_, AppState>, id: RepoId) -> Result<RefsSnapshot, AppError> {
    state.sessions.refs(&id).await
}

/// Ahead/behind per local branch; slow on far-apart branches, so separate from refs.
#[tauri::command]
pub async fn get_branch_divergence(
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<Vec<BranchDivergence>, AppError> {
    state.sessions.branch_divergence(&id).await
}

#[tauri::command]
pub async fn get_graph_page(
    state: State<'_, AppState>,
    id: RepoId,
    start: u32,
    count: u32,
) -> Result<GraphPage, AppError> {
    state.sessions.graph_page(&id, start, count).await
}

#[tauri::command]
pub async fn get_commit_detail(
    state: State<'_, AppState>,
    id: RepoId,
    commit_id: String,
) -> Result<CommitDetail, AppError> {
    state.sessions.commit_detail(&id, commit_id).await
}

#[tauri::command]
pub async fn get_file_diff(
    state: State<'_, AppState>,
    id: RepoId,
    commit_id: String,
    path: String,
) -> Result<FileDiff, AppError> {
    state.sessions.file_diff(&id, commit_id, path).await
}

/// Commit detail of a stash, its untracked files (`-u`) included.
#[tauri::command]
pub async fn get_stash_detail(
    state: State<'_, AppState>,
    id: RepoId,
    stash_id: String,
) -> Result<CommitDetail, AppError> {
    state.sessions.stash_detail(&id, stash_id).await
}

#[tauri::command]
pub async fn get_stash_file_diff(
    state: State<'_, AppState>,
    id: RepoId,
    stash_id: String,
    path: String,
) -> Result<FileDiff, AppError> {
    state.sessions.stash_file_diff(&id, stash_id, path).await
}

#[tauri::command]
pub async fn find_commit_row(
    state: State<'_, AppState>,
    id: RepoId,
    commit_id: String,
) -> Result<CommitRow, AppError> {
    state.sessions.find_commit_row(&id, &commit_id).await
}

/// Full invalidation (manual refresh): re-opens the repository, drops its caches (the
/// graph always, see `Sessions::refresh`) and emits `repo-changed`. Resolves to the
/// same `RepoChanged` payload.
#[tauri::command]
pub async fn refresh_repository(
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<RepoChanged, AppError> {
    state.sessions.refresh(&id).await
}
