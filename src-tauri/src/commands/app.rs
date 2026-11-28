use crate::state::AppState;
use ggit_core::cli::GitVersion;
use serde::Serialize;
use tauri::State;
use ts_rs::TS;

#[derive(Serialize, Debug, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/ipc/bindings/")]
pub struct AppInfo {
    pub app_version: String,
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

pub fn build_app_info(git: Option<&GitVersion>, platform: &str) -> AppInfo {
    AppInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        git_version: git.map(|g| g.raw.clone()),
        platform: platform.to_string(),
    }
}

#[tauri::command]
pub async fn app_info(state: State<'_, AppState>) -> Result<AppInfo, ()> {
    let version = match &state.git {
        Some(git) => git.version().await.ok(),
        None => None,
    };
    Ok(build_app_info(version.as_ref(), platform()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ggit_core::cli::parse_git_version;

    #[test]
    fn app_info_without_git_has_null_version() {
        let info = build_app_info(None, "linux");
        assert_eq!(info.git_version, None);
        let v = serde_json::to_value(&info).unwrap();
        assert!(v["gitVersion"].is_null());
        assert_eq!(v["platform"], "linux");
    }

    #[test]
    fn app_info_with_git_carries_raw_string() {
        let git = parse_git_version("git version 2.39.5").unwrap();
        let info = build_app_info(Some(&git), "macos");
        assert_eq!(info.git_version.as_deref(), Some("git version 2.39.5"));
    }
}
