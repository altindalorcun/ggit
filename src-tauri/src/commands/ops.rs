//! Working-copy queries and plan-based write commands: thin wrappers over
//! [`crate::session::Sessions`] (see `crate::ops` and `crate::netops`). The UI never
//! sends git arguments; it previews a backend-built plan and runs it by id.

use crate::netops::{DetachedResult, UrlCheck};
use crate::ops::{
    CheckoutTargetDto, ExecResult, HunkOp, OpPlanView, PathOp, RefNameCheck, RefNameKind, StashOp,
};
use crate::session::AppError;
use crate::state::AppState;
use ggit_core::conflict::{ConflictFile, OperationState};
use ggit_core::diff::{DiffSide, FileDiff};
use ggit_core::ops::{HunkChoice, MergetoolConfig, PullMode, Side};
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

#[tauri::command]
pub async fn plan_create_branch(
    state: State<'_, AppState>,
    id: RepoId,
    name: String,
    start: String,
    checkout: bool,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_create_branch(&id, name, start, checkout)
        .await
}

#[tauri::command]
pub async fn plan_checkout(
    state: State<'_, AppState>,
    id: RepoId,
    target: CheckoutTargetDto,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_checkout(&id, target).await
}

#[tauri::command]
pub async fn plan_rename_branch(
    state: State<'_, AppState>,
    id: RepoId,
    old: String,
    new: String,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_rename_branch(&id, old, new).await
}

#[tauri::command]
pub async fn plan_delete_branch(
    state: State<'_, AppState>,
    id: RepoId,
    name: String,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_delete_branch(&id, name).await
}

#[tauri::command]
pub async fn plan_create_tag(
    state: State<'_, AppState>,
    id: RepoId,
    name: String,
    target: String,
    message: Option<String>,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_create_tag(&id, name, target, message)
        .await
}

#[tauri::command]
pub async fn plan_delete_tag(
    state: State<'_, AppState>,
    id: RepoId,
    name: String,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_delete_tag(&id, name).await
}

#[tauri::command]
pub async fn plan_stash_push(
    state: State<'_, AppState>,
    id: RepoId,
    message: Option<String>,
    include_untracked: bool,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_stash_push(&id, message, include_untracked)
        .await
}

#[tauri::command]
pub async fn plan_stash_apply(
    state: State<'_, AppState>,
    id: RepoId,
    index: u32,
    expected_id: String,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_stash_op(&id, StashOp::Apply, index, expected_id)
        .await
}

#[tauri::command]
pub async fn plan_stash_pop(
    state: State<'_, AppState>,
    id: RepoId,
    index: u32,
    expected_id: String,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_stash_op(&id, StashOp::Pop, index, expected_id)
        .await
}

#[tauri::command]
pub async fn plan_stash_drop(
    state: State<'_, AppState>,
    id: RepoId,
    index: u32,
    expected_id: String,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_stash_op(&id, StashOp::Drop, index, expected_id)
        .await
}

#[tauri::command]
pub async fn plan_merge(
    state: State<'_, AppState>,
    id: RepoId,
    source: String,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_merge(&id, source).await
}

#[tauri::command]
pub async fn plan_merge_abort(
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_merge_abort(&id).await
}

/// Validity and existence of a branch or tag name; a cheap read.
#[tauri::command]
pub async fn check_ref_name(
    state: State<'_, AppState>,
    id: RepoId,
    kind: RefNameKind,
    name: String,
) -> Result<RefNameCheck, AppError> {
    state.sessions.check_ref_name(&id, kind, name).await
}

/// The only way to execute a write: runs a plan the backend issued, once.
#[tauri::command]
pub async fn run_plan(
    state: State<'_, AppState>,
    id: RepoId,
    plan_id: String,
) -> Result<ExecResult, AppError> {
    let cli = state.git_for_write(GIT_READY_WAIT).await?;
    state
        .sessions
        .run_plan(&id, &plan_id, &cli, state.askpass())
        .await
}

#[tauri::command]
pub async fn plan_fetch_all(
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_fetch_all(&id).await
}

#[tauri::command]
pub async fn plan_pull(
    state: State<'_, AppState>,
    id: RepoId,
    mode: PullMode,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_pull(&id, mode).await
}

#[tauri::command]
pub async fn plan_remember_pull(
    state: State<'_, AppState>,
    id: RepoId,
    rebase: bool,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_remember_pull(&id, rebase).await
}

#[tauri::command]
pub async fn plan_push(
    state: State<'_, AppState>,
    id: RepoId,
    remote: Option<String>,
    force_with_lease: bool,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_push(&id, remote, force_with_lease)
        .await
}

#[tauri::command]
pub async fn plan_add_remote(
    state: State<'_, AppState>,
    id: RepoId,
    name: String,
    url: String,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_add_remote(&id, name, url).await
}

#[tauri::command]
pub async fn plan_remove_remote(
    state: State<'_, AppState>,
    id: RepoId,
    name: String,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_remove_remote(&id, name).await
}

#[tauri::command]
pub async fn plan_rebase_abort(
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_rebase_abort(&id).await
}

/// One conflicted file: stages, kind, working-tree blob id and text.
#[tauri::command]
pub async fn get_conflict(
    state: State<'_, AppState>,
    id: RepoId,
    path: String,
) -> Result<ConflictFile, AppError> {
    state.sessions.conflict(&id, path).await
}

/// The operation that stopped on conflicts and the labels of its sides.
#[tauri::command]
pub async fn get_operation_state(
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<OperationState, AppError> {
    state.sessions.operation_state(&id).await
}

#[tauri::command]
pub async fn plan_take_side(
    state: State<'_, AppState>,
    id: RepoId,
    paths: Vec<String>,
    side: Side,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_take_side(&id, paths, side).await
}

#[tauri::command]
pub async fn plan_mark_resolved(
    state: State<'_, AppState>,
    id: RepoId,
    paths: Vec<String>,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_mark_resolved(&id, paths).await
}

#[tauri::command]
pub async fn plan_resolve_hunks(
    state: State<'_, AppState>,
    id: RepoId,
    path: String,
    choices: Vec<HunkChoice>,
    expected: Option<String>,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_resolve_hunks(&id, path, choices, expected)
        .await
}

#[tauri::command]
pub async fn plan_resolve_text(
    state: State<'_, AppState>,
    id: RepoId,
    path: String,
    text: String,
    expected: Option<String>,
) -> Result<OpPlanView, AppError> {
    state
        .sessions
        .plan_resolve_text(&id, path, text, expected)
        .await
}

#[tauri::command]
pub async fn plan_rebase_continue(
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_rebase_continue(&id).await
}

/// The external mergetool git would start (`merge.guitool`, else `merge.tool`).
#[tauri::command]
pub async fn get_mergetool_config(
    state: State<'_, AppState>,
    id: RepoId,
) -> Result<MergetoolConfig, AppError> {
    state.sessions.mergetool_config(&id).await
}

/// Plans opening a conflicted file in the external mergetool (`tool`: the one picked in
/// Settings, validated by the core, else git's configured one); `run_plan` runs it
/// streamed and cancellable.
#[tauri::command]
pub async fn plan_mergetool(
    state: State<'_, AppState>,
    id: RepoId,
    path: String,
    tool: Option<String>,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_mergetool(&id, path, tool).await
}

/// Whether a URL may be used for a remote or a clone; a cheap read.
#[tauri::command]
pub fn check_url(url: String) -> UrlCheck {
    crate::netops::check_url(&url)
}

#[tauri::command]
pub async fn plan_clone(
    state: State<'_, AppState>,
    url: String,
    dest: String,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_clone(url, dest).await
}

#[tauri::command]
pub async fn plan_init(state: State<'_, AppState>, dir: String) -> Result<OpPlanView, AppError> {
    state.sessions.plan_init(dir).await
}

/// Runs a clone, init or identity plan, once; resolves to the new repository's path
/// (`null` for the identity).
#[tauri::command]
pub async fn run_detached_plan(
    state: State<'_, AppState>,
    plan_id: String,
) -> Result<DetachedResult, AppError> {
    let cli = state.git_for_write(GIT_READY_WAIT).await?;
    state
        .sessions
        .run_detached_plan(&plan_id, &cli, state.askpass())
        .await
}

/// Stops a running streamed operation (network or mergetool); returns at once (its run
/// rejects with `cancelled`).
#[tauri::command]
pub fn cancel_plan(state: State<'_, AppState>, plan_id: String) {
    state.sessions.cancel_plan(&plan_id, state.askpass());
}
