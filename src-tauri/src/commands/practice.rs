//! The Tutorial's Practice Repository: create, remove and read facts. It lives under
//! `<app data dir>/practice/`, not the OS temp dir, so it survives restarts.

use crate::session::AppError;
use crate::state::AppState;
use ggit_core::practice::{
    create_practice, practice_facts, remove_practice, PracticeFacts, PracticeRepository,
};
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

const GIT_READY_WAIT: Duration = Duration::from_secs(5);

fn practice_root(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("practice"))
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
pub async fn create_practice_repository(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<PracticeRepository, AppError> {
    let root = practice_root(&app)?;
    let git = state.git_for_write(GIT_READY_WAIT).await?;
    Ok(create_practice(&root, &git).await?)
}

#[tauri::command]
pub async fn remove_practice_repository(app: AppHandle, id: String) -> Result<(), AppError> {
    let root = practice_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || remove_practice(&root, &id))
        .await
        .map_err(|e| AppError::Internal(e.to_string()))?
        .map_err(AppError::from)
}

#[tauri::command]
pub async fn get_practice_facts(
    app: AppHandle,
    id: String,
    base: Option<String>,
    feature: Option<String>,
) -> Result<PracticeFacts, AppError> {
    let root = practice_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        practice_facts(&root, &id, base.as_deref(), feature.as_deref())
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
    .map_err(AppError::from)
}
