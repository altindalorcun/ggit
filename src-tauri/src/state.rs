use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli, GitVersion};
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Emitter};

/// Event name for Command Log entries; keep in sync with `COMMAND_LOG_EVENT` in
/// `src/ipc/events.ts`.
pub const COMMAND_LOG_EVENT: &str = "command-log";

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
        let _ = self.app.emit(COMMAND_LOG_EVENT, entry);
    }
}

/// A git executable that was found AND answered `--version`: the only state in
/// which git counts as available.
pub struct ReadyGit {
    #[allow(dead_code)] // consumed by repository commands in later phases
    pub cli: GitCli,
    pub version: GitVersion,
}

pub struct AppState {
    /// Filled by a background probe shortly after startup so window creation is
    /// never delayed. Unset while probing; `Some(None)` when git is missing or
    /// unusable (e.g. the macOS xcode-select shim without developer tools).
    git: OnceLock<Option<ReadyGit>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            git: OnceLock::new(),
        }
    }

    /// The ready git, or `None` while probing / when git is unusable.
    #[allow(dead_code)] // consumed by repository commands in later phases
    pub fn git(&self) -> Option<&ReadyGit> {
        self.git.get().and_then(Option::as_ref)
    }

    /// Version of the ready git, if known.
    pub fn git_version(&self) -> Option<&GitVersion> {
        self.git().map(|g| &g.version)
    }

    /// Finds git and runs `--version` once (so `app_info` never spawns git and
    /// pollutes the Command Log), then stores the outcome.
    pub async fn probe_git(&self, sink: Arc<dyn CommandSink>) {
        let ready = match GitCli::discover(sink) {
            Ok(cli) => cli
                .version()
                .await
                .ok()
                .map(|version| ReadyGit { cli, version }),
            Err(_) => None,
        };
        let _ = self.git.set(ready);
    }
}

pub fn command_sink(app: AppHandle) -> Arc<dyn CommandSink> {
    Arc::new(TauriSink::new(app))
}
