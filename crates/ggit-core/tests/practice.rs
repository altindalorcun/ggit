//! The Practice Repository: create, remove and the facts the Tutorial reads, against
//! real git in a temp root.

use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli};
use ggit_core::error::ErrorKind;
use ggit_core::practice::{
    create_practice, practice_facts, remove_practice, PRACTICE_MARKER, SEED_FILE, SEED_TEXT,
};
use ggit_core::repo::RepoOperation;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct VecSink(Mutex<Vec<CommandLogEntry>>);

impl CommandSink for VecSink {
    fn record(&self, entry: CommandLogEntry) {
        self.0.lock().unwrap().push(entry);
    }
}

fn empty_config() -> PathBuf {
    let p = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("practice-empty-gitconfig");
    std::fs::write(&p, "").unwrap();
    p
}

fn cli() -> (GitCli, Arc<VecSink>) {
    let sink = Arc::new(VecSink::default());
    (GitCli::discover(sink.clone()).expect("git on PATH"), sink)
}

/// Runs git in `dir` with no user config; `default_branch` becomes `init.defaultBranch`.
fn git_in(dir: &Path, default_branch: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .current_dir(dir)
        .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
        .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
        .args(["-c", &format!("init.defaultBranch={default_branch}")])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", empty_config())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("spawn git");
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    git_in(dir, "main", args).unwrap_or_else(|e| panic!("git {args:?}: {e}"))
}

fn kind<T: std::fmt::Debug>(r: Result<T, ggit_core::repo::RepoError>) -> ErrorKind {
    r.expect_err("expected an error").kind()
}

#[tokio::test]
async fn create_makes_marker_seed_and_bare_remote() {
    let root = tempfile::tempdir().unwrap();
    let (git_cli, sink) = cli();
    let p = create_practice(root.path(), &git_cli).await.unwrap();

    assert_eq!(p.id.len(), 36);
    let project = PathBuf::from(&p.project_dir);
    let remote = PathBuf::from(&p.remote_dir);
    assert!(project.is_absolute() && remote.is_absolute());
    assert_eq!(project, dunce::canonicalize(&project).unwrap());
    assert!(project.parent().unwrap().join(PRACTICE_MARKER).is_file());
    assert_eq!(
        std::fs::read(project.join(SEED_FILE)).unwrap(),
        SEED_TEXT.as_bytes()
    );
    assert_eq!(git(&remote, &["config", "core.bare"]), "true");
    assert!(!project.join(".git").exists(), "the user runs git init");

    let log = sink.0.lock().unwrap();
    assert!(log.iter().any(|e| e.args.iter().any(|a| a == "--bare")));
}

#[tokio::test]
async fn create_failure_removes_the_partial_directory() {
    let root = tempfile::tempdir().unwrap();
    let (git_cli, _) = cli();
    // Unwritable root: a file where the root directory should be.
    let blocker = root.path().join("practice");
    std::fs::write(&blocker, "x").unwrap();
    assert!(create_practice(&blocker, &git_cli).await.is_err());
    assert!(blocker.is_file());
}

fn assert_refused(root: &Path, id: &str) {
    assert_eq!(
        kind(remove_practice(root, id)),
        ErrorKind::InvalidPath,
        "{id}"
    );
}

#[tokio::test]
async fn remove_refuses_everything_but_a_marked_practice_dir() {
    let base = tempfile::tempdir().unwrap();
    let root = base.path().join("practice");
    std::fs::create_dir_all(&root).unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("keep.txt"), "k").unwrap();
    std::fs::write(base.path().join("x"), "x").unwrap();

    // Not UUID v4 shapes.
    for bad in [
        "../x",
        "..",
        "",
        "not-a-uuid",
        "123e4567-e89b-12d3-a456-426614174000", // version 1
        "123E4567-E89B-42D3-A456-426614174000", // uppercase
        "123e4567-e89b-42d3-c456-426614174000", // bad variant
        "123e4567-e89b-42d3-a456-42661417400/", // slash
    ] {
        assert_refused(&root, bad);
    }
    assert!(base.path().join("x").exists());

    let id = "123e4567-e89b-42d3-a456-426614174000";
    // Symlink to an outside dir.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside.path(), root.join(id)).unwrap();
        std::fs::write(outside.path().join(PRACTICE_MARKER), "").unwrap();
        assert_refused(&root, id);
        assert!(outside.path().join("keep.txt").exists());
        std::fs::remove_file(root.join(id)).unwrap();
    }
    // A folder without the marker.
    std::fs::create_dir_all(root.join(id)).unwrap();
    std::fs::write(root.join(id).join("mine.txt"), "m").unwrap();
    assert_refused(&root, id);
    assert!(root.join(id).join("mine.txt").exists());

    // A real practice dir is removed; again is Ok.
    let (git_cli, _) = cli();
    let p = create_practice(&root, &git_cli).await.unwrap();
    remove_practice(&root, &p.id).unwrap();
    assert!(!root.join(&p.id).exists());
    remove_practice(&root, &p.id).unwrap();
    // Missing root is Ok too.
    remove_practice(&base.path().join("nope"), &p.id).unwrap();
}

#[tokio::test]
async fn facts_follow_the_whole_tutorial_script() {
    let root = tempfile::tempdir().unwrap();
    let (git_cli, _) = cli();
    let p = create_practice(root.path(), &git_cli).await.unwrap();
    let project = PathBuf::from(&p.project_dir);
    let facts = |base: Option<&str>, feature: Option<&str>| {
        practice_facts(root.path(), &p.id, base, feature).unwrap()
    };

    let f = facts(Some("main"), None);
    assert!(f.exists && !f.is_repository && !f.seed_changed && !f.seed_staged);
    assert_eq!(f.head.oid, None);
    assert_eq!(f.remote_configured, None);

    git(&project, &["init", "-q"]);
    let f = facts(Some("main"), None);
    assert!(f.is_repository);
    assert_eq!(f.head.oid, None);
    assert_eq!(f.head.branch.as_deref(), Some("main"));

    std::fs::write(project.join(SEED_FILE), "changed\n").unwrap();
    let f = facts(Some("main"), None);
    assert!(f.seed_changed && !f.seed_staged);

    git(&project, &["add", "--", SEED_FILE]);
    assert!(facts(Some("main"), None).seed_staged);

    git(&project, &["commit", "-q", "-m", "first change"]);
    let f = facts(Some("main"), None);
    let oid = git(&project, &["rev-parse", "HEAD"]);
    assert!(!f.seed_staged && f.seed_changed);
    assert_eq!(f.head.oid.as_deref(), Some(oid.as_str()));
    assert_eq!(f.head.branch.as_deref(), Some("main"));
    assert_eq!(f.head.subject.as_deref(), Some("first change"));
    assert!(f.head.parents.is_empty());
    assert_eq!(f.branches.len(), 1);
    assert_eq!(
        (f.branches[0].name.as_str(), f.branches[0].oid.as_str()),
        ("main", oid.as_str())
    );
    assert_eq!(f.operation, RepoOperation::None);
    assert!(f.feature_vs_base.is_none());

    git(&project, &["checkout", "-q", "-b", "feature"]);
    std::fs::write(project.join(SEED_FILE), "feature side\n").unwrap();
    git(&project, &["commit", "-q", "-am", "feature work"]);
    let f = facts(Some("main"), Some("feature"));
    let v = f.feature_vs_base.unwrap();
    assert_eq!((v.ahead, v.behind, v.base_contains_feature), (1, 0, false));
    assert_eq!(f.head.parents, vec![oid.clone()]);
    // Nonexistent or invalid names: None, no error.
    assert!(facts(Some("main"), Some("nope")).feature_vs_base.is_none());
    assert!(facts(Some("main"), Some("bad..name"))
        .feature_vs_base
        .is_none());
    assert!(facts(Some("--evil"), Some("feature"))
        .feature_vs_base
        .is_none());

    // Conflicting merge: base moves on the same line.
    git(&project, &["checkout", "-q", "main"]);
    std::fs::write(project.join(SEED_FILE), "base side\n").unwrap();
    git(&project, &["commit", "-q", "-am", "base work"]);
    let v = facts(Some("main"), Some("feature"))
        .feature_vs_base
        .unwrap();
    assert_eq!((v.ahead, v.behind), (1, 1));
    assert!(git_in(&project, "main", &["merge", "feature"]).is_err());
    let f = facts(Some("main"), Some("feature"));
    assert_eq!(f.operation, RepoOperation::Merging);
    assert_eq!(f.conflicted, vec!["hello.txt".to_string()]);
    git(&project, &["merge", "--abort"]);
    assert_eq!(
        facts(Some("main"), Some("feature")).operation,
        RepoOperation::None
    );

    // Fast-forward: a fresh branch ahead of main, merged.
    git(&project, &["checkout", "-q", "-b", "ff"]);
    std::fs::write(project.join("other.txt"), "o\n").unwrap();
    git(&project, &["add", "other.txt"]);
    git(&project, &["commit", "-q", "-m", "ff work"]);
    git(&project, &["checkout", "-q", "main"]);
    assert!(
        !facts(Some("main"), Some("ff"))
            .feature_vs_base
            .unwrap()
            .base_contains_feature
    );
    git(&project, &["merge", "-q", "--ff-only", "ff"]);
    let v = facts(Some("main"), Some("ff")).feature_vs_base.unwrap();
    assert!(v.base_contains_feature);
    assert_eq!((v.ahead, v.behind), (0, 0));

    // Remote: plain path, then a file:// URL, then a /var-vs-/private/var style alias.
    assert_eq!(facts(Some("main"), None).remote_configured, None);
    git(&project, &["remote", "add", "origin", &p.remote_dir]);
    assert_eq!(
        facts(Some("main"), None).remote_configured.as_deref(),
        Some("origin")
    );
    git(
        &project,
        &["remote", "set-url", "origin", "https://example.com/x.git"],
    );
    assert_eq!(facts(Some("main"), None).remote_configured, None);
    git(
        &project,
        &[
            "remote",
            "set-url",
            "origin",
            &format!("file://{}", p.remote_dir),
        ],
    );
    assert_eq!(
        facts(Some("main"), None).remote_configured.as_deref(),
        Some("origin")
    );
    #[cfg(unix)]
    {
        let remote = PathBuf::from(&p.remote_dir);
        let link = root.path().join("alias");
        std::os::unix::fs::symlink(&remote, &link).unwrap();
        git(
            &project,
            &["remote", "set-url", "origin", link.to_str().unwrap()],
        );
        assert_eq!(
            facts(Some("main"), None).remote_configured.as_deref(),
            Some("origin")
        );
    }

    assert_eq!(facts(Some("main"), None).remote_base_oid, None);
    git(&project, &["push", "-q", "origin", "main"]);
    let f = facts(Some("main"), None);
    assert_eq!(f.remote_base_oid, f.head.oid);
    assert!(f.remote_base_oid.is_some());
    assert_eq!(facts(None, None).remote_base_oid, None);

    // The user deletes the project folder in Finder.
    std::fs::remove_dir_all(&project).unwrap();
    let f = facts(Some("main"), Some("feature"));
    assert!(!f.exists && !f.is_repository && f.head.oid.is_none() && f.branches.is_empty());
    // ... or the whole practice folder.
    std::fs::remove_dir_all(root.path().join(&p.id)).unwrap();
    assert!(!facts(Some("main"), None).exists);
    // A bad id is refused, not read.
    assert_eq!(
        kind(practice_facts(root.path(), "../x", None, None)),
        ErrorKind::InvalidPath
    );
}

#[tokio::test]
async fn facts_report_the_default_branch_name_git_picked() {
    let root = tempfile::tempdir().unwrap();
    let (git_cli, _) = cli();
    let p = create_practice(root.path(), &git_cli).await.unwrap();
    let project = PathBuf::from(&p.project_dir);
    git_in(&project, "master", &["init", "-q"]).unwrap();
    git_in(&project, "master", &["add", "--", SEED_FILE]).unwrap();
    let f = practice_facts(root.path(), &p.id, Some("master"), None).unwrap();
    // Unmodified seed, staged for the first time (no HEAD): staged counts.
    assert!(!f.seed_changed && f.seed_staged);
    git_in(&project, "master", &["commit", "-q", "-m", "seed"]).unwrap();
    let f = practice_facts(root.path(), &p.id, Some("master"), None).unwrap();
    assert_eq!(f.head.branch.as_deref(), Some("master"));
}

#[tokio::test]
async fn a_nested_dir_is_not_mistaken_for_an_enclosing_repository() {
    // The practice root sits inside some other repository; project is not itself one.
    let outer = tempfile::tempdir().unwrap();
    git(outer.path(), &["init", "-q"]);
    let root = outer.path().join("practice");
    let (git_cli, _) = cli();
    let p = create_practice(&root, &git_cli).await.unwrap();
    let f = practice_facts(&root, &p.id, Some("main"), None).unwrap();
    assert!(f.exists && !f.is_repository);
}
