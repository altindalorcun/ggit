//! Test fixtures: real git repositories driven through the `git` CLI.
//! Compiled for tests and behind the `testing` feature only.

use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicI64, Ordering};
use tempfile::TempDir;

/// Writes an executable file (mode 755) at `path`. A child `sh` writes it, so this
/// process never holds a writable descriptor of it: on Linux, a parallel test forking
/// while one is open makes running the file fail with ETXTBSY ("Text file busy").
#[cfg(unix)]
pub fn write_executable(path: &Path, content: &str) {
    use std::io::Write;
    let mut sh = Command::new("sh")
        .args(["-c", "cat > \"$0\" && chmod 755 \"$0\""])
        .arg(path)
        .stdin(std::process::Stdio::piped())
        .spawn()
        .expect("spawn sh");
    let mut stdin = sh.stdin.take().expect("piped stdin");
    stdin.write_all(content.as_bytes()).expect("write script");
    drop(stdin);
    assert!(
        sh.wait().expect("wait for sh").success(),
        "writing {path:?} failed"
    );
}

/// 2020-01-01T00:00:00Z
const BASE_TIME: i64 = 1_577_836_800;

/// A temporary repository with deterministic, strictly increasing commit dates.
pub struct TestRepo {
    dir: TempDir,
    clock: AtomicI64,
    /// Empty file used as global git config so user config never leaks in.
    empty_config: tempfile::NamedTempFile,
}

impl TestRepo {
    pub fn new() -> TestRepo {
        let repo = TestRepo::bare_fixture();
        repo.git(&["init", "-q", "-b", "main"]);
        repo
    }

    /// An empty bare repository (`main` as its default branch), e.g. a remote to clone,
    /// fetch from and push to; [`TestRepo::clone_to`] clones it.
    pub fn new_bare() -> TestRepo {
        let repo = TestRepo::bare_fixture();
        repo.git(&["init", "-q", "--bare", "-b", "main"]);
        repo
    }

    fn bare_fixture() -> TestRepo {
        TestRepo {
            dir: tempfile::tempdir().expect("create temp dir"),
            clock: AtomicI64::new(0),
            empty_config: tempfile::NamedTempFile::new().expect("create empty config"),
        }
    }

    /// Clones this repository into a new temp dir (`origin` points here).
    pub fn clone_to(&self) -> TestRepo {
        let clone = TestRepo::bare_fixture();
        let src = self.path().to_string_lossy().into_owned();
        let dst = clone.path().to_string_lossy().into_owned();
        clone.git(&["clone", "-q", &src, &dst]);
        clone
    }

    /// `git clone --depth <depth>` of this repository via a `file://` URL
    /// (a plain path would ignore `--depth`).
    pub fn shallow_clone_to(&self, depth: u32) -> TestRepo {
        let clone = TestRepo::bare_fixture();
        let src = self.path().to_string_lossy().replace('\\', "/");
        let url = if src.starts_with('/') {
            format!("file://{src}")
        } else {
            format!("file:///{src}")
        };
        let dst = clone.path().to_string_lossy().into_owned();
        let depth = depth.to_string();
        clone.git(&["clone", "-q", "--depth", &depth, &url, &dst]);
        clone
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    fn next_date(&self) -> String {
        let n = self.clock.fetch_add(1, Ordering::SeqCst) + 1;
        format!("{} +0000", BASE_TIME + n * 60)
    }

    fn command(&self, args: &[&str]) -> Command {
        self.command_at(&self.next_date(), args)
    }

    fn command_at(&self, date: &str, args: &[&str]) -> Command {
        let mut cmd = Command::new("git");
        cmd.current_dir(self.path())
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
            .args(["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"])
            .args(["-c", "init.defaultBranch=main", "-c", "core.autocrlf=false"])
            .args(args)
            .env("GIT_CONFIG_GLOBAL", self.empty_config.path())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_DATE", date)
            .env("GIT_COMMITTER_DATE", date)
            .env("GIT_TERMINAL_PROMPT", "0");
        cmd
    }

    /// Runs git, returns trimmed stdout. Panics on failure (test helper only).
    pub fn git(&self, args: &[&str]) -> String {
        Self::run(self.command(args), args)
    }

    /// Runs git and returns `Ok(stdout)` or `Err(stderr)` (for commands expected to fail,
    /// such as a conflicting merge).
    pub fn try_git(&self, args: &[&str]) -> Result<String, String> {
        let out = self.command(args).output().expect("spawn git");
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }

    /// Like [`TestRepo::git`], but with author and committer dates fixed at
    /// `BASE_TIME + offset_secs` (used to create equal commit dates).
    pub fn git_at(&self, offset_secs: i64, args: &[&str]) -> String {
        let date = format!("{} +0000", BASE_TIME + offset_secs);
        Self::run(self.command_at(&date, args), args)
    }

    fn run(mut cmd: Command, args: &[&str]) -> String {
        let out = cmd.output().expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    pub fn write(&self, file: &str, content: &str) {
        let p = self.path().join(file);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).expect("create parent dirs");
        }
        std::fs::write(p, content).expect("write file");
    }

    /// Writes `file`, commits it, returns the full commit SHA.
    pub fn commit(&self, file: &str, content: &str, msg: &str) -> String {
        self.write(file, content);
        self.git(&["add", "--", file]);
        self.git(&["commit", "-q", "-m", msg]);
        self.git(&["rev-parse", "HEAD"])
    }

    pub fn branch(&self, name: &str) {
        self.git(&["branch", name]);
    }

    pub fn checkout(&self, name: &str) {
        self.git(&["checkout", "-q", name]);
    }

    /// `git merge --no-ff`, returns the merge commit SHA.
    pub fn merge(&self, name: &str, msg: &str) -> String {
        self.git(&["merge", "-q", "--no-ff", "-m", msg, name]);
        self.git(&["rev-parse", "HEAD"])
    }

    pub fn tag(&self, name: &str, annotated: bool) {
        if annotated {
            self.git(&["tag", "-a", "-m", name, name]);
        } else {
            self.git(&["tag", name]);
        }
    }

    /// Modifies `file` and stashes the change with message `msg`.
    pub fn stash(&self, file: &str, content: &str, msg: &str) {
        self.write(file, content);
        self.git(&["stash", "push", "-q", "-m", msg, "--", file]);
    }
}

impl Default for TestRepo {
    fn default() -> Self {
        Self::new()
    }
}
