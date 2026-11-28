use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli};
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
    pub git: Option<GitCli>,
}

impl AppState {
    pub fn new(app: AppHandle) -> Self {
        let sink: Arc<dyn CommandSink> = Arc::new(TauriSink::new(app));
        Self {
            git: GitCli::discover(sink).ok(),
        }
    }
}
