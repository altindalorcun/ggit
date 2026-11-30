#![cfg(unix)]

use ggit_core::cli::env::{effective_path, resolve_login_path};
use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli, GitInvocation, MAX_LOGGED_BYTES};
use ggit_core::error::GitError;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct VecSink(Mutex<Vec<CommandLogEntry>>);

impl CommandSink for VecSink {
    fn record(&self, entry: CommandLogEntry) {
        self.0.lock().unwrap().push(entry);
    }
}

/// Writes an executable script. A child `sh` writes it, so this process never holds a
/// writable descriptor of it: on Linux, a parallel test forking while one is open makes
/// running the script fail with ETXTBSY ("Text file busy").
fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    use std::io::Write;
    let p = dir.join(name);
    let mut sh = std::process::Command::new("sh")
        .args(["-c", "cat > \"$0\" && chmod 755 \"$0\""])
        .arg(&p)
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = sh.stdin.take().unwrap();
    stdin
        .write_all(format!("#!/bin/sh\n{body}\n").as_bytes())
        .unwrap();
    drop(stdin);
    assert!(sh.wait().unwrap().success());
    p
}

fn os(s: &str) -> OsString {
    OsString::from(s)
}

#[test]
fn effective_path_orders_login_inherited_fallbacks_and_dedups() {
    let p = effective_path(Some(os("/a:/usr/bin:/b")), Some(os("/l1:/a:/l2")));
    let parts: Vec<_> = std::env::split_paths(&p).collect();
    let s: Vec<_> = parts.iter().map(|p| p.to_str().unwrap()).collect();
    assert_eq!(
        s,
        [
            "/l1",
            "/a",
            "/l2",
            "/usr/bin",
            "/b",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/bin"
        ]
    );
}

#[test]
fn effective_path_without_inputs_is_fallbacks() {
    let p = effective_path(None, None);
    assert!(std::env::split_paths(&p).any(|e| e == Path::new("/opt/homebrew/bin")));
}

#[test]
fn login_path_is_extracted_between_markers_ignoring_noise() {
    let tmp = tempfile::tempdir().unwrap();
    let shell = script(
        tmp.path(),
        "fakesh",
        r#"[ "$1" = "-l" ] && [ "$2" = "-c" ] || exit 2
echo "welcome to my shell (motd)"
printf "\n__GGIT_PATH__/opt/fake/bin:/usr/bin__GGIT_PATH__"
echo "trailing noise""#,
    );
    let got = resolve_login_path(Some(&shell), Duration::from_secs(3));
    assert_eq!(got, Some(os("/opt/fake/bin:/usr/bin")));
}

#[test]
fn login_path_is_none_without_markers_or_on_failure() {
    let tmp = tempfile::tempdir().unwrap();
    let noisy = script(tmp.path(), "noisy", "echo hello");
    assert_eq!(
        resolve_login_path(Some(&noisy), Duration::from_secs(3)),
        None
    );
    let missing = tmp.path().join("nope");
    assert_eq!(
        resolve_login_path(Some(&missing), Duration::from_secs(3)),
        None
    );
}

#[test]
fn login_path_times_out() {
    let tmp = tempfile::tempdir().unwrap();
    let slow = script(tmp.path(), "slow", "exec sleep 5");
    let start = Instant::now();
    assert_eq!(
        resolve_login_path(Some(&slow), Duration::from_millis(500)),
        None
    );
    assert!(start.elapsed() < Duration::from_secs(3));
}

fn real_git(sink: Arc<VecSink>) -> GitCli {
    GitCli::discover(sink).expect("git on PATH")
}

#[tokio::test]
async fn stdin_is_piped_to_git() {
    let sink = Arc::new(VecSink::default());
    let git = real_git(sink.clone());
    let tmp = tempfile::tempdir().unwrap();
    let inv = GitInvocation {
        args: vec!["hash-object".into(), "--stdin".into()],
        stdin: Some(b"hello\n".to_vec()),
    };
    let out = git.run_invocation(tmp.path(), &inv, None).await.unwrap();
    assert_eq!(
        out.stdout.trim(),
        "ce013625030ba8dba906f756967f9e9ca394464a"
    );
}

#[tokio::test]
async fn repo_id_is_recorded() {
    let sink = Arc::new(VecSink::default());
    let git = real_git(sink.clone());
    let tmp = tempfile::tempdir().unwrap();
    let inv = GitInvocation {
        args: vec!["--version".into()],
        stdin: None,
    };
    git.run_invocation(tmp.path(), &inv, Some("repo-1"))
        .await
        .unwrap();
    git.run(tmp.path(), &["--version"]).await.unwrap();
    let entries = sink.0.lock().unwrap();
    assert_eq!(entries[0].repo_id.as_deref(), Some("repo-1"));
    assert_eq!(entries[1].repo_id, None);
}

#[tokio::test]
async fn timeout_kills_child_and_logs() {
    let tmp = tempfile::tempdir().unwrap();
    let fake = script(tmp.path(), "slowgit", "exec sleep 5");
    let sink = Arc::new(VecSink::default());
    let git = GitCli::with_path(fake, sink.clone()).with_timeout(Duration::from_millis(200));
    let start = Instant::now();
    let err = git.run(tmp.path(), &["status"]).await.unwrap_err();
    assert!(
        matches!(err, GitError::Timeout { after_ms: 200 }),
        "got {err:?}"
    );
    assert!(start.elapsed() < Duration::from_secs(3));
    let entries = sink.0.lock().unwrap();
    assert_eq!(entries[0].exit_code, None);
    assert_eq!(entries[0].stderr, "timed out after 200 ms");
    let v = serde_json::to_value(&GitError::Timeout { after_ms: 200 }).unwrap();
    assert_eq!(v["kind"], "timeout");
}

#[tokio::test]
async fn logged_output_is_truncated_but_returned_output_is_complete() {
    let tmp = tempfile::tempdir().unwrap();
    // 100_000 bytes of 2-byte chars on stdout, a small stderr.
    let fake = script(
        tmp.path(),
        "biggit",
        r#"i=0; while [ $i -lt 50000 ]; do printf 'é'; i=$((i+1)); done
echo small >&2"#,
    );
    let sink = Arc::new(VecSink::default());
    let git = GitCli::with_path(fake, sink.clone());
    let out = git.run(tmp.path(), &["x"]).await.unwrap();
    assert_eq!(out.stdout.len(), 100_000);
    let entries = sink.0.lock().unwrap();
    let e = &entries[0];
    assert!(e.stdout_truncated);
    assert_eq!(e.stdout.len(), MAX_LOGGED_BYTES);
    assert!(e.stdout.chars().all(|c| c == 'é'));
    assert!(!e.stderr_truncated);
    assert_eq!(e.stderr.trim(), "small");
}

#[tokio::test]
async fn discover_in_uses_given_path_and_passes_it_to_children() {
    let tmp = tempfile::tempdir().unwrap();
    let _fake = script(tmp.path(), "git", "echo \"$PATH\"");
    let sink = Arc::new(VecSink::default());
    let path_env = std::env::join_paths([tmp.path()]).unwrap();
    let git = GitCli::discover_in(&path_env, sink).unwrap();
    let out = git.run(tmp.path(), &[]).await.unwrap();
    assert_eq!(out.stdout.trim(), tmp.path().to_str().unwrap());

    let empty = tempfile::tempdir().unwrap();
    let none = std::env::join_paths([empty.path()]).unwrap();
    let err = GitCli::discover_in(&none, Arc::new(VecSink::default()))
        .err()
        .unwrap();
    assert!(matches!(err, GitError::NotFound));
}

#[test]
fn login_path_returns_without_waiting_for_inherited_stdout_holders() {
    let tmp = tempfile::tempdir().unwrap();
    let shell = script(
        tmp.path(),
        "daemonsh",
        r#"printf "\n__GGIT_PATH__/opt/fake/bin__GGIT_PATH__"
/bin/sleep 10"#,
    );
    let start = Instant::now();
    let got = resolve_login_path(Some(&shell), Duration::from_secs(3));
    assert_eq!(got, Some(os("/opt/fake/bin")));
    assert!(
        start.elapsed() < Duration::from_secs(1),
        "took {:?}",
        start.elapsed()
    );
}

fn pid_alive(pid: i32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[tokio::test]
async fn timeout_kills_grandchildren_too() {
    let tmp = tempfile::tempdir().unwrap();
    let pidfile = tmp.path().join("pid");
    let fake = script(
        tmp.path(),
        "hookgit",
        &format!(
            "/bin/sleep 30 &\necho $! > {}\nexec /bin/sleep 30",
            pidfile.display()
        ),
    );
    let git = GitCli::with_path(fake, Arc::new(VecSink::default()))
        .with_timeout(Duration::from_millis(500));
    let err = git.run(tmp.path(), &["status"]).await.unwrap_err();
    assert!(matches!(err, GitError::Timeout { .. }), "got {err:?}");
    let pid: i32 = std::fs::read_to_string(&pidfile)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(1);
    while pid_alive(pid) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!pid_alive(pid), "grandchild {pid} survived the timeout");
}

#[tokio::test]
async fn detached_grandchild_holding_pipes_does_not_hang_or_time_out() {
    let tmp = tempfile::tempdir().unwrap();
    let fake = script(tmp.path(), "gcgit", "echo done\n(/bin/sleep 5 &)\nexit 0");
    let git =
        GitCli::with_path(fake, Arc::new(VecSink::default())).with_timeout(Duration::from_secs(30));
    let start = Instant::now();
    let out = git.run(tmp.path(), &["status"]).await.unwrap();
    assert_eq!(out.exit_code, 0);
    assert_eq!(out.stdout.trim(), "done");
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "took {:?}",
        start.elapsed()
    );
}

#[tokio::test]
async fn stderr_is_truncated_independently() {
    let tmp = tempfile::tempdir().unwrap();
    let fake = script(
        tmp.path(),
        "errgit",
        "echo ok\ni=0; while [ $i -lt 70000 ]; do printf x >&2; i=$((i+1)); done",
    );
    let sink = Arc::new(VecSink::default());
    let git = GitCli::with_path(fake, sink.clone());
    let out = git.run(tmp.path(), &["x"]).await.unwrap();
    assert_eq!(out.stderr.len(), 70_000);
    let entries = sink.0.lock().unwrap();
    assert!(entries[0].stderr_truncated);
    assert_eq!(entries[0].stderr.len(), MAX_LOGGED_BYTES);
    assert!(!entries[0].stdout_truncated);
}

#[tokio::test]
async fn children_get_english_messages() {
    let tmp = tempfile::tempdir().unwrap();
    let fake = script(tmp.path(), "git", "echo \"LC_MESSAGES=$LC_MESSAGES\"");
    let git = GitCli::with_path(fake, Arc::new(VecSink::default()));
    let out = git.run(tmp.path(), &["x"]).await.unwrap();
    assert_eq!(out.stdout.trim(), "LC_MESSAGES=C");
}
