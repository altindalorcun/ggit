//! Working-copy queries and plan-based write commands: thin wrappers over
//! [`crate::session::Sessions`] (see `crate::ops`). The UI never sends git arguments;
//! it previews a backend-built plan and runs it by id.

use crate::ops::{ExecResult, HunkOp, OpPlanView, PathOp};
use crate::session::AppError;
use crate::state::AppState;
use ggit_core::diff::{DiffSide, FileDiff};
use ggit_core::repo::RepoId;
use ggit_core::status::WorkingStatus;
use std::time::Duration;
use tauri::State;

/// How long `run_plan` waits for a git probe that is still running.
const GIT_READY_WAIT: Duration = Duration::from_secs(5);

#[tauri::command]
pub async fn get_status(state: State<'_, AppState>, id: RepoId) -> Result<WorkingStatus, AppError> {
    let cli = state.git().map(|g| g.cli);
    state.sessions.status(&id, cli).await
}

#[tauri::command]
pub async fn get_worktree_diff(
    state: State<'_, AppState>,
    id: RepoId,
    path: String,
    side: DiffSide,
) -> Result<FileDiff, AppError> {
    state.sessions.worktree_diff(&id, path, side).await
}

#[tauri::command]
pub async fn plan_stage(
    state: State<'_, AppState>,
    id: RepoId,
    paths: Vec<String>,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_paths(&id, PathOp::Stage, paths).await
}

#[tauri::command]
pub async fn plan_unstage(
    state: State<'_, AppState>,
    id: RepoId,
    paths: Vec<String>,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_paths(&id, PathOp::Unstage, paths).await
}

#[tauri::command]
pub async fn plan_discard(
    state: State<'_, AppState>,
    id: RepoId,
    paths: Vec<String>,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_paths(&id, PathOp::Discard, paths).await
}

#[tauri::command]
pub async fn plan_stage_hunk(
    state: State<'_, AppState>,
    id: RepoId,
    path: String,
    side: DiffSide,
    hunk_index: u32,
    expected_header: String,
) -> Result<OpPlanView, AppError> {
    let op = HunkOp::Stage(side);
    state
        .sessions
        .plan_hunk(&id, op, path, hunk_index as usize, expected_header)
        .await
}

#[tauri::command]
pub async fn plan_unstage_hunk(
    state: State<'_, AppState>,
    id: RepoId,
    path: String,
    hunk_index: u32,
    expected_header: String,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_hunk(
            &id,
            HunkOp::Unstage,
            path,
            hunk_index as usize,
            expected_header,
        )
        .await
}

#[tauri::command]
pub async fn plan_discard_hunk(
    state: State<'_, AppState>,
    id: RepoId,
    path: String,
    hunk_index: u32,
    expected_header: String,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_hunk(
            &id,
            HunkOp::Discard,
            path,
            hunk_index as usize,
            expected_header,
        )
        .await
}

#[tauri::command]
pub async fn plan_commit(
    state: State<'_, AppState>,
    id: RepoId,
    message: String,
    amend: bool,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_commit(&id, message, amend).await
}

/// The only way to execute a write: runs a plan the backend issued, once.
#[tauri::command]
pub async fn run_plan(
    state: State<'_, AppState>,
    id: RepoId,
    plan_id: String,
) -> Result<ExecResult, AppError> {
    let cli = state.git_for_write(GIT_READY_WAIT).await?;
    state.sessions.run_plan(&id, &plan_id, &cli).await
}
