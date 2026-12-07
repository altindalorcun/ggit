use ggit_core::cli::{parse_git_version, CommandLogEntry, CommandSink, GitCli};
use ggit_core::error::GitError;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct VecSink(Mutex<Vec<CommandLogEntry>>);

impl CommandSink for VecSink {
    fn record(&self, entry: CommandLogEntry) {
        self.0.lock().unwrap().push(entry);
    }
}

fn git_with_sink() -> (GitCli, Arc<VecSink>) {
    let sink = Arc::new(VecSink::default());
    let git = GitCli::discover(sink.clone()).expect("git on PATH");
    (git, sink)
}

#[test]
fn version_parses_apple_and_plain() {
    let v = parse_git_version("git version 2.54.0 (Apple Git-157)").unwrap();
    assert_eq!((v.major, v.minor, v.patch), (2, 54, 0));
    let v = parse_git_version("git version 2.39.5").unwrap();
    assert_eq!((v.major, v.minor, v.patch), (2, 39, 5));
    assert!(parse_git_version("nonsense").is_none());
}

#[tokio::test]
async fn run_records_successful_command() {
    let (git, sink) = git_with_sink();
    let tmp = tempfile::tempdir().unwrap();
    let out = git.run(tmp.path(), &["--version"]).await.unwrap();
    assert_eq!(out.exit_code, 0);
    assert!(out.stdout.starts_with("git version"));
    let entries = sink.0.lock().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].args, vec!["--version"]);
    assert_eq!(entries[0].exit_code, Some(0));
}

#[tokio::test]
async fn run_checked_failure_carries_stderr() {
    let (git, sink) = git_with_sink();
    let tmp = tempfile::tempdir().unwrap();
    let err = git.run_checked(tmp.path(), &["log"]).await.unwrap_err();
    match err {
        GitError::Failed { exit_code, stderr } => {
            assert_eq!(exit_code, 128);
            assert!(stderr.contains("not a git repository"), "stderr: {stderr}");
        }
        other => panic!("unexpected error: {other:?}"),
    }
    assert_eq!(sink.0.lock().unwrap()[0].exit_code, Some(128));
}

#[tokio::test]
async fn missing_git_binary_is_spawn_error() {
    let sink = Arc::new(VecSink::default());
    let git = GitCli::with_path("/nonexistent/git".into(), sink.clone());
    let tmp = tempfile::tempdir().unwrap();
    let err = git.run(tmp.path(), &["--version"]).await.unwrap_err();
    assert!(matches!(err, GitError::Spawn(_)), "got {err:?}");
    assert_eq!(sink.0.lock().unwrap()[0].exit_code, None);
}

#[tokio::test]
async fn missing_cwd_is_io_error_and_still_logged() {
    let (git, sink) = git_with_sink();
    let tmp = tempfile::tempdir().unwrap();
    let missing = tmp.path().join("does-not-exist");
    let err = git.run(&missing, &["--version"]).await.unwrap_err();
    match err {
        GitError::Io(msg) => assert!(msg.contains("working directory not found"), "msg: {msg}"),
        other => panic!("unexpected error: {other:?}"),
    }
    let entries = sink.0.lock().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].exit_code, None);
}

// macOS filesystems reject non-UTF-8 file names, so produce invalid UTF-8 output
// through a raw config value instead.
#[tokio::test]
async fn non_utf8_output_is_lossy() {
    let (git, _sink) = git_with_sink();
    let tmp = tempfile::tempdir().unwrap();
    git.run_checked(tmp.path(), &["init"]).await.unwrap();
    let config = tmp.path().join(".git").join("config");
    let mut bytes = std::fs::read(&config).unwrap();
    bytes.extend_from_slice(b"[ggit]\n\tbad = a\xFFb\n");
    std::fs::write(&config, bytes).unwrap();
    let out = git.run(tmp.path(), &["config", "ggit.bad"]).await.unwrap();
    assert_eq!(out.exit_code, 0);
    assert_eq!(out.stdout.trim(), "a\u{FFFD}b");
}

#[test]
fn at_least_compares_major_minor_patch() {
    use ggit_core::cli::MIN_GIT;
    let at = |s: &str| parse_git_version(s).unwrap().at_least(MIN_GIT);
    assert!(at("git version 2.30.0"));
    assert!(!at("git version 2.29.9"));
    assert!(at("git version 2.39.5 (Apple Git-154)"));
    assert!(at("git version 3.0.0"));
    assert!(!at("git version 1.99.9"));
}
