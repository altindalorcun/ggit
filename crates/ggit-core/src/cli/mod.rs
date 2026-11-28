//! Runner for the user's `git` CLI (ADR-0002). Never goes through a shell.

pub mod env;
mod log;

pub use log::{CommandLogEntry, CommandSink, MAX_LOGGED_BYTES};

use crate::error::GitError;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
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

/// Default wall-clock limit for one git invocation.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);

/// One git call: arguments (never a shell) and optional bytes piped to stdin.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GitInvocation {
    pub args: Vec<String>,
    pub stdin: Option<Vec<u8>>,
}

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
        let started_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let start = Instant::now();
        // A missing working directory would otherwise surface as a misleading spawn error.
        let cwd_missing = !cwd.is_dir();
        let result = if cwd_missing {
            Err(RunFailure::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("working directory not found: {}", cwd.display()),
            )))
        } else {
            self.spawn_and_wait(cwd, inv).await
        };
        let duration_ms = start.elapsed().as_millis() as u64;

        let mut entry = CommandLogEntry {
            id: log::next_id(),
            cwd: cwd.to_string_lossy().into_owned(),
            args: inv.args.clone(),
            started_at_ms,
            duration_ms,
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
            repo_id: repo_id.map(str::to_string),
            stdout_truncated: false,
            stderr_truncated: false,
        };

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
                self.sink.record(entry);
                Err(GitError::Timeout { after_ms })
            }
            Err(RunFailure::Io(e)) => {
                entry.stderr = e.to_string();
                self.sink.record(entry);
                if cwd_missing {
                    Err(GitError::Io(e.to_string()))
                } else {
                    Err(GitError::Spawn(e.to_string()))
                }
            }
        }
    }

    async fn spawn_and_wait(&self, cwd: &Path, inv: &GitInvocation) -> Result<Output, RunFailure> {
        let mut cmd = Command::new(&self.git);
        cmd.args(&inv.args)
            .current_dir(cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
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
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = cmd.spawn().map_err(RunFailure::Io)?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let input = inv.stdin.as_deref().unwrap_or_default();

        let work = async {
            let write = async {
                if let Some(mut stdin) = stdin {
                    // A child that exits without reading stdin yields a harmless broken pipe.
                    let _ = stdin.write_all(input).await;
                }
            };
            let (_, out, err, status) =
                tokio::join!(write, read_all(stdout), read_all(stderr), child.wait());
            (status, out, err)
        };
        match tokio::time::timeout(self.timeout, work).await {
            Ok((status, out, err)) => Ok((status.map_err(RunFailure::Io)?.code(), out, err)),
            Err(_) => {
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

/// Exit code (`None` when killed by a signal), stdout and stderr bytes.
type Output = (Option<i32>, Vec<u8>, Vec<u8>);

enum RunFailure {
    Io(std::io::Error),
    Timeout,
}

async fn read_all<R: tokio::io::AsyncRead + Unpin>(pipe: Option<R>) -> Vec<u8> {
    let mut buf = Vec::new();
    if let Some(mut p) = pipe {
        let _ = p.read_to_end(&mut buf).await;
    }
    buf
}
