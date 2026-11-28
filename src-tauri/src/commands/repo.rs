//! Repository commands: thin wrappers over [`crate::session::Sessions`].

use crate::events::{emit_repo_changed, RepoChanged};
use crate::session::{AppError, CommitRow, GraphPage, InvalidateScope};
use crate::state::AppState;
use ggit_core::diff::{CommitDetail, FileDiff};
use ggit_core::repo::{RefsSnapshot, RepoId, RepoSummary};
use tauri::{AppHandle, State};

#[tauri::command]
pub async fn open_repository(
    state: State<'_, AppState>,
    path: String,
) -> Result<RepoSummary, AppError> {
    state.sessions.open(path).await
}

#[tauri::command]
pub async fn close_repository(state: State<'_, AppState>, id: RepoId) -> Result<(), AppError> {
    state.sessions.close(&id);
    Ok(())
}

#[tauri::command]
pub async fn get_refs(state: State<'_, AppState>, id: RepoId) -> Result<RefsSnapshot, AppError> {
    state.sessions.refs(&id).await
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

#[tauri::command]
pub async fn find_commit_row(
    state: State<'_, AppState>,
    id: RepoId,
    commit_id: String,
) -> Result<CommitRow, AppError> {
    state.sessions.find_commit_row(&id, &commit_id).await
}

/// Full invalidation (manual refresh): re-opens the repository, drops its caches and
/// emits `repo-changed`. Resolves to the same `RepoChanged` payload.
#[tauri::command]
pub async fn refresh_repository(
    app: AppHandle,
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<RepoChanged, AppError> {
    let changed = state.sessions.invalidate(&id, InvalidateScope::ALL).await?;
    emit_repo_changed(&app, &changed);
    Ok(changed)
}
