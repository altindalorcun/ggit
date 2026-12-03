//! Remote plans (fetch, pull, push, remotes, rebase abort, clone, init), executed against
//! real repositories with local bare remotes. The oracle is git itself.

use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli, GitInvocation};
use ggit_core::error::{ErrorKind, GitError};
use ggit_core::ops::{
    check_url, classify_error, execute, plan_add_remote, plan_clone, plan_fetch_all, plan_init,
    plan_pull, plan_push, plan_rebase_abort, plan_remember_pull, plan_remove_remote, OpKind,
    OpPlan, PullMode, RiskyConsequence,
};
use ggit_core::repo::{open, Repo, RepoError};
use ggit_core::testing::TestRepo;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Once};

#[derive(Default)]
struct VecSink(Mutex<Vec<CommandLogEntry>>);

impl CommandSink for VecSink {
    fn record(&self, entry: CommandLogEntry) {
        self.0.lock().unwrap().push(entry);
    }
}

fn empty_config() -> PathBuf {
    PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("ops-remote-empty-gitconfig")
}

fn cli() -> GitCli {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        std::fs::write(empty_config(), "").unwrap();
        std::env::set_var("GIT_CONFIG_GLOBAL", empty_config());
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    });
    GitCli::discover(Arc::new(VecSink::default())).expect("git on PATH")
}

/// `-c protocol.ext.allow=never` followed by `rest`.
fn net(rest: &[&str]) -> Vec<String> {
    ["-c", "protocol.ext.allow=never"]
        .iter()
        .chain(rest)
        .map(|s| s.to_string())
        .collect()
}

fn args(plan: &OpPlan) -> Vec<Vec<String>> {
    plan.invocations.iter().map(|i| i.args.clone()).collect()
}

fn rejected<T: std::fmt::Debug>(r: Result<T, RepoError>) -> ErrorKind {
    r.expect_err("expected the builder to refuse").kind()
}

async fn run(t: &TestRepo, plan: &OpPlan) -> Result<(), GitError> {
    execute(&cli(), t.path(), None, plan).await.map(|_| ())
}

/// Runs the plan expecting a failure and returns git's failure text.
async fn run_failing(t: &TestRepo, plan: &OpPlan) -> String {
    match run(t, plan).await {
        Err(GitError::Failed { stderr, .. }) => stderr,
        other => panic!("expected a git failure, got {other:?}"),
    }
}

/// Runs a plan that is not bound to a repository (clone, init) from `cwd`.
async fn run_unbound(cwd: &Path, plan: &OpPlan) -> Result<String, String> {
    let out = cli()
        .run_invocation(cwd, &plan.invocations[0], None)
        .await
        .expect("git ran");
    if out.exit_code == 0 {
        Ok(out.stdout)
    } else {
        Err(format!("{}\n{}", out.stderr, out.stdout))
    }
}

fn repo(t: &TestRepo) -> Repo {
    open(t.path()).unwrap()
}

fn rev(t: &TestRepo, spec: &str) -> String {
    t.git(&["rev-parse", spec])
}

fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn file_url(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    if s.starts_with('/') {
        format!("file://{s}")
    } else {
        format!("file:///{s}")
    }
}

/// A clone of `remote` (`origin`) with an identity for the commits plans make.
fn clone_of(remote: &TestRepo) -> TestRepo {
    let c = remote.clone_to();
    c.git(&["config", "user.name", "Test"]);
    c.git(&["config", "user.email", "test@example.com"]);
    c
}

/// A bare remote whose `main` has one commit (`a.txt`).
fn remote_with_commit() -> TestRepo {
    cli();
    let remote = TestRepo::new_bare();
    let seed = clone_of(&remote);
    seed.commit("a.txt", "a\n", "first");
    seed.git(&["push", "-q", "origin", "main"]);
    remote
}

/// `other` commits `file` and pushes it to `main`; returns the commit.
fn push_from(other: &TestRepo, file: &str, content: &str) -> String {
    let id = other.commit(file, content, &format!("{file} from the other clone"));
    other.git(&["push", "-q", "origin", "main"]);
    id
}

fn assert_kind(kind: OpKind, output: &str, expected: ErrorKind) {
    assert_eq!(classify_error(kind, output), Some(expected), "{output}");
}

// ---- fetch ---------------------------------------------------------------------------

#[tokio::test]
async fn fetch_all_updates_remote_tracking_refs() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    let pushed = push_from(&b, "b.txt", "b\n");
    let plan = plan_fetch_all(&repo(&a)).unwrap();
    assert_eq!(plan.kind, OpKind::Fetch);
    assert_eq!(args(&plan), [net(&["fetch", "--all", "--progress"])]);
    assert!(plan.risky.is_none());
    assert_ne!(rev(&a, "origin/main"), pushed);
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&a, "origin/main"), pushed);
    assert_ne!(rev(&a, "HEAD"), pushed, "fetch never moves HEAD");
}

#[tokio::test]
async fn fetch_needs_a_remote() {
    cli();
    let t = TestRepo::new();
    t.commit("a.txt", "a", "first");
    assert_eq!(rejected(plan_fetch_all(&repo(&t))), ErrorKind::NoRemote);
}

#[tokio::test]
async fn fetch_from_a_missing_remote_is_repo_not_found() {
    cli();
    let t = TestRepo::new();
    t.commit("a.txt", "a", "first");
    let missing = t.path().join("nope");
    t.git(&["remote", "add", "origin", &path_str(&missing)]);
    let out = run_failing(&t, &plan_fetch_all(&repo(&t)).unwrap()).await;
    assert_kind(OpKind::Fetch, &out, ErrorKind::RepoNotFound);
}

// ---- pull ----------------------------------------------------------------------------

#[tokio::test]
async fn pull_fast_forwards_by_default() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    let pushed = push_from(&b, "b.txt", "b\n");
    let plan = plan_pull(&repo(&a), PullMode::Configured).unwrap();
    assert_eq!(plan.kind, OpKind::Pull);
    assert_eq!(args(&plan), [net(&["pull", "--ff-only", "--progress"])]);
    let ff = plan_pull(&repo(&a), PullMode::FfOnly).unwrap();
    assert_eq!(args(&ff), args(&plan));
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&a, "HEAD"), pushed);
    assert_eq!(a.git(&["status", "--porcelain"]), "");
}

/// `a` and the remote each have a commit the other lacks (different files).
fn diverged() -> (TestRepo, TestRepo, String, String) {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    let theirs = push_from(&b, "b.txt", "b\n");
    let ours = a.commit("c.txt", "c\n", "ours");
    (remote, a, ours, theirs)
}

#[tokio::test]
async fn pull_on_diverged_history_without_config_is_pull_diverged_and_changes_nothing() {
    let (_remote, a, ours, _theirs) = diverged();
    let plan = plan_pull(&repo(&a), PullMode::Configured).unwrap();
    let out = run_failing(&a, &plan).await;
    assert_kind(OpKind::Pull, &out, ErrorKind::PullDiverged);
    assert_eq!(rev(&a, "HEAD"), ours);
    assert_eq!(a.git(&["status", "--porcelain"]), "");
    assert!(!a.path().join("b.txt").exists());
    assert_eq!(a.git(&["symbolic-ref", "HEAD"]), "refs/heads/main");
}

#[tokio::test]
async fn plain_pull_on_diverged_history_is_pull_diverged() {
    // What `git pull` without `--ff-only` says when nothing is configured.
    let (_remote, a, ours, _theirs) = diverged();
    let inv = GitInvocation {
        args: net(&["pull", "--progress"]),
        stdin: None,
    };
    let out = cli().run_in_repo(a.path(), &inv, None).await.unwrap();
    assert_ne!(out.exit_code, 0);
    assert_kind(OpKind::Pull, &out.stderr, ErrorKind::PullDiverged);
    assert_eq!(rev(&a, "HEAD"), ours);
}

#[tokio::test]
async fn pull_with_pull_rebase_configured_rebases() {
    let (_remote, a, _ours, theirs) = diverged();
    a.git(&["config", "pull.rebase", "true"]);
    let plan = plan_pull(&repo(&a), PullMode::Configured).unwrap();
    assert_eq!(args(&plan), [net(&["pull", "--progress"])]);
    run(&a, &plan).await.unwrap();
    assert_eq!(
        rev(&a, "HEAD~1"),
        theirs,
        "our commit sits on top of theirs"
    );
    assert!(a.path().join("b.txt").exists() && a.path().join("c.txt").exists());
}

#[tokio::test]
async fn pull_with_pull_ff_configured_runs_plain_pull() {
    let (_remote, a, _ours, theirs) = diverged();
    a.git(&["config", "pull.ff", "true"]);
    let plan = plan_pull(&repo(&a), PullMode::Configured).unwrap();
    assert_eq!(args(&plan), [net(&["pull", "--progress"])]);
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&a, "HEAD^2"), theirs, "a merge commit");
}

#[tokio::test]
async fn pull_merge_variant_creates_a_merge() {
    let (_remote, a, ours, theirs) = diverged();
    let plan = plan_pull(&repo(&a), PullMode::Merge).unwrap();
    assert_eq!(args(&plan), [net(&["pull", "--no-rebase", "--progress"])]);
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&a, "HEAD^1"), ours);
    assert_eq!(rev(&a, "HEAD^2"), theirs);
}

#[tokio::test]
async fn pull_rebase_variant_rebases() {
    let (_remote, a, _ours, theirs) = diverged();
    let plan = plan_pull(&repo(&a), PullMode::Rebase).unwrap();
    assert_eq!(args(&plan), [net(&["pull", "--rebase", "--progress"])]);
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&a, "HEAD~1"), theirs);
    assert!(a
        .try_git(&["rev-parse", "-q", "--verify", "HEAD^2"])
        .is_err());
}

#[tokio::test]
async fn pull_conflict_is_merge_conflict() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    push_from(&b, "a.txt", "theirs\n");
    a.commit("a.txt", "ours\n", "ours");
    let out = run_failing(&a, &plan_pull(&repo(&a), PullMode::Merge).unwrap()).await;
    assert_kind(OpKind::Pull, &out, ErrorKind::MergeConflict);
}

#[tokio::test]
async fn pull_needs_an_upstream_and_an_idle_repo() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    a.git(&["switch", "-q", "-c", "topic"]);
    assert_eq!(
        rejected(plan_pull(&repo(&a), PullMode::Configured)),
        ErrorKind::NoUpstream
    );
    a.git(&["switch", "-q", "--detach"]);
    assert_eq!(
        rejected(plan_pull(&repo(&a), PullMode::Merge)),
        ErrorKind::NoUpstream
    );

    let (_remote, b, _, _) = conflicting_rebase();
    for mode in [
        PullMode::Configured,
        PullMode::FfOnly,
        PullMode::Merge,
        PullMode::Rebase,
    ] {
        assert_eq!(
            rejected(plan_pull(&repo(&b), mode)),
            ErrorKind::OperationInProgress
        );
    }
}

#[tokio::test]
async fn pull_mode_is_camel_case_on_the_wire() {
    let wire: Vec<String> = [
        PullMode::Configured,
        PullMode::FfOnly,
        PullMode::Merge,
        PullMode::Rebase,
    ]
    .iter()
    .map(|m| {
        serde_json::to_value(m)
            .unwrap()
            .as_str()
            .unwrap()
            .to_string()
    })
    .collect();
    assert_eq!(wire, ["configured", "ffOnly", "merge", "rebase"]);
    let back: PullMode = serde_json::from_str("\"ffOnly\"").unwrap();
    assert_eq!(back, PullMode::FfOnly);
}

#[tokio::test]
async fn remember_pull_writes_local_config() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let plan = plan_remember_pull(&repo(&a), true).unwrap();
    assert_eq!(args(&plan), [["config", "--local", "pull.rebase", "true"]]);
    assert!(plan.risky.is_none());
    run(&a, &plan).await.unwrap();
    assert_eq!(a.git(&["config", "--local", "pull.rebase"]), "true");
    let plan = plan_remember_pull(&repo(&a), false).unwrap();
    assert_eq!(args(&plan), [["config", "--local", "pull.rebase", "false"]]);
    run(&a, &plan).await.unwrap();
    assert_eq!(a.git(&["config", "--local", "pull.rebase"]), "false");
    // Now configured: a plain pull.
    let pull = plan_pull(&repo(&a), PullMode::Configured).unwrap();
    assert_eq!(args(&pull), [net(&["pull", "--progress"])]);
}

#[tokio::test]
async fn remember_merge_with_pull_ff_only_also_writes_pull_ff_true() {
    // M1: with `pull.ff=only`, a remembered `pull.rebase=false` alone still fails with
    // "Not possible to fast-forward", so the diverged dialog would come back every time.
    let (_remote, a, ours, theirs) = diverged();
    a.git(&["config", "--local", "pull.ff", "only"]);
    let plan = plan_remember_pull(&repo(&a), false).unwrap();
    assert_eq!(
        args(&plan),
        [
            ["config", "--local", "pull.rebase", "false"],
            ["config", "--local", "pull.ff", "true"]
        ]
    );
    for inv in &plan.invocations {
        cli().run_invocation(a.path(), inv, None).await.unwrap();
    }
    let pull = plan_pull(&repo(&a), PullMode::Configured).unwrap();
    assert_eq!(args(&pull), [net(&["pull", "--progress"])]);
    run(&a, &pull).await.unwrap();
    assert_eq!(rev(&a, "HEAD^1"), ours);
    assert_eq!(rev(&a, "HEAD^2"), theirs);
}

#[tokio::test]
async fn remember_rebase_with_pull_ff_only_also_writes_pull_ff_true() {
    let (_remote, a, _ours, theirs) = diverged();
    a.git(&["config", "--local", "pull.ff", "only"]);
    let plan = plan_remember_pull(&repo(&a), true).unwrap();
    assert_eq!(
        args(&plan),
        [
            ["config", "--local", "pull.rebase", "true"],
            ["config", "--local", "pull.ff", "true"]
        ]
    );
    for inv in &plan.invocations {
        cli().run_invocation(a.path(), inv, None).await.unwrap();
    }
    let pull = plan_pull(&repo(&a), PullMode::Configured).unwrap();
    run(&a, &pull).await.unwrap();
    assert_eq!(rev(&a, "HEAD~1"), theirs);
}

#[tokio::test]
async fn dialog_pulls_override_pull_ff_only() {
    for (mode, flag) in [
        (PullMode::Merge, "--no-rebase"),
        (PullMode::Rebase, "--rebase"),
    ] {
        let (_remote, a, _ours, _theirs) = diverged();
        a.git(&["config", "--local", "pull.ff", "only"]);
        let plan = plan_pull(&repo(&a), mode).unwrap();
        assert_eq!(args(&plan), [net(&["pull", flag, "--progress"])]);
        run(&a, &plan).await.unwrap();
    }
}

// ---- push ----------------------------------------------------------------------------

#[tokio::test]
async fn push_with_an_upstream() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let ours = a.commit("c.txt", "c\n", "ours");
    let plan = plan_push(&repo(&a), None, false).unwrap();
    assert_eq!(plan.kind, OpKind::Push);
    assert_eq!(
        args(&plan),
        [net(&[
            "push",
            "--progress",
            "--",
            "origin",
            "refs/heads/main:refs/heads/main"
        ])]
    );
    assert!(plan.risky.is_none());
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&remote, "main"), ours);
    // Naming the upstream's own remote is the same plan.
    assert_eq!(
        args(&plan_push(&repo(&a), Some("origin"), false).unwrap()),
        args(&plan)
    );
}

#[tokio::test]
async fn push_without_an_upstream_sets_it() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    a.git(&["switch", "-q", "-c", "topic"]);
    let ours = a.commit("c.txt", "c\n", "ours");
    assert!(a.try_git(&["rev-parse", "@{u}"]).is_err());
    let plan = plan_push(&repo(&a), None, false).unwrap();
    assert_eq!(
        args(&plan),
        [net(&[
            "push",
            "--progress",
            "--set-upstream",
            "--",
            "origin",
            "refs/heads/topic:refs/heads/topic"
        ])]
    );
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&remote, "topic"), ours);
    assert_eq!(
        a.git(&["rev-parse", "--abbrev-ref", "@{u}"]),
        "origin/topic"
    );
    assert_eq!(rev(&a, "@{u}"), ours);
}

#[tokio::test]
async fn push_picks_the_remote_and_validates_it() {
    let remote = remote_with_commit();
    let other = TestRepo::new_bare();
    let a = clone_of(&remote);
    a.git(&["switch", "-q", "-c", "topic"]);
    assert_eq!(
        rejected(plan_push(&repo(&a), Some("nope"), false)),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_push(&repo(&a), Some("--all"), false)),
        ErrorKind::RefNotFound
    );
    a.git(&["remote", "add", "upstream", &path_str(other.path())]);
    assert_eq!(
        rejected(plan_push(&repo(&a), None, false)),
        ErrorKind::NoRemote,
        "two remotes and none chosen"
    );
    let plan = plan_push(&repo(&a), Some("upstream"), false).unwrap();
    assert_eq!(
        args(&plan),
        [net(&[
            "push",
            "--progress",
            "--set-upstream",
            "--",
            "upstream",
            "refs/heads/topic:refs/heads/topic"
        ])]
    );
    run(&a, &plan).await.unwrap();
    assert_eq!(
        a.git(&["rev-parse", "--abbrev-ref", "@{u}"]),
        "upstream/topic"
    );

    cli();
    let lonely = TestRepo::new();
    lonely.commit("a.txt", "a", "first");
    assert_eq!(
        rejected(plan_push(&repo(&lonely), None, false)),
        ErrorKind::NoRemote
    );
}

#[tokio::test]
async fn push_needs_a_branch_and_an_idle_repo() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    a.git(&["switch", "-q", "--detach"]);
    assert_eq!(
        rejected(plan_push(&repo(&a), None, false)),
        ErrorKind::RefNotFound
    );
    let (_remote, b, _, _) = conflicting_rebase();
    assert_eq!(
        rejected(plan_push(&repo(&b), None, false)),
        ErrorKind::OperationInProgress
    );
}

#[tokio::test]
async fn a_plus_named_branch_pushes_only_itself_without_force() {
    // `+x` is a valid branch name, but as a refspec `+x` means "force-push x".
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    b.git(&["switch", "-q", "-c", "x"]);
    let theirs_x = b.commit("x.txt", "x\n", "x on the remote");
    b.git(&["push", "-q", "origin", "x"]);
    a.git(&["switch", "-q", "-c", "+x"]);
    let ours = a.commit("p.txt", "p\n", "on +x");

    let plan = plan_push(&repo(&a), None, false).unwrap();
    assert_eq!(
        args(&plan),
        [net(&[
            "push",
            "--progress",
            "--set-upstream",
            "--",
            "origin",
            "refs/heads/+x:refs/heads/+x"
        ])]
    );
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&remote, "refs/heads/x"), theirs_x, "x is untouched");
    assert_eq!(rev(&remote, "refs/heads/+x"), ours);
    assert_eq!(a.git(&["rev-parse", "--abbrev-ref", "+x@{u}"]), "origin/+x");

    // With the upstream now set: the same full refspec, still no force.
    let more = a.commit("q.txt", "q\n", "more on +x");
    let plan = plan_push(&repo(&a), None, false).unwrap();
    assert_eq!(
        args(&plan),
        [net(&[
            "push",
            "--progress",
            "--",
            "origin",
            "refs/heads/+x:refs/heads/+x"
        ])]
    );
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&remote, "refs/heads/+x"), more);
    assert_eq!(rev(&remote, "refs/heads/x"), theirs_x);
}

#[tokio::test]
async fn a_tag_shadowing_the_branch_name_still_pushes_the_branch() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let old = rev(&a, "HEAD");
    a.git(&["tag", "main", &old]);
    let ours = a.commit("c.txt", "c\n", "ours");
    let plan = plan_push(&repo(&a), None, false).unwrap();
    assert_eq!(
        args(&plan),
        [net(&[
            "push",
            "--progress",
            "--",
            "origin",
            "refs/heads/main:refs/heads/main"
        ])]
    );
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&remote, "refs/heads/main"), ours);
    assert!(
        remote
            .try_git(&["rev-parse", "-q", "--verify", "refs/tags/main"])
            .is_err(),
        "the tag is not pushed"
    );
}

#[tokio::test]
async fn push_non_fast_forward_is_push_rejected() {
    let (remote, a, _ours, theirs) = diverged();
    let plan = plan_push(&repo(&a), None, false).unwrap();
    // Not fetched yet: git says "(fetch first)".
    let out = run_failing(&a, &plan).await;
    assert!(out.contains("(fetch first)"), "{out}");
    assert_kind(OpKind::Push, &out, ErrorKind::PushRejected);
    // Fetched: git says "(non-fast-forward)".
    a.git(&["fetch", "-q", "origin"]);
    let out = run_failing(&a, &plan_push(&repo(&a), None, false).unwrap()).await;
    assert!(out.contains("(non-fast-forward)"), "{out}");
    assert_kind(OpKind::Push, &out, ErrorKind::PushRejected);
    assert_eq!(rev(&remote, "main"), theirs);
}

#[tokio::test]
async fn force_with_lease_overwrites_and_counts_remote_only_commits() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    push_from(&b, "b1.txt", "1\n");
    push_from(&b, "b2.txt", "2\n");
    a.git(&["fetch", "-q", "origin"]);
    let ours = a.commit("c.txt", "c\n", "ours");
    let lease = rev(&a, "origin/main");
    let plan = plan_push(&repo(&a), None, true).unwrap();
    assert_eq!(
        args(&plan),
        [net(&[
            "push",
            "--progress",
            &format!("--force-with-lease=refs/heads/main:{lease}"),
            "--",
            "origin",
            "refs/heads/main:refs/heads/main"
        ])]
    );
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::OverwriteRemote {
            remote: "origin".into(),
            branch: "main".into(),
            commits: 2
        })
    );
    run(&a, &plan).await.unwrap();
    assert_eq!(rev(&remote, "main"), ours);
}

#[tokio::test]
async fn force_with_lease_after_the_remote_moved_is_stale_lease() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    a.commit("c.txt", "c\n", "ours");
    let stale = rev(&a, "origin/main");
    let plan = plan_push(&repo(&a), None, true).unwrap();
    assert_eq!(
        plan.invocations[0].args[4],
        format!("--force-with-lease=refs/heads/main:{stale}")
    );
    // Our remote-tracking ref has nothing we lack: no commit is known to be lost.
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::OverwriteRemote {
            remote: "origin".into(),
            branch: "main".into(),
            commits: 0
        })
    );
    // Another clone pushes after the preview; we never fetch.
    let theirs = push_from(&b, "b.txt", "b\n");
    let out = run_failing(&a, &plan).await;
    assert!(out.contains("(stale info)"), "{out}");
    assert_kind(OpKind::Push, &out, ErrorKind::StaleLease);
    assert_eq!(rev(&remote, "main"), theirs);
}

#[tokio::test]
async fn risky_overwrite_remote_is_camel_case_on_the_wire() {
    let v = serde_json::to_value(RiskyConsequence::OverwriteRemote {
        remote: "origin".into(),
        branch: "main".into(),
        commits: 3,
    })
    .unwrap();
    assert_eq!(
        v,
        serde_json::json!({"kind": "overwriteRemote", "remote": "origin", "branch": "main", "commits": 3})
    );
    let v = serde_json::to_value(RiskyConsequence::AbortRebase {
        changed: 2,
        conflicted: 1,
    })
    .unwrap();
    assert_eq!(
        v,
        serde_json::json!({"kind": "abortRebase", "changed": 2, "conflicted": 1})
    );
}

// ---- remotes -------------------------------------------------------------------------

#[tokio::test]
async fn add_and_remove_a_remote_with_a_slash() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let url = file_url(remote.path());
    let plan = plan_add_remote(&repo(&a), "team/alpha", &url).unwrap();
    assert_eq!(plan.kind, OpKind::Remote);
    assert_eq!(args(&plan), [["remote", "add", "--", "team/alpha", &url]]);
    assert!(plan.risky.is_none());
    run(&a, &plan).await.unwrap();
    assert_eq!(a.git(&["config", "remote.team/alpha.url"]), url);
    run(&a, &plan_fetch_all(&repo(&a)).unwrap()).await.unwrap();
    assert_eq!(
        rev(&a, "refs/remotes/team/alpha/main"),
        rev(&a, "origin/main")
    );

    let plan = plan_remove_remote(&repo(&a), "team/alpha").unwrap();
    assert_eq!(plan.kind, OpKind::Remote);
    assert_eq!(args(&plan), [["remote", "remove", "--", "team/alpha"]]);
    assert!(plan.risky.is_none());
    run(&a, &plan).await.unwrap();
    assert_eq!(a.git(&["remote"]), "origin");
    assert!(a
        .try_git(&[
            "rev-parse",
            "-q",
            "--verify",
            "refs/remotes/team/alpha/main"
        ])
        .is_err());
}

#[tokio::test]
async fn remote_names_and_urls_are_validated() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let r = repo(&a);
    let url = path_str(remote.path());
    for bad in [
        "", "-x", "/a", "a/", "a..b", "a b", "a:b", "x.lock", "a\u{7}",
    ] {
        assert_eq!(
            rejected(plan_add_remote(&r, bad, &url)),
            ErrorKind::InvalidRefName,
            "{bad:?}"
        );
    }
    assert_eq!(
        rejected(plan_add_remote(&r, "origin", &url)),
        ErrorKind::RefExists
    );
    for bad in ["", "-u", "ext::sh -c x", "EXT::x", "a\u{7}b"] {
        assert_eq!(
            rejected(plan_add_remote(&r, "new", bad)),
            ErrorKind::InvalidUrl,
            "{bad:?}"
        );
    }
    assert_eq!(
        rejected(plan_remove_remote(&r, "nope")),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_remove_remote(&r, "-x")),
        ErrorKind::RefNotFound
    );
}

#[tokio::test]
async fn remote_plans_need_an_idle_repo() {
    let (remote, b, _, _) = conflicting_rebase();
    let r = repo(&b);
    let url = path_str(remote.path());
    assert_eq!(
        rejected(plan_add_remote(&r, "new", &url)),
        ErrorKind::OperationInProgress
    );
    assert_eq!(
        rejected(plan_remove_remote(&r, "origin")),
        ErrorKind::OperationInProgress
    );
    assert_eq!(rejected(plan_fetch_all(&r)), ErrorKind::OperationInProgress);
    assert_eq!(
        rejected(plan_remember_pull(&r, true)),
        ErrorKind::OperationInProgress
    );
}

#[test]
fn command_preview_masks_url_passwords_but_the_invocation_keeps_them() {
    let dir = tempfile::tempdir().unwrap();
    let (plan, _cd) = plan_clone("https://u:s3cret@h/r.git", &dir.path().join("r"), true).unwrap();
    let shown = serde_json::to_string(&plan.view()).unwrap();
    assert!(!shown.contains("s3cret"), "{shown}");
    assert!(plan.invocations[0]
        .args
        .iter()
        .any(|a| a.contains("s3cret")));
}

// ---- check_url -----------------------------------------------------------------------

#[test]
fn check_url_table() {
    for ok in [
        "https://h/r.git",
        "http://h/r.git",
        "ssh://git@h/r.git",
        "git://h/r.git",
        "file:///tmp/r.git",
        "git@h:r.git",
        "/tmp/a b/ç",
        "../relative/repo",
        "https://u:s3cret@host/r.git",
    ] {
        assert!(check_url(ok).is_ok(), "{ok:?} should be accepted");
    }
    for bad in [
        "",
        "-u",
        "--upload-pack=x",
        "ext::sh -c x",
        "EXT::x",
        "Ext::x",
        "a\u{7}b",
        "https://h/r\n.git",
        "https://h/\u{7f}",
    ] {
        let e = check_url(bad).expect_err(bad);
        assert_eq!(e.kind(), ErrorKind::InvalidUrl, "{bad:?}");
    }
    // The message never repeats the URL (it may hold a password).
    let e = check_url("ext::u:s3cret@h").unwrap_err();
    assert!(!e.to_string().contains("s3cret"), "{e}");
}

// ---- clone ---------------------------------------------------------------------------

#[tokio::test]
async fn clone_into_a_new_directory() {
    let remote = remote_with_commit();
    let parent = tempfile::tempdir().unwrap();
    let dest = parent.path().join("new clone");
    let url = file_url(remote.path());
    let (plan, cd) = plan_clone(&url, &dest, true).unwrap();
    assert_eq!(plan.kind, OpKind::Clone);
    assert_eq!(
        args(&plan),
        [net(&["clone", "--progress", "--", &url, &path_str(&dest)])]
    );
    assert!(plan.risky.is_none());
    assert_eq!(cd.path, dest);
    assert!(cd.created_by_us);
    run_unbound(parent.path(), &plan).await.unwrap();
    let cloned = open(&dest).unwrap();
    assert!(cloned
        .refs()
        .unwrap()
        .local
        .iter()
        .any(|b| b.name == "main"));
    assert_eq!(std::fs::read_to_string(dest.join("a.txt")).unwrap(), "a\n");
}

#[tokio::test]
async fn clone_into_an_existing_empty_directory() {
    let remote = remote_with_commit();
    let dest = tempfile::tempdir().unwrap();
    let url = path_str(remote.path());
    let (plan, cd) = plan_clone(&url, dest.path(), true).unwrap();
    assert!(!cd.created_by_us);
    run_unbound(dest.path(), &plan).await.unwrap();
    assert!(dest.path().join("a.txt").exists());
}

#[tokio::test]
async fn clone_refuses_occupied_destinations_and_bad_input() {
    let remote = remote_with_commit();
    let url = path_str(remote.path());
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("file"), "x").unwrap();
    assert_eq!(
        rejected(plan_clone(&url, dir.path(), true)),
        ErrorKind::DestinationNotEmpty,
        "non-empty directory"
    );
    assert_eq!(
        rejected(plan_clone(&url, &dir.path().join("file"), true)),
        ErrorKind::DestinationNotEmpty,
        "a file"
    );
    // Inside some repository's `.git` directory, even where nothing exists yet.
    let inside = remote_with_commit();
    let a = clone_of(&inside);
    let e = plan_clone(&url, &a.path().join(".git").join("x").join("y"), false)
        .expect_err("inside .git");
    assert_eq!(e.kind(), ErrorKind::DestinationNotEmpty);
    assert!(e.to_string().contains(".git"), "{e}");
    assert_eq!(
        rejected(plan_clone(&url, &a.path().join(".git"), false)),
        ErrorKind::DestinationNotEmpty
    );

    assert_eq!(
        rejected(plan_clone(&url, Path::new("relative/dir"), false)),
        ErrorKind::InvalidPath
    );
    assert_eq!(
        rejected(plan_clone(
            &url,
            &dir.path().join("missing").join("x"),
            true
        )),
        ErrorKind::InvalidPath,
        "the parent must exist"
    );
    assert!(plan_clone(&url, &dir.path().join("missing").join("x"), false).is_ok());
    for bad in ["-u", "ext::sh -c x", ""] {
        assert_eq!(
            rejected(plan_clone(bad, &dir.path().join("new"), true)),
            ErrorKind::InvalidUrl
        );
    }
}

#[tokio::test]
async fn clone_of_a_missing_repository_is_repo_not_found() {
    cli();
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("nope");
    let (plan, _) = plan_clone(&path_str(&missing), &dir.path().join("dest"), true).unwrap();
    let out = run_unbound(dir.path(), &plan).await.unwrap_err();
    assert_kind(OpKind::Clone, &out, ErrorKind::RepoNotFound);
}

#[cfg(unix)]
#[tokio::test]
async fn credentials_in_a_clone_url_never_reach_the_command_log() {
    use ggit_core::cli::StreamOpts;
    let dir = tempfile::tempdir().unwrap();
    let fake = dir.path().join("git");
    ggit_core::testing::write_executable(&fake, "#!/bin/sh\nexit 0\n");
    let sink = Arc::new(VecSink::default());
    let cli = GitCli::with_path(fake, sink.clone());
    let url = "https://u:s3cret@host/r.git";
    let (plan, _) = plan_clone(url, &dir.path().join("r"), true).unwrap();
    let inv = &plan.invocations[0];
    assert!(inv.args.iter().any(|a| a == url), "git itself gets the URL");
    cli.run_invocation(dir.path(), inv, None).await.unwrap();
    cli.run_in_repo(dir.path(), inv, None).await.unwrap();
    cli.run_streaming(None, inv, StreamOpts::default(), |_| {})
        .await
        .unwrap();
    let log = sink.0.lock().unwrap();
    assert_eq!(log.len(), 3);
    for entry in log.iter() {
        assert!(!format!("{entry:?}").contains("s3cret"), "{entry:?}");
        assert!(
            entry.args.iter().any(|a| a == "https://u:***@host/r.git"),
            "{:?}",
            entry.args
        );
    }
}

#[tokio::test]
async fn clone_destination_recheck_catches_a_destination_that_appeared() {
    cli();
    let url = "https://h/r.git";
    let dir = tempfile::tempdir().unwrap();

    // Absent at planning time: it must still be absent.
    let fresh = dir.path().join("fresh");
    let (_, cd) = plan_clone(url, &fresh, true).unwrap();
    assert!(cd.created_by_us);
    cd.recheck().unwrap();
    std::fs::create_dir(&fresh).unwrap();
    assert_eq!(
        rejected(cd.recheck()),
        ErrorKind::DestinationNotEmpty,
        "now exists, empty"
    );
    std::fs::write(fresh.join("mine"), "x").unwrap();
    assert_eq!(
        rejected(cd.recheck()),
        ErrorKind::DestinationNotEmpty,
        "now exists, full"
    );
    assert!(fresh.join("mine").exists(), "recheck never touches it");

    // An empty directory at planning time: it must still be an empty directory.
    let empty = dir.path().join("empty");
    std::fs::create_dir(&empty).unwrap();
    let (_, cd) = plan_clone(url, &empty, true).unwrap();
    assert!(!cd.created_by_us);
    cd.recheck().unwrap();
    std::fs::write(empty.join("mine"), "x").unwrap();
    assert_eq!(
        rejected(cd.recheck()),
        ErrorKind::DestinationNotEmpty,
        "filled"
    );
    std::fs::remove_file(empty.join("mine")).unwrap();
    cd.recheck().unwrap();
    std::fs::remove_dir(&empty).unwrap();
    std::fs::write(&empty, "x").unwrap();
    assert_eq!(
        rejected(cd.recheck()),
        ErrorKind::DestinationNotEmpty,
        "now a file"
    );
    std::fs::remove_file(&empty).unwrap();
    assert_eq!(
        rejected(cd.recheck()),
        ErrorKind::DestinationNotEmpty,
        "now gone"
    );
}

// ---- init ----------------------------------------------------------------------------

#[tokio::test]
async fn init_a_new_directory() {
    cli();
    let parent = tempfile::tempdir().unwrap();
    let dir = parent.path().join("fresh");
    let plan = plan_init(&dir).unwrap();
    assert_eq!(plan.kind, OpKind::Init);
    assert_eq!(args(&plan), [["init", "--", &path_str(&dir)]]);
    assert!(plan.risky.is_none());
    run_unbound(parent.path(), &plan).await.unwrap();
    assert!(open(&dir).is_ok());
    // An existing, non-repository directory is fine too.
    let plain = tempfile::tempdir().unwrap();
    let plan = plan_init(plain.path()).unwrap();
    run_unbound(plain.path(), &plan).await.unwrap();
    assert!(plain.path().join(".git").is_dir());
}

#[tokio::test]
async fn init_refuses_an_existing_repository() {
    cli();
    let t = TestRepo::new();
    assert_eq!(rejected(plan_init(t.path())), ErrorKind::AlreadyRepository);
    let bare = TestRepo::new_bare();
    assert_eq!(
        rejected(plan_init(bare.path())),
        ErrorKind::AlreadyRepository
    );
    assert_eq!(
        rejected(plan_init(Path::new("relative"))),
        ErrorKind::InvalidPath
    );
}

// ---- rebase abort --------------------------------------------------------------------

/// `b` stopped in a conflicting `git pull --rebase`; returns the remote, `b`, `b`'s
/// commit before the pull, and the remote's commit.
fn conflicting_rebase() -> (TestRepo, TestRepo, String, String) {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    let theirs = push_from(&a, "a.txt", "theirs\n");
    let ours = b.commit("a.txt", "ours\n", "ours");
    assert!(b.try_git(&["pull", "-q", "--rebase"]).is_err());
    (remote, b, ours, theirs)
}

#[tokio::test]
async fn rebase_abort_restores_head() {
    let (_remote, b, ours, _theirs) = conflicting_rebase();
    let plan = plan_rebase_abort(&repo(&b)).unwrap();
    assert_eq!(plan.kind, OpKind::Merge);
    assert_eq!(args(&plan), [["rebase", "--abort"]]);
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::AbortRebase {
            changed: 1,
            conflicted: 1
        })
    );
    run(&b, &plan).await.unwrap();
    assert_eq!(rev(&b, "HEAD"), ours);
    assert_eq!(b.git(&["symbolic-ref", "HEAD"]), "refs/heads/main");
    assert_eq!(b.git(&["status", "--porcelain"]), "");
    assert_eq!(
        rejected(plan_rebase_abort(&repo(&b))),
        ErrorKind::NotRebasing
    );
}

#[tokio::test]
async fn rebase_abort_needs_a_rebase() {
    let remote = remote_with_commit();
    let a = clone_of(&remote);
    let b = clone_of(&remote);
    assert_eq!(
        rejected(plan_rebase_abort(&repo(&a))),
        ErrorKind::NotRebasing
    );
    // A merge in progress is not a rebase.
    push_from(&b, "a.txt", "theirs\n");
    a.commit("a.txt", "ours\n", "ours");
    assert!(a.try_git(&["pull", "-q", "--no-rebase"]).is_err());
    assert_eq!(
        rejected(plan_rebase_abort(&repo(&a))),
        ErrorKind::NotRebasing
    );
}

// ---- classification ------------------------------------------------------------------

#[test]
fn network_failures_are_classified() {
    use ErrorKind as K;
    let cases: &[(OpKind, &str, ErrorKind)] = &[
        (
            OpKind::Fetch,
            "remote: Invalid username or password.\nfatal: Authentication failed for 'https://h/r.git/'\n",
            K::AuthFailed,
        ),
        (
            OpKind::Push,
            "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n",
            K::AuthFailed,
        ),
        (
            OpKind::Clone,
            "Cloning into 'r'...\nfatal: could not read Username for 'https://h': terminal prompts disabled\n",
            K::AuthFailed,
        ),
        (
            OpKind::Pull,
            "error: unable to read askpass response from '/x/ggit-askpass'\nfatal: could not read Password for 'https://bob@example.com': terminal prompts disabled\n",
            K::AuthFailed,
        ),
        (
            OpKind::Fetch,
            "Host key verification failed.\nfatal: Could not read from remote repository.\n",
            K::AuthFailed,
        ),
        (
            OpKind::Pull,
            "fatal: unable to access 'https://nope.invalid/r.git/': Could not resolve host: nope.invalid\n",
            K::HostUnreachable,
        ),
        (
            OpKind::Fetch,
            "ssh: Could not resolve hostname nope: nodename nor servname provided, or not known\nfatal: Could not read from remote repository.\n",
            K::HostUnreachable,
        ),
        (
            OpKind::Push,
            "ssh: connect to host h port 22: Connection refused\n",
            K::HostUnreachable,
        ),
        (
            OpKind::Clone,
            "ssh: connect to host h port 22: Connection timed out\n",
            K::HostUnreachable,
        ),
        (
            OpKind::Clone,
            "Cloning into 'r'...\nremote: Repository not found.\nfatal: repository 'https://h/r.git/' not found\n",
            K::RepoNotFound,
        ),
        (
            OpKind::Fetch,
            "ERROR: Repository not found.\nfatal: Could not read from remote repository.\n",
            K::RepoNotFound,
        ),
        (
            OpKind::Pull,
            "fatal: 'nope' does not appear to be a git repository\nfatal: Could not read from remote repository.\n",
            K::RepoNotFound,
        ),
        (
            OpKind::Clone,
            "fatal: destination path 'r' already exists and is not an empty directory.\n",
            K::DestinationNotEmpty,
        ),
        (
            OpKind::Pull,
            "Auto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt\n",
            K::MergeConflict,
        ),
        (
            OpKind::Remote,
            "error: remote origin already exists.\n",
            K::RefExists,
        ),
    ];
    for (kind, output, expected) in cases {
        assert_eq!(
            classify_error(*kind, output),
            Some(*expected),
            "{kind:?}: {output}"
        );
    }
    let unknown: &[(OpKind, &str)] = &[
        // Mid-line mentions (a hook's chatter) are not git's own message.
        (
            OpKind::Push,
            "remote: hint: Authentication failed earlier\n",
        ),
        (
            OpKind::Fetch,
            "remote: see the wiki: Repository not found pages\n",
        ),
        (OpKind::Push, "remote: note: stale info\n"),
        // Kinds only recognize their own command's failures.
        (OpKind::Commit, "fatal: Authentication failed for 'x'\n"),
        (OpKind::Init, "fatal: Authentication failed for 'x'\n"),
        (
            OpKind::Fetch,
            " ! [rejected]        main -> main (non-fast-forward)\n",
        ),
    ];
    for (kind, output) in unknown {
        assert_eq!(classify_error(*kind, output), None, "{kind:?}: {output}");
    }
}
