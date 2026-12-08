//! The local diagnostics log: its path, the lines the app writes itself, and Help ›
//! Show Log File. The log holds metadata only (see the Phase 7 plan, ruling 6).

use crate::session::AppError;
use ggit_core::repo::RepoError;
use std::panic::PanicHookInfo;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// File name stem for the log target; the plugin adds `.log`.
pub const LOG_FILE_STEM: &str = "ggit";

/// The one start-up line: version, platform and the git probe result.
pub fn startup_line(version: &str, os: &str, arch: &str, git: Option<&str>) -> String {
    format!(
        "ggit {version} on {os}/{arch}; git: {}",
        git.unwrap_or("not found")
    )
}

/// `panic at <location>: <message>` from the hook's info.
pub fn panic_line(info: &PanicHookInfo<'_>) -> String {
    let location = info
        .location()
        .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
        .unwrap_or_else(|| "unknown location".into());
    let payload = info.payload();
    let message = payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "non-string panic payload".into());
    format!("panic at {location}: {message}")
}

/// Logs every panic, then lets the previous hook (the default message) run.
pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error!("{}", panic_line(info));
        previous(info);
    }));
}

/// What to reveal: the log file if it exists, else its directory.
fn reveal_target(dir: PathBuf) -> PathBuf {
    let file = dir.join(format!("{LOG_FILE_STEM}.log"));
    if file.exists() {
        file
    } else {
        dir
    }
}

/// Shows the log file (or its folder when nothing was written yet) in the file manager.
#[tauri::command]
pub fn reveal_log_file(app: AppHandle) -> Result<(), AppError> {
    let open_failed = |e: String| AppError::from(RepoError::OpenFailed(e));
    let dir = app
        .path()
        .app_log_dir()
        .map_err(|e| open_failed(e.to_string()))?;
    std::fs::create_dir_all(&dir).map_err(|e| open_failed(e.to_string()))?;
    tauri_plugin_opener::reveal_item_in_dir(reveal_target(dir))
        .map_err(|e| open_failed(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_line_names_version_platform_and_git() {
        assert_eq!(
            startup_line("0.1.0", "macos", "aarch64", Some("git version 2.40.1")),
            "ggit 0.1.0 on macos/aarch64; git: git version 2.40.1"
        );
        assert!(startup_line("0.1.0", "linux", "x86_64", None).ends_with("git: not found"));
    }

    #[test]
    fn reveal_target_prefers_the_file_then_the_directory() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(reveal_target(tmp.path().to_path_buf()), tmp.path());
        let file = tmp.path().join("ggit.log");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(reveal_target(tmp.path().to_path_buf()), file);
    }

    #[test]
    fn panic_hook_formats_location_and_message() {
        use std::sync::{Arc, Mutex};
        let seen = Arc::new(Mutex::new(String::new()));
        let sink = seen.clone();
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            *sink.lock().unwrap() = panic_line(info);
        }));
        let _ = std::panic::catch_unwind(|| panic!("boom {}", 7));
        std::panic::set_hook(previous);
        let line = seen.lock().unwrap().clone();
        assert!(line.starts_with("panic at "), "{line}");
        assert!(line.contains("diagnostics.rs"), "{line}");
        assert!(line.ends_with(": boom 7"), "{line}");
    }
}
