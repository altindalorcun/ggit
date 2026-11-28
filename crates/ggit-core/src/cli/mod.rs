//! Runner for the user's `git` CLI (ADR-0002). Never goes through a shell.

mod log;

pub use log::{CommandLogEntry, CommandSink};

use crate::error::GitError;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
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

pub struct GitCli {
    git: PathBuf,
    sink: Arc<dyn CommandSink>,
}

impl GitCli {
    pub fn discover(sink: Arc<dyn CommandSink>) -> Result<GitCli, GitError> {
        let git = which::which("git").map_err(|_| GitError::NotFound)?;
        Ok(GitCli::with_path(git, sink))
    }

    pub fn with_path(git: PathBuf, sink: Arc<dyn CommandSink>) -> GitCli {
        GitCli { git, sink }
    }

    pub async fn version(&self) -> Result<GitVersion, GitError> {
        let cwd = std::env::current_dir().map_err(|e| GitError::Io(e.to_string()))?;
        let out = self.run_checked(&cwd, &["--version"]).await?;
        parse_git_version(&out.stdout)
            .ok_or_else(|| GitError::Io(format!("unparseable git version: {}", out.stdout.trim())))
    }

    /// Runs git; `Ok` for any exit code once the process was spawned.
    pub async fn run(&self, cwd: &Path, args: &[&str]) -> Result<CommandOutput, GitError> {
        let started_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let start = Instant::now();
        // A missing working directory would otherwise surface as a misleading spawn error.
        let cwd_missing = !cwd.is_dir();
        let result = if cwd_missing {
            Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("working directory not found: {}", cwd.display()),
            ))
        } else {
            Command::new(&self.git)
                .args(args)
                .current_dir(cwd)
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
        };
        let duration_ms = start.elapsed().as_millis() as u64;

        let mut entry = CommandLogEntry {
            id: log::next_id(),
            cwd: cwd.to_string_lossy().into_owned(),
            args: args.iter().map(|a| a.to_string()).collect(),
            started_at_ms,
            duration_ms,
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
        };

        match result {
            Ok(output) => {
                // `None` code means killed by signal; report as -1.
                let exit_code = output.status.code().unwrap_or(-1);
                let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
                let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
                entry.exit_code = Some(exit_code);
                entry.stdout = stdout.clone();
                entry.stderr = stderr.clone();
                self.sink.record(entry);
                Ok(CommandOutput {
                    exit_code,
                    stdout,
                    stderr,
                })
            }
            Err(e) => {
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
