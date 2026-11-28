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
#[ts(export)]
pub struct CommandLogEntry {
    #[ts(type = "number")]
    pub id: u64,
    pub cwd: String,
    pub args: Vec<String>,
    #[ts(type = "number")]
    pub started_at_ms: u64,
    #[ts(type = "number")]
    pub duration_ms: u64,
    /// `None` when the process could not be spawned or timed out.
    pub exit_code: Option<i32>,
    /// At most [`MAX_LOGGED_BYTES`] of the process output.
    pub stdout: String,
    pub stderr: String,
    /// Repository this command ran for, when known.
    pub repo_id: Option<String>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

/// Cap for each logged stdout/stderr copy.
pub const MAX_LOGGED_BYTES: usize = 64 * 1024;

/// Cuts `s` to at most `max` bytes on a char boundary; the flag says if it was cut.
pub(crate) fn truncate_for_log(mut s: String, max: usize) -> (String, bool) {
    if s.len() <= max {
        return (s, false);
    }
    let mut cut = max;
    while !s.is_char_boundary(cut) {
        cut -= 1;
    }
    s.truncate(cut);
    (s, true)
}

pub trait CommandSink: Send + Sync {
    fn record(&self, entry: CommandLogEntry);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_input_is_untouched() {
        assert_eq!(truncate_for_log("abc".into(), 3), ("abc".into(), false));
    }

    #[test]
    fn cut_walks_back_to_a_char_boundary() {
        // 3-byte chars: the 64 KiB cap (65536 = 3 * 21845 + 1) lands mid-char.
        let s = "€".repeat(30_000);
        let (cut, truncated) = truncate_for_log(s, MAX_LOGGED_BYTES);
        assert!(truncated);
        assert_eq!(cut.len(), 3 * 21_845);
        assert!(cut.chars().all(|c| c == '€'));
    }
}
