//! Command Log: every git invocation is reported to a [`CommandSink`].

use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use ts_rs::TS;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// Next process-wide unique log entry id.
pub(crate) fn next_id() -> u64 {
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

#[derive(Serialize, Clone, Debug, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct CommandLogEntry {
    #[ts(type = "number")]
    pub id: u64,
    pub cwd: String,
    pub args: Vec<String>,
    #[ts(type = "number")]
    pub started_at_ms: u64,
    #[ts(type = "number")]
    pub duration_ms: u64,
    /// `None` when the process could not be spawned.
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

pub trait CommandSink: Send + Sync {
    fn record(&self, entry: CommandLogEntry);
}
