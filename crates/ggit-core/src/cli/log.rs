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

/// `args` as the Command Log shows them: in every `scheme://user:password@host…` the
/// password becomes `***` (`https://u:***@host/r.git`). `user@host` stays as it is, and
/// so does everything else. The authority ends at the first `/`, `?` or `#` after
/// `://`, as in git's own URL parsing, so only text git would send as a password is
/// masked.
pub fn redact_args(args: &[String]) -> Vec<String> {
    args.iter().map(|a| redact_url_passwords(a)).collect()
}

fn redact_url_passwords(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len());
    let mut rest = arg;
    while let Some(at) = rest.find("://") {
        let (head, tail) = rest.split_at(at + 3);
        out.push_str(head);
        let end = tail.find(['/', '?', '#']).unwrap_or(tail.len());
        let authority = &tail[..end];
        match authority
            .rfind('@')
            .and_then(|user_end| Some((user_end, authority[..user_end].find(':')?)))
        {
            Some((user_end, colon)) => {
                out.push_str(&authority[..=colon]);
                out.push_str("***");
                out.push_str(&authority[user_end..]);
            }
            None => out.push_str(authority),
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// Arguments of the background index refresh. `update-index -q --refresh` exits 1 when
/// files really changed, which is a success for the caller, so [`log_line`] stays quiet.
pub const INDEX_REFRESH_ARGS: [&str; 3] = ["update-index", "-q", "--refresh"];

fn exit_is_expected(entry: &CommandLogEntry) -> bool {
    entry.exit_code == Some(1) && entry.args.iter().map(String::as_str).eq(INDEX_REFRESH_ARGS)
}

/// The diagnostics-log line for a finished invocation, or `None` when it exited 0 (or
/// with an exit code that is documented success for it, see [`INDEX_REFRESH_ARGS`]).
/// Metadata only: redacted args, exit code, duration and cwd, never stdout or stderr.
pub fn log_line(entry: &CommandLogEntry) -> Option<String> {
    if exit_is_expected(entry) {
        return None;
    }
    let outcome = match entry.exit_code {
        Some(0) => return None,
        Some(code) => format!("exited {code}"),
        None => "did not finish".to_string(),
    };
    Some(format!(
        "git {} {outcome} after {} ms in {}",
        redact_args(&entry.args).join(" "),
        entry.duration_ms,
        entry.cwd
    ))
}

/// Writes [`log_line`] to the diagnostics log (a warning) when the invocation failed.
pub(crate) fn warn_if_failed(entry: &CommandLogEntry) {
    if let Some(line) = log_line(entry) {
        ::log::warn!("{line}");
    }
}

pub trait CommandSink: Send + Sync {
    fn record(&self, entry: CommandLogEntry);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_passwords_are_masked() {
        let cases = [
            ("https://u:s3cret@host/r.git", "https://u:***@host/r.git"),
            ("https://u:s3c:ret@host:8443/r", "https://u:***@host:8443/r"),
            ("ssh://git:p@w@h/r", "ssh://git:***@h/r"),
            ("https://u:p@h", "https://u:***@h"),
            ("https://u:p@h?x=1", "https://u:***@h?x=1"),
            (
                "--x=https://u:p@h/a https://v:q@g/b",
                "--x=https://u:***@h/a https://v:***@g/b",
            ),
            ("https://user@host/r.git", "https://user@host/r.git"),
            ("https://host:8443/r.git", "https://host:8443/r.git"),
            ("https://host/a:b@c", "https://host/a:b@c"),
            ("git@host:r.git", "git@host:r.git"),
            ("/tmp/a b", "/tmp/a b"),
            ("://", "://"),
            ("", ""),
        ];
        for (arg, want) in cases {
            assert_eq!(redact_args(&[arg.to_string()]), [want.to_string()], "{arg}");
        }
    }

    fn entry(exit_code: Option<i32>, args: &[&str]) -> CommandLogEntry {
        CommandLogEntry {
            id: 1,
            cwd: "/work/repo".into(),
            args: args.iter().map(|a| a.to_string()).collect(),
            started_at_ms: 0,
            duration_ms: 42,
            exit_code,
            stdout: "OUT-BODY".into(),
            stderr: "ERR-BODY pw".into(),
            repo_id: None,
            stdout_truncated: false,
            stderr_truncated: false,
        }
    }

    #[test]
    fn log_line_is_none_for_success() {
        assert_eq!(log_line(&entry(Some(0), &["status"])), None);
    }

    #[test]
    fn log_line_has_redacted_metadata_only() {
        let line = log_line(&entry(
            Some(128),
            &["push", "https://user:pw@host/x.git", "main"],
        ))
        .unwrap();
        assert_eq!(
            line,
            "git push https://user:***@host/x.git main exited 128 after 42 ms in /work/repo"
        );
        assert!(!line.contains("pw"));
        assert!(!line.contains("OUT-BODY") && !line.contains("ERR-BODY"));
    }

    #[test]
    fn index_refresh_exit_1_is_expected_but_other_failures_are_logged() {
        assert_eq!(
            log_line(&entry(Some(1), &INDEX_REFRESH_ARGS)),
            None,
            "exit 1 only reports changed files"
        );
        assert!(log_line(&entry(Some(128), &INDEX_REFRESH_ARGS)).is_some());
        assert!(log_line(&entry(None, &INDEX_REFRESH_ARGS)).is_some());
        assert!(log_line(&entry(Some(1), &["update-index", "--refresh"])).is_some());
        assert!(log_line(&entry(Some(1), &["diff", "--quiet"])).is_some());
    }

    #[test]
    fn log_line_covers_runs_without_an_exit_code() {
        let line = log_line(&entry(None, &["fetch"])).unwrap();
        assert!(line.contains("did not finish"), "{line}");
    }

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
