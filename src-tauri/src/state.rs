use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli, GitVersion};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

/// Forwards every Command Log entry to the UI as a `command-log` event.
pub struct TauriSink {
    app: AppHandle,
}

impl TauriSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl CommandSink for TauriSink {
    fn record(&self, entry: CommandLogEntry) {
        // A closed window must not break git operations; drop the event.
        let _ = self.app.emit("command-log", entry);
    }
}

pub struct AppState {
    /// `None` when git is not installed; the app still boots.
    #[allow(dead_code)] // consumed by repository commands in later tasks
    pub git: Option<GitCli>,
    /// Resolved once at startup so `app_info` does not spawn git (and
    /// pollute the Command Log) on every call.
    pub git_version: Option<GitVersion>,
}

impl AppState {
    pub fn new(app: AppHandle) -> Self {
        let sink: Arc<dyn CommandSink> = Arc::new(TauriSink::new(app));
        let git = GitCli::discover(sink).ok();
        let git_version = match &git {
            Some(g) => tauri::async_runtime::block_on(g.version()).ok(),
            None => None,
        };
        Self { git, git_version }
    }
}
