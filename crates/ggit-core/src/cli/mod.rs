//! Runner for the user's `git` CLI (ADR-0002). Never goes through a shell.

pub mod env;
mod log;
mod stream;

pub use log::{
    log_line, redact_args, CommandLogEntry, CommandSink, INDEX_REFRESH_ARGS, MAX_LOGGED_BYTES,
};
pub use stream::{
    network_args, parse_progress, Progress, StreamOpts, DEFAULT_INACTIVITY, KILL_GRACE,
};
/// Cancels a [`GitCli::run_streaming`] call (re-exported so callers need no `tokio-util`).
pub use tokio_util::sync::CancellationToken;

use crate::error::GitError;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitVersion {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
    pub raw: String,
}

/// The oldest git ggit supports.
pub const MIN_GIT: (u32, u32, u32) = (2, 30, 0);

impl GitVersion {
    /// Whether this version is `min` (major, minor, patch) or newer.
    pub fn at_least(&self, min: (u32, u32, u32)) -> bool {
        (self.major, self.minor, self.patch) >= min
    }
}

/// Parses output like `git version 2.54.0 (Apple Git-157)` or `git version 2.39.5`.
pub fn parse_git_version(s: &str) -> Option<GitVersion> {
    let rest = s.trim().strip_prefix("git version ")?;
    let token = rest.split_whitespace().next()?;
    let mut parts = token.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    // Patch may carry a suffix such as `windows.1`; missing/non-numeric patch is 0.
    let patch = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    Some(GitVersion {
        major,
        minor,
        patch,
        raw: s.trim().to_string(),
    })
}

/// How long to keep reading pipes after git exited (detached grandchildren may hold them).
const PIPE_GRACE: Duration = Duration::from_millis(500);

/// Default wall-clock limit for one git invocation.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);

/// Variables never passed to a child: those that would point git at another
/// repository, index or object store than the one in its working directory, and the
/// global pathspec settings, which git refuses next to `--literal-pathspecs`.
pub const REPO_ENV_VARS: [&str; 10] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
];

/// One git call: arguments (never a shell) and optional bytes piped to stdin.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GitInvocation {
    pub args: Vec<String>,
    pub stdin: Option<Vec<u8>>,
}

/// Locale changes for a git child: variables to set and variables to remove.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct LocaleEnv {
    pub set: Vec<(&'static str, OsString)>,
    pub remove: Vec<&'static str>,
}

/// English messages (`LC_MESSAGES=C`, which `ops::classify_error` relies on) while
/// keeping the user's character handling. `LC_ALL` would override `LC_MESSAGES`, so
/// its value moves to `LC_CTYPE` and it is removed. `LANGUAGE` needs no change:
/// gettext ignores it when the message locale is `C`. Hooks and credential helpers
/// inherit this environment, so they too run with `LC_MESSAGES=C` and without
/// `LC_ALL`.
pub(crate) fn locale_overrides(lc_all: Option<&OsStr>) -> LocaleEnv {
    let mut env = LocaleEnv {
        set: vec![("LC_MESSAGES", OsString::from("C"))],
        remove: Vec::new(),
    };
    if let Some(lc_all) = lc_all {
        env.set.push(("LC_CTYPE", lc_all.to_os_string()));
        env.remove.push("LC_ALL");
    }
    env
}

#[derive(Clone)]
pub struct GitCli {
    git: PathBuf,
    /// `PATH` given to children (so hooks and credential helpers resolve); `None` inherits.
    path_env: Option<OsString>,
    sink: Arc<dyn CommandSink>,
    timeout: Duration,
}

impl GitCli {
    pub fn discover(sink: Arc<dyn CommandSink>) -> Result<GitCli, GitError> {
        let git = which::which("git").map_err(|_| GitError::NotFound)?;
        Ok(GitCli::with_path(git, sink))
    }

    /// Finds git on `path_env` and runs children with that same PATH.
    pub fn discover_in(path_env: &OsStr, sink: Arc<dyn CommandSink>) -> Result<GitCli, GitError> {
        let cwd = std::env::current_dir().map_err(|e| GitError::Io(e.to_string()))?;
        let git = which::which_in("git", Some(path_env), cwd).map_err(|_| GitError::NotFound)?;
        Ok(GitCli::with_env(git, path_env.to_os_string(), sink))
    }

    pub fn with_path(git: PathBuf, sink: Arc<dyn CommandSink>) -> GitCli {
        GitCli {
            git,
            path_env: None,
            sink,
            timeout: DEFAULT_TIMEOUT,
        }
    }

    pub fn with_env(git: PathBuf, path_env: OsString, sink: Arc<dyn CommandSink>) -> GitCli {
        GitCli {
            path_env: Some(path_env),
            ..GitCli::with_path(git, sink)
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> GitCli {
        self.timeout = timeout;
        self
    }

    /// Wall-clock limit applied to each invocation.
    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    pub async fn version(&self) -> Result<GitVersion, GitError> {
        let cwd = std::env::current_dir().map_err(|e| GitError::Io(e.to_string()))?;
        let out = self.run_checked(&cwd, &["--version"]).await?;
        parse_git_version(&out.stdout)
            .ok_or_else(|| GitError::Io(format!("unparseable git version: {}", out.stdout.trim())))
    }

    /// Runs git; `Ok` for any exit code once the process was spawned.
    pub async fn run(&self, cwd: &Path, args: &[&str]) -> Result<CommandOutput, GitError> {
        let inv = GitInvocation {
            args: args.iter().map(|a| a.to_string()).collect(),
            stdin: None,
        };
        self.run_invocation(cwd, &inv, None).await
    }

    /// Like [`run`](Self::run) with optional stdin and the repo the call belongs to
    /// (recorded in the Command Log). Exceeding the timeout kills the child.
    pub async fn run_invocation(
        &self,
        cwd: &Path,
        inv: &GitInvocation,
        repo_id: Option<&str>,
    ) -> Result<CommandOutput, GitError> {
        self.run_with(cwd, inv, repo_id, false).await
    }

    /// Like [`run_invocation`](Self::run_invocation) for a write to the repository whose
    /// working-tree root is `root`: git may only use a repository at `root` itself
    /// (`GIT_CEILING_DIRECTORIES` is `root`'s parent), never one enclosing it, e.g. after
    /// `root/.git` was deleted.
    pub async fn run_in_repo(
        &self,
        root: &Path,
        inv: &GitInvocation,
        repo_id: Option<&str>,
    ) -> Result<CommandOutput, GitError> {
        self.run_with(root, inv, repo_id, true).await
    }

    async fn run_with(
        &self,
        cwd: &Path,
        inv: &GitInvocation,
        repo_id: Option<&str>,
        confine: bool,
    ) -> Result<CommandOutput, GitError> {
        let started_at_ms = now_ms();
        let start = Instant::now();
        // A missing working directory would otherwise surface as a misleading spawn error.
        let cwd_missing = !cwd.is_dir();
        let result = if cwd_missing {
            Err(RunFailure::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("working directory not found: {}", cwd.display()),
            )))
        } else {
            self.spawn_and_wait(cwd, inv, confine).await
        };
        let duration_ms = start.elapsed().as_millis() as u64;

        let mut entry = log_entry(cwd, inv, repo_id, started_at_ms, duration_ms);

        match result {
            Ok((status_code, stdout, stderr)) => {
                // `None` code means killed by signal; report as -1.
                let exit_code = status_code.unwrap_or(-1);
                let stdout = String::from_utf8_lossy(&stdout).into_owned();
                let stderr = String::from_utf8_lossy(&stderr).into_owned();
                entry.exit_code = Some(exit_code);
                (entry.stdout, entry.stdout_truncated) =
                    log::truncate_for_log(stdout.clone(), MAX_LOGGED_BYTES);
                (entry.stderr, entry.stderr_truncated) =
                    log::truncate_for_log(stderr.clone(), MAX_LOGGED_BYTES);
                log::warn_if_failed(&entry);
                self.sink.record(entry);
                Ok(CommandOutput {
                    exit_code,
                    stdout,
                    stderr,
                })
            }
            Err(RunFailure::Timeout) => {
                let after_ms = self.timeout.as_millis() as u64;
                entry.stderr = format!("timed out after {after_ms} ms");
                log::warn_if_failed(&entry);
                self.sink.record(entry);
                Err(GitError::Timeout { after_ms })
            }
            Err(RunFailure::Io(e)) => {
                entry.stderr = e.to_string();
                log::warn_if_failed(&entry);
                self.sink.record(entry);
                if cwd_missing {
                    Err(GitError::Io(e.to_string()))
                } else {
                    Err(GitError::Spawn(e.to_string()))
                }
            }
        }
    }

    /// The child process for `inv`, with the sanitized environment and its own process
    /// group. `cwd` `None` inherits ggit's working directory. With `confine` (and a
    /// `cwd`), repository discovery stops at `cwd`.
    fn command(&self, cwd: Option<&Path>, inv: &GitInvocation, confine: bool) -> Command {
        let mut cmd = Command::new(&self.git);
        if let Some(cwd) = cwd {
            cmd.current_dir(cwd);
        }
        cmd.args(&inv.args)
            .env("GIT_TERMINAL_PROMPT", "0")
            // No editor ever opens: git skips it when the editor is `:` (on Windows
            // too), and merges take their prepared message without asking.
            .env("GIT_EDITOR", ":")
            .env("GIT_MERGE_AUTOEDIT", "no")
            .stdin(if inv.stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(path) = &self.path_env {
            cmd.env("PATH", path);
        }
        for key in REPO_ENV_VARS {
            cmd.env_remove(key);
        }
        if confine {
            // A root without a parent (`/`) has nothing above it to discover.
            if let Some(parent) = cwd.and_then(Path::parent) {
                cmd.env("GIT_CEILING_DIRECTORIES", parent);
            }
        }
        let locale = locale_overrides(std::env::var_os("LC_ALL").as_deref());
        for key in locale.remove {
            cmd.env_remove(key);
        }
        for (key, value) in locale.set {
            cmd.env(key, value);
        }
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
                                         // TODO(windows): job object, so a timeout also kills hooks and helpers.
        #[cfg(unix)]
        cmd.process_group(0); // own group, so a timeout can kill hooks and helpers too
        cmd
    }

    async fn spawn_and_wait(
        &self,
        cwd: &Path,
        inv: &GitInvocation,
        confine: bool,
    ) -> Result<Output, RunFailure> {
        let mut child = self
            .command(Some(cwd), inv, confine)
            .spawn()
            .map_err(RunFailure::Io)?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let (out_buf, mut out_task) = spawn_reader(child.stdout.take());
        let (err_buf, mut err_task) = spawn_reader(child.stderr.take());
        let input = inv.stdin.as_deref().unwrap_or_default();

        let work = async {
            let write = async {
                if let Some(mut stdin) = stdin {
                    // A child that exits without reading stdin yields a harmless broken pipe.
                    let _ = stdin.write_all(input).await;
                }
            };
            let (_, status) = tokio::join!(write, child.wait());
            let status = status.map_err(RunFailure::Io)?;
            // Detached grandchildren (e.g. `gc --auto`) may hold the pipes open; once git
            // itself has exited, give the readers a short grace and keep what they got.
            let _ = tokio::time::timeout(PIPE_GRACE, async {
                let _ = tokio::join!(&mut out_task, &mut err_task);
            })
            .await;
            Ok::<_, RunFailure>(status.code())
        };
        let result = tokio::time::timeout(self.timeout, work).await;
        out_task.abort();
        err_task.abort();
        match result {
            Ok(code) => {
                let take = |b: &Arc<Mutex<Vec<u8>>>| std::mem::take(&mut *lock(b));
                Ok((code?, take(&out_buf), take(&err_buf)))
            }
            Err(_) => {
                #[cfg(unix)]
                if let Some(pid) = pid {
                    signal_group(pid, libc::SIGKILL);
                }
                let _ = pid;
                let _ = child.kill().await;
                Err(RunFailure::Timeout)
            }
        }
    }

    /// Like [`run`](Self::run) but a non-zero exit becomes [`GitError::Failed`].
    pub async fn run_checked(&self, cwd: &Path, args: &[&str]) -> Result<CommandOutput, GitError> {
        let out = self.run(cwd, args).await?;
        if out.exit_code == 0 {
            Ok(out)
        } else {
            Err(GitError::Failed {
                exit_code: out.exit_code,
                stderr: out.stderr,
            })
        }
    }
}

/// Milliseconds since the Unix epoch (0 if the clock is before it).
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// A Command Log entry for `inv` with no exit code and no output yet. Every runner
/// builds its entry here, so passwords in URL arguments are masked ([`redact_args`])
/// for all of them.
fn log_entry(
    cwd: &Path,
    inv: &GitInvocation,
    repo_id: Option<&str>,
    started_at_ms: u64,
    duration_ms: u64,
) -> CommandLogEntry {
    CommandLogEntry {
        id: log::next_id(),
        cwd: cwd.to_string_lossy().into_owned(),
        args: redact_args(&inv.args),
        started_at_ms,
        duration_ms,
        exit_code: None,
        stdout: String::new(),
        stderr: String::new(),
        repo_id: repo_id.map(str::to_string),
        stdout_truncated: false,
        stderr_truncated: false,
    }
}

/// Sends `signal` to the process group git leads (see [`GitCli::command`]); `pid` is
/// git's pid, which is also the group id. `0` only checks that the group exists.
/// Returns whether the call succeeded.
#[cfg(unix)]
fn signal_group(pid: u32, signal: libc::c_int) -> bool {
    // SAFETY: killpg only signals the process group our child was spawned into.
    unsafe { libc::killpg(pid as libc::pid_t, signal) == 0 }
}

/// Exit code (`None` when killed by a signal), stdout and stderr bytes.
type Output = (Option<i32>, Vec<u8>, Vec<u8>);

enum RunFailure {
    Io(std::io::Error),
    Timeout,
}

fn lock(b: &Mutex<Vec<u8>>) -> std::sync::MutexGuard<'_, Vec<u8>> {
    b.lock().unwrap_or_else(|e| e.into_inner())
}

/// Reads a pipe into a shared buffer so partial output survives an aborted reader.
fn spawn_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    pipe: Option<R>,
) -> (Arc<Mutex<Vec<u8>>>, tokio::task::JoinHandle<()>) {
    let buf = Arc::new(Mutex::new(Vec::new()));
    let shared = buf.clone();
    let task = tokio::spawn(async move {
        let Some(mut p) = pipe else { return };
        let mut chunk = [0u8; 8192];
        while let Ok(n) = p.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            lock(&shared).extend_from_slice(&chunk[..n]);
        }
    });
    (buf, task)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NullSink;
    impl CommandSink for NullSink {
        fn record(&self, _entry: CommandLogEntry) {}
    }

    /// The environment changes `command` makes: `Some(value)` set, `None` removed.
    fn env_of(confine: bool) -> std::collections::HashMap<String, Option<String>> {
        let cli = GitCli::with_path(PathBuf::from("git"), Arc::new(NullSink));
        let root = std::env::temp_dir().join("repo");
        let cmd = cli.command(Some(&root), &GitInvocation::default(), confine);
        cmd.as_std()
            .get_envs()
            .map(|(k, v)| {
                let s = |o: &OsStr| o.to_string_lossy().into_owned();
                (s(k), v.map(s))
            })
            .collect()
    }

    #[test]
    fn children_never_inherit_repository_overrides() {
        for confine in [false, true] {
            let env = env_of(confine);
            for key in REPO_ENV_VARS {
                assert_eq!(env.get(key), Some(&None), "{key} must be removed");
            }
        }
    }

    #[test]
    fn no_editor_ever_opens() {
        for confine in [false, true] {
            let env = env_of(confine);
            assert_eq!(env.get("GIT_EDITOR"), Some(&Some(":".to_string())));
            assert_eq!(env.get("GIT_MERGE_AUTOEDIT"), Some(&Some("no".to_string())));
        }
    }

    #[test]
    fn repo_invocations_stop_discovery_at_the_root() {
        let root = std::env::temp_dir().join("repo");
        let parent = root.parent().unwrap().to_string_lossy().into_owned();
        assert_eq!(
            env_of(true).get("GIT_CEILING_DIRECTORIES"),
            Some(&Some(parent))
        );
        assert_eq!(env_of(false).get("GIT_CEILING_DIRECTORIES"), None);
    }

    #[tokio::test]
    async fn run_in_repo_does_not_find_an_enclosing_repository() {
        let outer = crate::testing::TestRepo::new();
        let inner = outer.path().join("inner");
        std::fs::create_dir(&inner).unwrap();
        let cli = GitCli::discover(Arc::new(NullSink)).unwrap();
        let inv = GitInvocation {
            args: vec!["rev-parse".into(), "--git-dir".into()],
            stdin: None,
        };
        let found = cli.run_invocation(&inner, &inv, None).await.unwrap();
        assert_eq!(found.exit_code, 0, "the plain runner discovers upward");
        let confined = cli.run_in_repo(&inner, &inv, None).await.unwrap();
        assert_ne!(confined.exit_code, 0, "{confined:?}");
        assert!(
            confined.stderr.contains("not a git repository"),
            "{confined:?}"
        );
    }

    #[test]
    fn locale_without_lc_all_only_sets_messages() {
        let env = locale_overrides(None);
        assert_eq!(env.set, vec![("LC_MESSAGES", OsString::from("C"))]);
        assert!(env.remove.is_empty());
    }

    #[test]
    fn lc_all_becomes_lc_ctype_and_is_removed() {
        let env = locale_overrides(Some(OsStr::new("tr_TR.UTF-8")));
        assert_eq!(
            env.set,
            vec![
                ("LC_MESSAGES", OsString::from("C")),
                ("LC_CTYPE", OsString::from("tr_TR.UTF-8")),
            ]
        );
        assert_eq!(env.remove, vec!["LC_ALL"]);
    }
}
