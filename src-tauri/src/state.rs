use crate::session::Sessions;
use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli, GitVersion};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::sync::{watch, OnceCell};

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

/// Git readiness as reported to the UI.
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/ipc/bindings/")]
pub enum GitStatus {
    Probing,
    Missing,
    Ready,
}

pub struct AppState {
    /// Filled by a background probe shortly after startup so window creation is
    /// never delayed. Uninitialized while probing; `Some(None)` when git is missing or
    /// unusable (e.g. the macOS xcode-select shim without developer tools).
    git: OnceCell<Option<ReadyGit>>,
    /// Flips to `true` once the probe has stored its outcome (lets commands await it).
    probed: watch::Sender<bool>,
    pub sessions: Sessions,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            git: OnceCell::new(),
            probed: watch::channel(false).0,
            sessions: Sessions::new(),
        }
    }

    /// The ready git, or `None` while probing / when git is unusable.
    #[allow(dead_code)] // consumed by write commands in later phases
    pub fn git(&self) -> Option<&ReadyGit> {
        self.git.get().and_then(Option::as_ref)
    }

    /// Version of the ready git, if known.
    pub fn git_version(&self) -> Option<&GitVersion> {
        self.git().map(|g| &g.version)
    }

    /// Whether the probe is still running, found no usable git, or found one.
    pub fn git_status(&self) -> GitStatus {
        match self.git.get() {
            None => GitStatus::Probing,
            Some(None) => GitStatus::Missing,
            Some(Some(_)) => GitStatus::Ready,
        }
    }

    /// Resolves once the startup probe has finished.
    #[allow(dead_code)] // consumed by write commands in later phases
    pub async fn wait_git_probed(&self) {
        let mut rx = self.probed.subscribe();
        let _ = rx.wait_for(|done| *done).await;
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
        self.probed.send_replace(true);
    }
}

pub fn command_sink(app: AppHandle) -> Arc<dyn CommandSink> {
    Arc::new(TauriSink::new(app))
}
