use crate::ops::OpPlanView;
use crate::session::AppError;
use crate::state::{command_sink, AppState, GitStatus};
use ggit_core::cli::{CommandLogEntry, GitVersion};
use ggit_core::identity::{global_identity, Identity};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use ts_rs::TS;

#[derive(Serialize, Debug, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AppInfo {
    pub app_version: String,
    pub git_status: GitStatus,
    pub git_version: Option<String>,
    #[ts(type = "\"macos\" | \"linux\" | \"windows\"")]
    pub platform: String,
}

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn build_app_info(status: GitStatus, git: Option<&GitVersion>, platform: &str) -> AppInfo {
    AppInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        git_status: status,
        git_version: git.map(|g| g.raw.clone()),
        platform: platform.to_string(),
    }
}

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> AppInfo {
    build_app_info(state.git_status(), state.git_version().as_ref(), platform())
}

/// Runs the git probe again (e.g. after the user installed git) and reports the result.
#[tauri::command]
// Takes only an owned handle: async commands with borrowed args must return `Result`, and a
// `()` error would reject with null.
pub async fn reprobe_git(app: AppHandle) -> AppInfo {
    let state = app.state::<AppState>();
    state.probe_git(command_sink(app.clone())).await;
    build_app_info(state.git_status(), state.git_version().as_ref(), platform())
}

/// The global `user.name` / `user.email`, read from the config files (git is not run).
#[tauri::command]
pub async fn get_identity() -> Result<Identity, AppError> {
    crate::session::blocking(|| Ok(global_identity())).await
}

/// Plans `git config --global user.name|user.email`; run it with `run_detached_plan`.
#[tauri::command]
pub async fn plan_set_identity(
    state: State<'_, AppState>,
    name: String,
    email: String,
) -> Result<OpPlanView, AppError> {
    state.sessions.plan_set_identity(name, email).await
}

/// Answers an `askpass-prompt`: the typed text, or `None` to cancel. An answer for a
/// prompt that is no longer open (timed out, cancelled) is ignored.
#[tauri::command]
pub fn answer_askpass(state: State<'_, AppState>, request_id: String, answer: Option<String>) {
    if let Some(askpass) = state.askpass() {
        askpass.answer(&request_id, answer);
    }
    // Without a bridge the answer is dropped here; nothing else ever sees it.
}

/// Recent Command Log entries, oldest first, for entries emitted before the UI subscribed.
#[tauri::command]
pub fn command_log_backlog(state: State<'_, AppState>) -> Vec<CommandLogEntry> {
    state.backlog.snapshot()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ggit_core::cli::parse_git_version;

    #[test]
    fn app_info_without_git_has_null_version() {
        let info = build_app_info(GitStatus::Missing, None, "linux");
        assert_eq!(info.git_version, None);
        let v = serde_json::to_value(&info).unwrap();
        assert!(v["gitVersion"].is_null());
        assert_eq!(v["platform"], "linux");
        assert_eq!(v["gitStatus"], "missing");
    }

    #[test]
    fn app_info_while_probing_is_distinguishable() {
        let v = serde_json::to_value(build_app_info(GitStatus::Probing, None, "linux")).unwrap();
        assert_eq!(v["gitStatus"], "probing");
        assert!(v["gitVersion"].is_null());
    }

    #[test]
    fn app_info_with_git_carries_raw_string() {
        let git = parse_git_version("git version 2.39.5").unwrap();
        let info = build_app_info(GitStatus::Ready, Some(&git), "macos");
        assert_eq!(info.git_version.as_deref(), Some("git version 2.39.5"));
    }
}
