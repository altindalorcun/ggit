//! Stash and merge plans, executed against real repositories. The oracle is git itself.

use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli};
use ggit_core::diff::{stash_detail, stash_file_diff, FileStatus};
use ggit_core::error::{ErrorKind, GitError};
use ggit_core::ops::{
    classify_error, execute, plan_merge, plan_merge_abort, plan_stash_apply, plan_stash_drop,
    plan_stash_pop, plan_stash_push, OpKind, OpPlan, RiskyConsequence,
};
use ggit_core::repo::{open, RepoError, RepoOperation};
use ggit_core::testing::TestRepo;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Once};

#[derive(Default)]
struct VecSink(Mutex<Vec<CommandLogEntry>>);

impl CommandSink for VecSink {
    fn record(&self, entry: CommandLogEntry) {
        self.0.lock().unwrap().push(entry);
    }
}

fn empty_config() -> PathBuf {
    PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("ops-stash-merge-empty-gitconfig")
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

fn test_repo() -> TestRepo {
    let t = TestRepo::new();
    t.git(&["config", "user.name", "Test"]);
    t.git(&["config", "user.email", "test@example.com"]);
    t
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

fn args(plan: &OpPlan) -> Vec<Vec<&str>> {
    plan.invocations
        .iter()
        .map(|i| i.args.iter().map(String::as_str).collect())
        .collect()
}

fn rejected(r: Result<OpPlan, RepoError>) -> ErrorKind {
    r.expect_err("expected the builder to refuse").kind()
}

fn stash_id(t: &TestRepo, index: u32) -> String {
    t.git(&["rev-parse", &format!("stash@{{{index}}}")])
        .trim()
        .to_string()
}

fn porcelain(t: &TestRepo) -> String {
    t.git(&["status", "--porcelain"])
}

// ---- stash push ----------------------------------------------------------------------

#[tokio::test]
async fn stash_push_with_message() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    t.write("a.txt", "changed");
    let repo = open(t.path()).unwrap();
    let plan = plan_stash_push(&repo, Some("my work"), false).unwrap();
    assert_eq!(plan.kind, OpKind::Stash);
    assert_eq!(args(&plan), [["stash", "push", "-m", "my work"]]);
    assert!(plan.risky.is_none());
    run(&t, &plan).await.unwrap();
    assert_eq!(porcelain(&t), "");
    let stashes = open(t.path()).unwrap().refs().unwrap().stashes;
    assert_eq!(stashes.len(), 1);
    assert!(stashes[0].message.ends_with("my work"), "{:?}", stashes[0]);
}

#[tokio::test]
async fn stash_push_message_is_one_clean_line_and_dash_is_data() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    t.write("a.txt", "changed");
    let repo = open(t.path()).unwrap();
    let plan = plan_stash_push(&repo, Some("  one\ntwo\r\x07three \n"), false).unwrap();
    assert_eq!(args(&plan), [["stash", "push", "-m", "one two  three"]]);
    let blank = plan_stash_push(&repo, Some(" \n\t "), false).unwrap();
    assert_eq!(args(&blank), [["stash", "push"]]);

    let plan = plan_stash_push(&repo, Some("--all"), false).unwrap();
    assert_eq!(args(&plan), [["stash", "push", "-m", "--all"]]);
    run(&t, &plan).await.unwrap();
    let stashes = open(t.path()).unwrap().refs().unwrap().stashes;
    assert!(stashes[0].message.ends_with("--all"), "{:?}", stashes[0]);
}

#[tokio::test]
async fn stash_push_include_untracked_stashes_new_files() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    t.write("new.txt", "n");
    let repo = open(t.path()).unwrap();
    // Without -u an untracked file alone is nothing to stash.
    assert_eq!(
        rejected(plan_stash_push(&repo, None, false)),
        ErrorKind::NothingToStash
    );
    let plan = plan_stash_push(&repo, None, true).unwrap();
    assert_eq!(args(&plan), [["stash", "push", "-u"]]);
    run(&t, &plan).await.unwrap();
    assert_eq!(porcelain(&t), "");
}

#[test]
fn stash_push_on_clean_tree_is_nothing_to_stash() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_stash_push(&repo, Some("x"), true)),
        ErrorKind::NothingToStash
    );
}

#[test]
fn stash_push_refuses_during_a_merge() {
    let t = conflicting_merge_repo();
    t.try_git(&["merge", "feat"]).unwrap_err();
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_stash_push(&repo, None, false)),
        ErrorKind::OperationInProgress
    );
}

// ---- apply / pop / drop --------------------------------------------------------------

#[tokio::test]
async fn apply_keeps_the_stash_and_pop_removes_it() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    t.stash("a.txt", "one", "one");
    let id = stash_id(&t, 0);
    let repo = open(t.path()).unwrap();

    let apply = plan_stash_apply(&repo, 0, &id).unwrap();
    assert_eq!(apply.kind, OpKind::Stash);
    assert_eq!(args(&apply), [["stash", "apply", "stash@{0}"]]);
    assert!(apply.risky.is_none());
    run(&t, &apply).await.unwrap();
    assert!(porcelain(&t).contains("a.txt"));
    assert_eq!(open(t.path()).unwrap().refs().unwrap().stashes.len(), 1);

    t.git(&["checkout", "--", "a.txt"]);
    let pop = plan_stash_pop(&repo, 0, &id).unwrap();
    assert_eq!(args(&pop), [["stash", "pop", "stash@{0}"]]);
    assert!(pop.risky.is_none());
    run(&t, &pop).await.unwrap();
    assert!(porcelain(&t).contains("a.txt"));
    assert!(open(t.path()).unwrap().refs().unwrap().stashes.is_empty());
}

#[tokio::test]
async fn drop_is_risky_with_the_changed_path_count() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    t.commit("b.txt", "b", "second");
    t.write("a.txt", "a2");
    t.write("b.txt", "b2");
    t.write("new.txt", "n");
    t.git(&["stash", "push", "-q", "-u", "-m", "three files"]);
    let id = stash_id(&t, 0);
    let repo = open(t.path()).unwrap();
    let plan = plan_stash_drop(&repo, 0, &id).unwrap();
    assert_eq!(args(&plan), [["stash", "drop", "stash@{0}"]]);
    let Some(RiskyConsequence::DropStash {
        index,
        message,
        files,
    }) = plan.risky.clone()
    else {
        panic!("expected DropStash, got {:?}", plan.risky);
    };
    assert_eq!(index, 0);
    assert!(message.ends_with("three files"), "{message}");
    assert_eq!(files, 3);
    run(&t, &plan).await.unwrap();
    assert!(open(t.path()).unwrap().refs().unwrap().stashes.is_empty());
}

#[test]
fn stash_detail_shows_untracked_files_and_agrees_with_the_drop_count() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "first");
    t.write("a.txt", "a2\n");
    t.write("new.txt", "one\ntwo\n");
    t.write("dir/deep.txt", "d\n");
    t.git(&["stash", "push", "-q", "-u", "-m", "with untracked"]);
    let id = stash_id(&t, 0);
    let repo = open(t.path()).unwrap();

    let d = stash_detail(&repo, &id).unwrap();
    let files: Vec<(&str, FileStatus)> = d
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.status))
        .collect();
    assert_eq!(
        files,
        [
            ("a.txt", FileStatus::Modified),
            ("dir/deep.txt", FileStatus::Added),
            ("new.txt", FileStatus::Added),
        ]
    );
    let new = d.files.iter().find(|f| f.path == "new.txt").unwrap();
    assert_eq!((new.additions, new.deletions), (2, 0));

    let Some(RiskyConsequence::DropStash { files, .. }) =
        plan_stash_drop(&repo, 0, &id).unwrap().risky
    else {
        panic!("expected DropStash");
    };
    assert_eq!(files as usize, d.files.len());

    let diff = stash_file_diff(&repo, &id, "new.txt").unwrap();
    let added: Vec<&str> = diff.hunks[0]
        .lines
        .iter()
        .map(|l| l.text.as_str())
        .collect();
    assert_eq!(added, ["one", "two"]);
    assert_eq!(stash_file_diff(&repo, &id, "a.txt").unwrap().hunks.len(), 1);
    assert!(stash_file_diff(&repo, &id, "missing.txt").is_err());

    // A stash without untracked files is its first-parent diff.
    t.write("a.txt", "a3\n");
    t.git(&["stash", "push", "-q", "-m", "tracked only"]);
    let plain = stash_detail(&repo, &stash_id(&t, 0)).unwrap();
    assert_eq!(plain.files.len(), 1);
}

#[test]
fn stale_stash_index_is_ref_not_found() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    t.stash("a.txt", "one", "first stash");
    let id_a = stash_id(&t, 0);
    t.stash("a.txt", "two", "second stash");
    assert_eq!(stash_id(&t, 1), id_a);
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_stash_drop(&repo, 0, &id_a)),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_stash_pop(&repo, 0, &id_a)),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_stash_apply(&repo, 5, &id_a)),
        ErrorKind::RefNotFound
    );
    assert!(plan_stash_drop(&repo, 1, &id_a).is_ok());
}

#[tokio::test]
async fn pop_conflict_is_classified_from_real_git_and_keeps_the_stash() {
    let t = test_repo();
    t.commit("a.txt", "base\n", "first");
    t.stash("a.txt", "stashed\n", "s");
    t.commit("a.txt", "diverged\n", "second");
    let id = stash_id(&t, 0);
    let repo = open(t.path()).unwrap();
    let plan = plan_stash_pop(&repo, 0, &id).unwrap();
    let text = run_failing(&t, &plan).await;
    assert_eq!(
        classify_error(OpKind::Stash, &text),
        Some(ErrorKind::StashConflict),
        "{text}"
    );
    assert_eq!(open(t.path()).unwrap().refs().unwrap().stashes.len(), 1);
}

#[tokio::test]
async fn modify_delete_pop_is_a_conflict_even_with_only_stdout() {
    let t = test_repo();
    t.commit("a.txt", "base\n", "first");
    t.stash("a.txt", "stashed\n", "s");
    t.git(&["rm", "-q", "a.txt"]);
    t.git(&["commit", "-q", "-m", "delete a"]);
    let id = stash_id(&t, 0);
    let repo = open(t.path()).unwrap();
    let plan = plan_stash_pop(&repo, 0, &id).unwrap();
    let text = run_failing(&t, &plan).await;
    // git reports this conflict on stdout, so the failure text starts with it.
    assert!(text.starts_with("CONFLICT (modify/delete)"), "{text}");
    assert_eq!(
        classify_error(OpKind::Stash, &text),
        Some(ErrorKind::StashConflict),
        "{text}"
    );
    // Applied: the stashed version is in the working tree, and the stash is kept.
    assert_eq!(
        std::fs::read_to_string(t.path().join("a.txt")).unwrap(),
        "stashed\n"
    );
    assert_eq!(open(t.path()).unwrap().refs().unwrap().stashes.len(), 1);
}

#[tokio::test]
async fn pop_over_a_local_edit_is_blocked_and_applies_nothing() {
    let t = test_repo();
    t.commit("a.txt", "base\n", "first");
    t.stash("a.txt", "stashed\n", "s");
    t.write("a.txt", "local edit\n");
    let id = stash_id(&t, 0);
    let repo = open(t.path()).unwrap();
    let plan = plan_stash_pop(&repo, 0, &id).unwrap();
    let text = run_failing(&t, &plan).await;
    assert_eq!(
        classify_error(OpKind::Stash, &text),
        Some(ErrorKind::StashBlocked),
        "{text}"
    );
    // Nothing applied: the local edit is untouched, and the stash is kept.
    assert_eq!(
        std::fs::read_to_string(t.path().join("a.txt")).unwrap(),
        "local edit\n"
    );
    assert_eq!(open(t.path()).unwrap().refs().unwrap().stashes.len(), 1);
}

// ---- merge ---------------------------------------------------------------------------

fn diverged_repo() -> TestRepo {
    let t = test_repo();
    t.commit("a.txt", "a", "base");
    t.branch("feat");
    t.commit("b.txt", "b", "on main");
    t.checkout("feat");
    t.commit("c.txt", "c", "on feat");
    t.checkout("main");
    t
}

fn conflicting_merge_repo() -> TestRepo {
    let t = test_repo();
    t.commit("a.txt", "base\n", "base");
    t.branch("feat");
    t.commit("a.txt", "main\n", "on main");
    t.checkout("feat");
    t.commit("a.txt", "feat\n", "on feat");
    t.checkout("main");
    t
}

#[tokio::test]
async fn merge_fast_forwards_when_possible() {
    let t = test_repo();
    t.commit("a.txt", "a", "base");
    t.branch("feat");
    t.checkout("feat");
    let tip = t.commit("b.txt", "b", "on feat");
    t.checkout("main");
    let repo = open(t.path()).unwrap();
    let plan = plan_merge(&repo, "refs/heads/feat").unwrap();
    assert_eq!(plan.kind, OpKind::Merge);
    assert_eq!(
        args(&plan),
        [[
            "-c",
            "i18n.commitEncoding=UTF-8",
            "merge",
            "--no-edit",
            "feat"
        ]]
    );
    assert!(plan.risky.is_none());
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["rev-parse", "HEAD"]).trim(), tip);
    assert!(t.git(&["rev-list", "--merges", "HEAD"]).trim().is_empty());
}

#[tokio::test]
async fn diverged_merge_creates_a_merge_commit() {
    let t = diverged_repo();
    let repo = open(t.path()).unwrap();
    run(&t, &plan_merge(&repo, "refs/heads/feat").unwrap())
        .await
        .unwrap();
    assert_eq!(
        t.git(&["rev-list", "--parents", "-n1", "HEAD"])
            .split_whitespace()
            .count(),
        3
    );
    assert_eq!(
        t.git(&["log", "-1", "--format=%s"]).trim(),
        "Merge branch 'feat'"
    );
}

#[tokio::test]
async fn merge_keeps_the_full_name_when_the_short_one_is_ambiguous() {
    let t = diverged_repo();
    t.git(&["tag", "feat", "main"]);
    let repo = open(t.path()).unwrap();
    let plan = plan_merge(&repo, "refs/heads/feat").unwrap();
    assert_eq!(args(&plan)[0].last(), Some(&"refs/heads/feat"));
    run(&t, &plan).await.unwrap();
    assert_eq!(
        t.git(&["rev-list", "--merges", "-n1", "HEAD"])
            .lines()
            .count(),
        1
    );
}

#[tokio::test]
async fn merge_uses_the_full_name_when_a_branch_is_named_like_a_full_ref() {
    let t = diverged_repo();
    // A branch literally named `refs/heads/feat`, on its own commit.
    t.git(&["branch", "other", "feat~1"]);
    t.checkout("other");
    let odd_tip = t.commit("d.txt", "d", "on odd");
    t.git(&["branch", "refs/heads/feat"]);
    t.checkout("main");
    t.git(&["branch", "-D", "other"]);
    let repo = open(t.path()).unwrap();
    // `feat` itself is still safe to pass short...
    let plan = plan_merge(&repo, "refs/heads/feat").unwrap();
    assert_eq!(args(&plan)[0].last(), Some(&"feat"));
    // ... but the odd branch's short name is a full ref name, so the full one is used.
    let plan = plan_merge(&repo, "refs/heads/refs/heads/feat").unwrap();
    assert_eq!(args(&plan)[0].last(), Some(&"refs/heads/refs/heads/feat"));
    run(&t, &plan).await.unwrap();
    let parents = t.git(&["rev-list", "--parents", "-n1", "HEAD"]);
    assert!(
        parents.split_whitespace().any(|p| p == odd_tip),
        "{parents}"
    );
}

async fn second_parent(t: &TestRepo) -> String {
    let parents = t.git(&["rev-list", "--parents", "-n1", "HEAD"]);
    parents.split_whitespace().nth(2).unwrap().to_string()
}

#[tokio::test]
async fn merge_uses_the_full_name_for_pseudo_ref_lookalikes() {
    let t = diverged_repo();
    let feat = t.git(&["rev-parse", "feat"]).trim().to_string();
    t.git(&["branch", "head", "feat"]);
    let repo = open(t.path()).unwrap();
    let plan = plan_merge(&repo, "refs/heads/head").unwrap();
    assert_eq!(args(&plan)[0].last(), Some(&"refs/heads/head"));
    run(&t, &plan).await.unwrap();
    assert_eq!(second_parent(&t).await, feat);
}

#[tokio::test]
async fn merge_uses_the_full_name_when_a_local_branch_shadows_a_remote_one() {
    let t = diverged_repo();
    // The local branch `origin/feat` is `feat`; the remote-tracking one is another commit.
    t.git(&["branch", "origin/feat", "feat"]);
    t.git(&["branch", "tmp", "feat~1"]);
    t.checkout("tmp");
    let remote_tip = t.commit("r.txt", "r", "on remote");
    t.checkout("main");
    t.git(&["branch", "-D", "tmp"]);
    t.git(&["update-ref", "refs/remotes/origin/feat", &remote_tip]);
    let repo = open(t.path()).unwrap();
    let plan = plan_merge(&repo, "refs/remotes/origin/feat").unwrap();
    assert_eq!(args(&plan)[0].last(), Some(&"refs/remotes/origin/feat"));
    run(&t, &plan).await.unwrap();
    assert_eq!(second_parent(&t).await, remote_tip);
}

#[tokio::test]
async fn merging_a_remote_tracking_branch_names_it() {
    let t = diverged_repo();
    t.git(&["update-ref", "refs/remotes/origin/feat", "refs/heads/feat"]);
    t.git(&["branch", "-D", "feat"]);
    let repo = open(t.path()).unwrap();
    run(&t, &plan_merge(&repo, "refs/remotes/origin/feat").unwrap())
        .await
        .unwrap();
    assert_eq!(
        t.git(&["log", "-1", "--format=%s"]).trim(),
        "Merge remote-tracking branch 'origin/feat'"
    );
}

#[tokio::test]
async fn merging_own_branch_or_an_ancestor_is_up_to_date() {
    let t = test_repo();
    t.commit("a.txt", "a", "base");
    t.branch("old");
    let head = t.commit("b.txt", "b", "second");
    let repo = open(t.path()).unwrap();
    for source in ["refs/heads/main", "refs/heads/old"] {
        let plan = plan_merge(&repo, source).unwrap();
        run(&t, &plan).await.unwrap();
        assert_eq!(t.git(&["rev-parse", "HEAD"]).trim(), head);
    }
}

#[test]
fn merge_source_must_be_an_existing_branch_ref() {
    let t = diverged_repo();
    t.tag("v1", false);
    let repo = open(t.path()).unwrap();
    for bad in [
        "feat",
        "refs/heads/nope",
        "refs/tags/v1",
        "--abort",
        "HEAD",
        "refs/remotes/origin/nope",
    ] {
        assert_eq!(
            rejected(plan_merge(&repo, bad)),
            ErrorKind::RefNotFound,
            "{bad}"
        );
    }
}

#[tokio::test]
async fn conflicting_merge_enters_merging_state() {
    let t = conflicting_merge_repo();
    let repo = open(t.path()).unwrap();
    let plan = plan_merge(&repo, "refs/heads/feat").unwrap();
    let text = run_failing(&t, &plan).await;
    assert_eq!(
        classify_error(OpKind::Merge, &text),
        Some(ErrorKind::MergeConflict),
        "{text}"
    );
    let refs = open(t.path()).unwrap().refs().unwrap();
    assert_eq!(refs.operation, RepoOperation::Merging);
    assert_eq!(refs.conflicted_count, 1);
    // Another merge is refused while this one is unfinished.
    assert_eq!(
        rejected(plan_merge(&open(t.path()).unwrap(), "refs/heads/feat")),
        ErrorKind::OperationInProgress
    );
}

#[tokio::test]
async fn abort_restores_head_and_a_clean_status() {
    let t = conflicting_merge_repo();
    let head = t.git(&["rev-parse", "HEAD"]);
    let repo = open(t.path()).unwrap();
    run_failing(&t, &plan_merge(&repo, "refs/heads/feat").unwrap()).await;

    let repo = open(t.path()).unwrap();
    let plan = plan_merge_abort(&repo).unwrap();
    assert_eq!(plan.kind, OpKind::Merge);
    assert_eq!(args(&plan), [["merge", "--abort"]]);
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::AbortMerge {
            changed: 1,
            conflicted: 1
        })
    );
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(porcelain(&t), "");
}

#[tokio::test]
async fn abort_counts_resolved_and_merged_files_too() {
    let t = test_repo();
    t.commit("a.txt", "base\n", "base");
    t.branch("feat");
    t.commit("a.txt", "main\n", "on main");
    t.checkout("feat");
    t.commit("a.txt", "feat\n", "on feat");
    t.commit("c.txt", "c\n", "clean file on feat");
    t.checkout("main");
    let repo = open(t.path()).unwrap();
    run_failing(&t, &plan_merge(&repo, "refs/heads/feat").unwrap()).await;
    // Resolve every conflict, and edit one more tracked file.
    std::fs::write(t.path().join("a.txt"), "resolved\n").unwrap();
    t.git(&["add", "a.txt"]);
    std::fs::write(t.path().join("c.txt"), "edited\n").unwrap();
    std::fs::write(t.path().join("untracked.txt"), "u\n").unwrap();

    let plan = plan_merge_abort(&open(t.path()).unwrap()).unwrap();
    // a.txt (resolved) and c.txt (merged, then edited) differ from HEAD; the
    // untracked file is not touched by `git merge --abort`.
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::AbortMerge {
            changed: 2,
            conflicted: 0
        })
    );
}

#[test]
fn abort_when_not_merging_is_not_merging() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    let repo = open(t.path()).unwrap();
    assert_eq!(rejected(plan_merge_abort(&repo)), ErrorKind::NotMerging);
}
