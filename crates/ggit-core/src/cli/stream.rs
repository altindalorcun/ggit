//! Streaming runner for long, network-bound git calls (fetch, pull, push, clone):
//! progress parsed from stderr as it arrives, cancellation, and an inactivity timeout
//! in place of the wall-clock one. Every Phase 4 network operation runs through
//! [`GitCli::run_streaming`].

use super::{
    log, log_entry, now_ms, CommandOutput, GitCli, GitInvocation, MAX_LOGGED_BYTES, PIPE_GRACE,
};
use crate::error::GitError;
use serde::Serialize;
use std::ffi::OsString;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Child;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use ts_rs::TS;

/// How long a network invocation may go without output before it is stopped.
pub const DEFAULT_INACTIVITY: Duration = Duration::from_secs(5 * 60);

/// After SIGTERM, how long the process group gets to exit before SIGKILL.
pub const KILL_GRACE: Duration = Duration::from_secs(2);

/// How often the runner looks at [`StreamOpts::paused`] and the inactivity clock.
const CLOCK_TICK: Duration = Duration::from_millis(100);

/// How often a terminating process group is checked for survivors.
#[cfg(unix)]
const GROUP_POLL: Duration = Duration::from_millis(20);

/// After SIGKILL, how long to wait for the group to be reaped.
#[cfg(unix)]
const REAP_WAIT: Duration = Duration::from_millis(500);

/// The config flag every network invocation carries: no `ext::` transport, whatever the
/// user's configuration says.
const PROTOCOL_EXT_NEVER: [&str; 2] = ["-c", "protocol.ext.allow=never"];

/// Erase-to-end-of-line, which git's sideband appends to `remote:` lines.
const ERASE_EOL: &str = "\x1b[K";

/// `args` with `-c protocol.ext.allow=never` in front. Every Phase 4 builder for a
/// network invocation (fetch, pull, push, clone, ls-remote) builds its args with this.
pub fn network_args<I, S>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    PROTOCOL_EXT_NEVER
        .iter()
        .map(|a| a.to_string())
        .chain(args.into_iter().map(Into::into))
        .collect()
}

/// One progress update from git's stderr.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[ts(export)]
pub struct Progress {
    /// What git is doing, e.g. `Receiving objects`; empty for a free-form `remote:`
    /// message.
    pub phase: String,
    /// 0–100, when the line carries a percentage.
    pub percent: Option<u8>,
    /// The whole line as git printed it, without terminal control sequences.
    pub text: String,
}

/// Parses one stderr line (already split on `\r` and `\n`) into a progress update:
/// `<phase>: <pct>% (<n>/<m>)…`, the same behind `remote: `, `remote: <phase>: <n>`
/// and any other `remote:` message. Anything else is `None` (it still reaches the
/// Command Log).
pub fn parse_progress(line: &str) -> Option<Progress> {
    let text = clean(line);
    let (remote, body) = match text.strip_prefix("remote:") {
        Some(rest) => (true, rest.trim_start()),
        None => (false, text.as_str()),
    };
    if let Some((phase, rest)) = body.split_once(": ").filter(|(p, _)| is_phase(p)) {
        let rest = rest.trim_start();
        if let Some(percent) = leading_percent(rest) {
            return Some(Progress {
                phase: phase.to_string(),
                percent: Some(percent),
                text,
            });
        }
        if remote && rest.starts_with(|c: char| c.is_ascii_digit()) {
            return Some(Progress {
                phase: phase.to_string(),
                percent: None,
                text,
            });
        }
    }
    (remote && !body.is_empty()).then(|| Progress {
        phase: String::new(),
        percent: None,
        text,
    })
}

/// A segment without sideband control sequences and trailing padding.
fn clean(segment: &str) -> String {
    segment.replace(ERASE_EOL, "").trim_end().to_string()
}

/// A phase name: words of letters, spaces and dashes (`Receiving objects`).
fn is_phase(s: &str) -> bool {
    s.starts_with(|c: char| c.is_alphabetic())
        && s.chars().all(|c| c.is_alphabetic() || c == ' ' || c == '-')
}

/// `45` from `45% (450/1000), …`, clamped to 100.
fn leading_percent(s: &str) -> Option<u8> {
    let digits = s.len() - s.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    if digits == 0 || !s[digits..].starts_with('%') {
        return None;
    }
    let value: u32 = s[..digits].parse().ok()?;
    Some(value.min(100) as u8)
}

/// stderr as the Command Log and callers see it: of each run of `\r`-separated
/// updates only the last is kept, and sideband control sequences are removed.
fn collapse_progress(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_LOGGED_BYTES));
    for line in raw.split_inclusive('\n') {
        let (body, newline) = match line.strip_suffix('\n') {
            Some(body) => (body, true),
            None => (line, false),
        };
        let last = body
            .split('\r')
            .map(clean)
            .rfind(|s| !s.is_empty())
            .unwrap_or_default();
        out.push_str(&last);
        if newline {
            out.push('\n');
        }
    }
    out
}

/// Cuts stderr into `\r`/`\n`-terminated segments as bytes arrive and reports the ones
/// that parse as progress, in order.
#[derive(Default)]
struct ProgressSplitter {
    pending: Vec<u8>,
}

impl ProgressSplitter {
    fn push(&mut self, bytes: &[u8], on_progress: &mut impl FnMut(Progress)) {
        for &b in bytes {
            if b == b'\r' || b == b'\n' {
                self.flush(on_progress);
            } else {
                self.pending.push(b);
            }
        }
    }

    fn flush(&mut self, on_progress: &mut impl FnMut(Progress)) {
        if !self.pending.is_empty() {
            if let Some(p) = parse_progress(&String::from_utf8_lossy(&self.pending)) {
                on_progress(p);
            }
            self.pending.clear();
        }
    }
}

/// Options for [`GitCli::run_streaming`].
#[derive(Clone)]
pub struct StreamOpts {
    /// Stop git after this long without a byte on stdout or stderr, counting only
    /// time while [`paused`](Self::paused) is false. Default [`DEFAULT_INACTIVITY`].
    pub inactivity: Duration,
    /// Cancelling stops git (SIGTERM to its process group, SIGKILL after
    /// [`KILL_GRACE`]) and the call returns [`GitError::Cancelled`].
    pub cancel: CancellationToken,
    /// Extra environment for the child, applied after the sanitized environment (so it
    /// may override it). Values are never written to the Command Log.
    pub env: Vec<(OsString, OsString)>,
    /// While true (e.g. an askpass prompt is open), the inactivity clock stands still;
    /// when it turns false the clock restarts from that moment.
    pub paused: Arc<AtomicBool>,
    /// The repository the call belongs to, recorded in the Command Log.
    pub repo_id: Option<String>,
}

impl Default for StreamOpts {
    fn default() -> StreamOpts {
        StreamOpts {
            inactivity: DEFAULT_INACTIVITY,
            cancel: CancellationToken::new(),
            env: Vec::new(),
            paused: Arc::new(AtomicBool::new(false)),
            repo_id: None,
        }
    }
}

/// How a streamed child ended.
enum Ending {
    /// git exited by itself; `None` when a signal killed it.
    Exited(Option<i32>),
    Cancelled,
    Inactive,
}

struct Streamed {
    ending: Ending,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

impl GitCli {
    /// Runs a long, network-bound git invocation and reports progress as it arrives.
    ///
    /// - `cwd` `Some(root)` confines repository discovery to `root` exactly like
    ///   [`run_in_repo`](Self::run_in_repo); `None` (clone, init) inherits ggit's
    ///   working directory and sets no ceiling. Either way repository env vars are
    ///   stripped, `LC_MESSAGES=C` and `GIT_TERMINAL_PROMPT=0` are set, then
    ///   [`StreamOpts::env`] is applied.
    /// - `on_progress` gets each stderr line that [`parse_progress`] recognizes, in
    ///   stderr order. It runs inline in the read loop, so it must not block (hand the
    ///   update off, e.g. emit an event or send on a channel). Add `--progress` to the
    ///   args: git prints none to a pipe otherwise.
    /// - No wall-clock limit; [`StreamOpts::inactivity`] applies instead
    ///   ([`GitError::Timeout`]). Cancelling [`StreamOpts::cancel`] gives
    ///   [`GitError::Cancelled`]. Both stop git's whole process group.
    /// - `Ok` for any exit code. stdout is returned as is; stderr with each `\r` run of
    ///   progress collapsed to its last update.
    /// - One Command Log entry is written at the end: full args, exit code (none when
    ///   stopped) and the truncated output, including what git wrote before a stop. Environment values are never logged.
    pub async fn run_streaming(
        &self,
        cwd: Option<&Path>,
        inv: &GitInvocation,
        opts: StreamOpts,
        mut on_progress: impl FnMut(Progress) + Send,
    ) -> Result<CommandOutput, GitError> {
        let started_at_ms = now_ms();
        let start = std::time::Instant::now();
        let cwd_missing = cwd.is_some_and(|c| !c.is_dir());
        let result = if let Some(c) = cwd.filter(|_| cwd_missing) {
            Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("working directory not found: {}", c.display()),
            ))
        } else if opts.cancel.is_cancelled() {
            Ok(Streamed {
                ending: Ending::Cancelled,
                stdout: Vec::new(),
                stderr: Vec::new(),
            })
        } else {
            self.stream(cwd, inv, &opts, &mut on_progress).await
        };
        let logged_cwd = match cwd {
            Some(c) => c.to_path_buf(),
            None => std::env::current_dir().unwrap_or_default(),
        };
        let mut entry = log_entry(
            &logged_cwd,
            inv,
            opts.repo_id.as_deref(),
            started_at_ms,
            start.elapsed().as_millis() as u64,
        );

        let streamed = match result {
            Ok(streamed) => streamed,
            Err(e) => {
                entry.stderr = e.to_string();
                log::warn_if_failed(&entry);
                self.sink.record(entry);
                return Err(if cwd_missing {
                    GitError::Io(e.to_string())
                } else {
                    GitError::Spawn(e.to_string())
                });
            }
        };
        let stdout = String::from_utf8_lossy(&streamed.stdout).into_owned();
        let stderr = collapse_progress(&String::from_utf8_lossy(&streamed.stderr));
        (entry.stdout, entry.stdout_truncated) =
            log::truncate_for_log(stdout.clone(), MAX_LOGGED_BYTES);
        (entry.stderr, entry.stderr_truncated) =
            log::truncate_for_log(stderr.clone(), MAX_LOGGED_BYTES);
        let stopped = |entry: &mut log::CommandLogEntry, note: String| {
            if !entry.stderr.is_empty() && !entry.stderr.ends_with('\n') {
                entry.stderr.push('\n');
            }
            entry.stderr.push_str(&note);
        };
        match streamed.ending {
            Ending::Exited(code) => {
                // `None` code means killed by signal; report as -1.
                let exit_code = code.unwrap_or(-1);
                entry.exit_code = Some(exit_code);
                log::warn_if_failed(&entry);
                self.sink.record(entry);
                Ok(CommandOutput {
                    exit_code,
                    stdout,
                    stderr,
                })
            }
            Ending::Cancelled => {
                stopped(&mut entry, "cancelled".into());
                log::warn_if_failed(&entry);
                self.sink.record(entry);
                Err(GitError::Cancelled)
            }
            Ending::Inactive => {
                let after_ms = opts.inactivity.as_millis() as u64;
                stopped(&mut entry, format!("no output for {after_ms} ms; stopped"));
                log::warn_if_failed(&entry);
                self.sink.record(entry);
                Err(GitError::Timeout { after_ms })
            }
        }
    }

    /// Spawns git and pumps its pipes until it exits, is cancelled or goes quiet.
    async fn stream(
        &self,
        cwd: Option<&Path>,
        inv: &GitInvocation,
        opts: &StreamOpts,
        on_progress: &mut (impl FnMut(Progress) + Send),
    ) -> std::io::Result<Streamed> {
        let mut cmd = self.command(cwd, inv, cwd.is_some());
        for (key, value) in &opts.env {
            cmd.env(key, value);
        }
        let mut child = cmd.spawn()?;
        let pid = child.id();
        let mut guard = GroupGuard { pid };
        let writer = child.stdin.take().map(|mut stdin| {
            let input = inv.stdin.clone().unwrap_or_default();
            // A child that exits without reading stdin yields a harmless broken pipe.
            tokio::spawn(async move {
                let _ = stdin.write_all(&input).await;
            })
        });
        let mut stdout = child.stdout.take();
        let mut stderr = child.stderr.take();
        let (mut out_buf, mut err_buf) = (Vec::new(), Vec::new());
        let (mut out_chunk, mut err_chunk) = ([0u8; 8192], [0u8; 8192]);
        let mut splitter = ProgressSplitter::default();

        let mut last_activity = Instant::now();
        let mut was_paused = false;
        let mut exit: Option<Option<i32>> = None;
        let mut grace_until: Option<Instant> = None;

        let ending = loop {
            let now = Instant::now();
            if let Some(code) = exit {
                // git exited; detached grandchildren (e.g. `gc --auto`) may hold the
                // pipes open, so read on only for a short grace.
                if (stdout.is_none() && stderr.is_none()) || grace_until.is_some_and(|g| now >= g) {
                    break Ending::Exited(code);
                }
            }
            let paused = opts.paused.load(Ordering::SeqCst);
            if paused {
                was_paused = true;
            } else if was_paused {
                was_paused = false;
                last_activity = now;
            }
            if exit.is_none() && !paused && now >= last_activity + opts.inactivity {
                break Ending::Inactive;
            }
            let mut wake = now + CLOCK_TICK;
            if !paused {
                wake = wake.min(last_activity + opts.inactivity);
            }
            if let Some(g) = grace_until {
                wake = wake.min(g);
            }

            tokio::select! {
                biased;
                _ = opts.cancel.cancelled(), if exit.is_none() => break Ending::Cancelled,
                status = child.wait(), if exit.is_none() => {
                    exit = Some(status?.code());
                    grace_until = Some(Instant::now() + PIPE_GRACE);
                    // git is reaped: its pid (the group id) may be reused, so a dropped
                    // future must no longer signal that group.
                    guard.pid = None;
                }
                read = read_some(&mut stderr, &mut err_chunk) => match read {
                    Ok(n) if n > 0 => {
                        err_buf.extend_from_slice(&err_chunk[..n]);
                        splitter.push(&err_chunk[..n], on_progress);
                        // Stamped after the callback: its time is not git's silence.
                        last_activity = Instant::now();
                    }
                    _ => {
                        stderr = None;
                        splitter.flush(on_progress);
                    }
                },
                read = read_some(&mut stdout, &mut out_chunk) => match read {
                    Ok(n) if n > 0 => {
                        last_activity = Instant::now();
                        out_buf.extend_from_slice(&out_chunk[..n]);
                    }
                    _ => stdout = None,
                },
                _ = tokio::time::sleep_until(wake) => {}
            }
        };
        splitter.flush(on_progress);
        if let Some(writer) = writer {
            writer.abort();
        }
        if !matches!(ending, Ending::Exited(_)) {
            terminate(&mut child, pid).await;
            // Keep what git wrote before the stop that the loop had not read yet (the
            // cancel branch wins over ready pipes). The group is gone, so the pipes end
            // promptly; the bound covers anything outside the group holding them open.
            // Progress is not reported for this output any more.
            let _ = tokio::time::timeout(PIPE_GRACE, async {
                tokio::join!(
                    read_rest(&mut stdout, &mut out_buf),
                    read_rest(&mut stderr, &mut err_buf)
                )
            })
            .await;
        }
        // Stopped or not, the group is left alone from here (a normal exit keeps
        // detached grandchildren such as `gc --auto`, as `run_in_repo` does).
        guard.pid = None;
        Ok(Streamed {
            ending,
            stdout: out_buf,
            stderr: err_buf,
        })
    }
}

/// Reads from `pipe` while it is open; pends forever once it is closed (`None`).
async fn read_some<R: AsyncRead + Unpin>(
    pipe: &mut Option<R>,
    chunk: &mut [u8],
) -> std::io::Result<usize> {
    match pipe {
        Some(p) => p.read(chunk).await,
        None => std::future::pending().await,
    }
}

/// Appends everything left in `pipe` until EOF (bytes read before a cancellation of
/// this future stay in `buf`).
async fn read_rest<R: AsyncRead + Unpin>(pipe: &mut Option<R>, buf: &mut Vec<u8>) {
    if let Some(p) = pipe {
        let _ = p.read_to_end(buf).await;
    }
}

/// Stops git and everything it started: SIGTERM to the process group (git cleans up,
/// e.g. a partial clone), SIGKILL if anything is left after [`KILL_GRACE`].
async fn terminate(child: &mut Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        super::signal_group(pid, libc::SIGTERM);
        if !group_gone_within(child, pid, KILL_GRACE).await {
            super::signal_group(pid, libc::SIGKILL);
            group_gone_within(child, pid, REAP_WAIT).await;
        }
    }
    // TODO(windows): assign the child to a job object at spawn and terminate the job
    // here, so hooks, credential helpers and ssh die with git. Until then only git
    // itself is killed (below).
    let _ = pid;
    // Kills git if it is somehow still running, and reaps it either way.
    let _ = child.kill().await;
}

/// Whether the process group led by `pid` is empty within `limit`. Reaps git meanwhile,
/// so its zombie does not count as a survivor.
#[cfg(unix)]
async fn group_gone_within(child: &mut Child, pid: u32, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    loop {
        let _ = child.try_wait();
        if !group_alive(pid) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(GROUP_POLL).await;
    }
}

/// Whether any process of the group led by `pid` still exists (`EPERM` means one does).
#[cfg(unix)]
fn group_alive(pid: u32) -> bool {
    super::signal_group(pid, 0)
        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Kills git's process group if the streaming future is dropped mid-run (e.g. its task
/// was aborted); `kill_on_drop` alone would reach only git itself.
struct GroupGuard {
    pid: Option<u32>,
}

impl Drop for GroupGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            super::signal_group(pid, libc::SIGKILL);
        }
        // TODO(windows): terminate the job object (see `terminate`).
        #[cfg(not(unix))]
        let _ = self.pid;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NullSink;
    impl super::super::CommandSink for NullSink {
        fn record(&self, _entry: log::CommandLogEntry) {}
    }

    /// The shell spawns `run_streaming` on the runtime, so its future must be `Send`.
    #[test]
    fn run_streaming_future_is_send() {
        fn assert_send<T: Send>(_: &T) {}
        let cli = GitCli::with_path("git".into(), Arc::new(NullSink));
        let inv = GitInvocation::default();
        let fut = cli.run_streaming(None, &inv, StreamOpts::default(), |_| {});
        assert_send(&fut);
    }

    #[test]
    fn collapse_keeps_the_last_update_of_each_run() {
        let raw = "Cloning into 'x'...\n\
                   remote: A:  50% (1/2)   \x1b[K\rremote: A: 100% (2/2), done.\x1b[K\n\
                   B:  10% (1/10)\rB: 100% (10/10), done.\r\n\
                   fatal: boom\n\
                   C: 5%\r";
        assert_eq!(
            collapse_progress(raw),
            "Cloning into 'x'...\n\
             remote: A: 100% (2/2), done.\n\
             B: 100% (10/10), done.\n\
             fatal: boom\n\
             C: 5%"
        );
    }

    #[test]
    fn splitter_reports_segments_split_across_reads() {
        let mut seen = Vec::new();
        let mut s = ProgressSplitter::default();
        s.push(b"Receiving objects:  4", &mut |p| seen.push(p));
        assert!(seen.is_empty());
        s.push(b"5% (45/100)\rnoise\nResolving deltas:   1%", &mut |p| {
            seen.push(p)
        });
        s.flush(&mut |p| seen.push(p));
        let percents: Vec<_> = seen.iter().map(|p| p.percent).collect();
        assert_eq!(percents, vec![Some(45), Some(1)]);
    }
}
