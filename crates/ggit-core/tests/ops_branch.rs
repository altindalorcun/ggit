//! Branch, checkout and tag plans, executed against real repositories. The oracle is
//! git itself (`rev-parse`, `cat-file`, `for-each-ref`).

use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli};
use ggit_core::error::{ErrorKind, GitError};
use ggit_core::ops::{
    classify_error, execute, plan_checkout, plan_create_branch, plan_create_tag,
    plan_delete_branch, plan_delete_tag, plan_rename_branch, CheckoutTarget, OpKind, OpPlan,
    RiskyConsequence,
};
use ggit_core::repo::{open, RepoError};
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
    PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("ops-branch-empty-gitconfig")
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

fn args(plan: &OpPlan) -> Vec<Vec<&str>> {
    plan.invocations
        .iter()
        .map(|i| i.args.iter().map(String::as_str).collect())
        .collect()
}

fn kind(e: RepoError) -> ErrorKind {
    e.kind()
}

fn rejected(r: Result<OpPlan, RepoError>) -> ErrorKind {
    kind(r.expect_err("expected the builder to refuse"))
}

fn short(oid: &str) -> String {
    oid[..7].to_string()
}

// ---- create branch -------------------------------------------------------------------

#[tokio::test]
async fn create_branch_without_checkout_runs_git_branch() {
    let t = test_repo();
    let head = t.commit("a.txt", "a", "first");
    let repo = open(t.path()).unwrap();
    let plan = plan_create_branch(&repo, "feat", &head, false).unwrap();
    assert_eq!(plan.kind, OpKind::Branch);
    assert_eq!(args(&plan), [["branch", "feat", head.as_str()]]);
    assert!(plan.risky.is_none());
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["rev-parse", "feat"]), head);
    assert_eq!(t.git(&["symbolic-ref", "--short", "HEAD"]), "main");
}

#[tokio::test]
async fn create_branch_with_checkout_switches() {
    let t = test_repo();
    let head = t.commit("a.txt", "a", "first");
    let repo = open(t.path()).unwrap();
    let plan = plan_create_branch(&repo, "feat/x", &head, true).unwrap();
    assert_eq!(plan.kind, OpKind::Checkout);
    assert_eq!(args(&plan), [["switch", "-c", "feat/x", head.as_str()]]);
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["symbolic-ref", "--short", "HEAD"]), "feat/x");
}

#[tokio::test]
async fn create_branch_from_a_tag_resolves_the_peeled_commit() {
    let t = test_repo();
    let first = t.commit("a.txt", "a", "first");
    t.tag("v1", true);
    t.commit("b.txt", "b", "second");
    let repo = open(t.path()).unwrap();
    let plan = plan_create_branch(&repo, "from-tag", "refs/tags/v1", false).unwrap();
    assert_eq!(args(&plan), [["branch", "from-tag", first.as_str()]]);
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["rev-parse", "from-tag"]), first);
}

#[tokio::test]
async fn create_branch_from_a_detached_head() {
    let t = test_repo();
    let first = t.commit("a.txt", "a", "first");
    t.commit("b.txt", "b", "second");
    t.git(&["checkout", "-q", "--detach", &first]);
    let repo = open(t.path()).unwrap();
    let plan = plan_create_branch(&repo, "rescue", &first, true).unwrap();
    // The new branch keeps the detached commit, so nothing is left behind.
    assert!(plan.risky.is_none());
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["symbolic-ref", "--short", "HEAD"]), "rescue");
}

#[test]
fn create_branch_refusals() {
    let t = test_repo();
    let head = t.commit("a.txt", "a", "first");
    t.branch("taken");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_create_branch(&repo, "taken", &head, false)),
        ErrorKind::RefExists
    );
    assert_eq!(
        rejected(plan_create_branch(&repo, "-x", &head, false)),
        ErrorKind::InvalidRefName
    );
    assert_eq!(
        rejected(plan_create_branch(&repo, "bad name", &head, false)),
        ErrorKind::InvalidRefName
    );
    let missing = "1".repeat(40);
    assert_eq!(
        rejected(plan_create_branch(&repo, "n", &missing, false)),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_create_branch(&repo, "n", "refs/heads/nope", false)),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_create_branch(&repo, "n", "--all", false)),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_create_branch(&repo, "n", "main", false)),
        ErrorKind::RefNotFound,
        "a short ref name is not a full ref or an object id"
    );
}

// ---- checkout ------------------------------------------------------------------------

fn clone_with_remote_branch() -> (TestRepo, TestRepo) {
    let origin = test_repo();
    origin.commit("a.txt", "a", "first");
    origin.branch("feat");
    origin.checkout("feat");
    origin.commit("f.txt", "f", "feat work");
    origin.checkout("main");
    let local = origin.clone_to();
    local.git(&["config", "user.name", "Test"]);
    local.git(&["config", "user.email", "test@example.com"]);
    (origin, local)
}

#[tokio::test]
async fn checkout_local_branch_switches() {
    let t = test_repo();
    t.commit("a.txt", "a", "first");
    t.branch("other");
    let repo = open(t.path()).unwrap();
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Local {
            name: "other".into(),
        },
    )
    .unwrap();
    assert_eq!(plan.kind, OpKind::Checkout);
    assert_eq!(args(&plan), [["switch", "other"]]);
    assert!(plan.risky.is_none());
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["symbolic-ref", "--short", "HEAD"]), "other");
    assert_eq!(
        rejected(plan_checkout(
            &repo,
            CheckoutTarget::Local {
                name: "ghost".into()
            }
        )),
        ErrorKind::RefNotFound
    );
}

#[tokio::test]
async fn checkout_remote_branch_without_local_creates_a_tracking_branch() {
    let (_origin, local) = clone_with_remote_branch();
    let repo = open(local.path()).unwrap();
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Remote {
            full_name: "origin/feat".into(),
        },
    )
    .unwrap();
    // ggit names the local branch itself: git's own guess drops only the first path
    // component, which is wrong for remotes whose name contains `/`.
    assert_eq!(
        args(&plan),
        [["switch", "-c", "feat", "--track", "origin/feat"]]
    );
    run(&local, &plan).await.unwrap();
    assert_eq!(local.git(&["symbolic-ref", "--short", "HEAD"]), "feat");
    assert_eq!(
        local.git(&["rev-parse", "--abbrev-ref", "@{u}"]),
        "origin/feat"
    );
}

#[tokio::test]
async fn checkout_remote_branch_with_a_local_branch_switches_to_it() {
    let (_origin, local) = clone_with_remote_branch();
    local.git(&["branch", "feat", "main"]);
    let repo = open(local.path()).unwrap();
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Remote {
            full_name: "origin/feat".into(),
        },
    )
    .unwrap();
    assert_eq!(args(&plan), [["switch", "feat"]]);
    run(&local, &plan).await.unwrap();
    assert_eq!(local.git(&["symbolic-ref", "--short", "HEAD"]), "feat");
}

#[test]
fn checkout_remote_uses_the_longest_remote_prefix() {
    let src = test_repo();
    src.commit("a.txt", "a", "first");
    src.branch("feature/x");
    let t = test_repo();
    t.commit("b.txt", "b", "local");
    let url = src.path().to_string_lossy().into_owned();
    t.git(&["remote", "add", "team/alpha", &url]);
    t.git(&["fetch", "-q", "--all"]);
    let repo = open(t.path()).unwrap();
    // Splitting at the first `/` would give `team` + `alpha/feature/x`; the configured
    // remote `team/alpha` gives the branch `feature/x`.
    t.git(&["branch", "feature/x", "main"]);
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Remote {
            full_name: "team/alpha/feature/x".into(),
        },
    )
    .unwrap();
    assert_eq!(args(&plan), [["switch", "feature/x"]]);
    assert_eq!(
        rejected(plan_checkout(
            &repo,
            CheckoutTarget::Remote {
                full_name: "origin/none".into()
            }
        )),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_checkout(
            &repo,
            CheckoutTarget::Remote {
                full_name: "-evil".into()
            }
        )),
        ErrorKind::InvalidRefName
    );
}

#[tokio::test]
async fn checkout_remote_with_a_slash_in_its_name_keeps_the_branch_name() {
    let src = test_repo();
    src.commit("a.txt", "a", "first");
    src.branch("feature/x");
    let t = test_repo();
    t.commit("b.txt", "b", "local");
    let url = src.path().to_string_lossy().into_owned();
    t.git(&["remote", "add", "team/alpha", &url]);
    t.git(&["fetch", "-q", "--all"]);
    let repo = open(t.path()).unwrap();
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Remote {
            full_name: "team/alpha/feature/x".into(),
        },
    )
    .unwrap();
    assert_eq!(
        args(&plan),
        [[
            "switch",
            "-c",
            "feature/x",
            "--track",
            "team/alpha/feature/x"
        ]]
    );
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["symbolic-ref", "--short", "HEAD"]), "feature/x");
    assert_eq!(
        t.git(&["rev-parse", "--abbrev-ref", "@{u}"]),
        "team/alpha/feature/x"
    );
    assert!(t
        .try_git(&["rev-parse", "--verify", "refs/heads/alpha/feature/x"])
        .is_err());
}

#[tokio::test]
async fn checkout_detached_switches_to_the_commit() {
    let t = test_repo();
    let first = t.commit("a.txt", "a", "first");
    t.commit("b.txt", "b", "second");
    let repo = open(t.path()).unwrap();
    let plan = plan_checkout(&repo, CheckoutTarget::Detached { oid: first.clone() }).unwrap();
    assert_eq!(args(&plan), [["switch", "--detach", first.as_str()]]);
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["rev-parse", "HEAD"]), first);
    assert!(t.try_git(&["symbolic-ref", "HEAD"]).is_err());
    assert_eq!(
        rejected(plan_checkout(
            &repo,
            CheckoutTarget::Detached {
                oid: "--detach".into()
            }
        )),
        ErrorKind::RefNotFound
    );
}

#[tokio::test]
async fn checkout_with_a_conflicting_edit_fails_and_keeps_the_edit() {
    let t = test_repo();
    t.commit("a.txt", "base\n", "base");
    t.branch("other");
    t.checkout("other");
    t.commit("a.txt", "other\n", "other change");
    t.checkout("main");
    std::fs::write(t.path().join("a.txt"), "mine\n").unwrap();
    let repo = open(t.path()).unwrap();
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Local {
            name: "other".into(),
        },
    )
    .unwrap();
    let Err(GitError::Failed { stderr, .. }) = run(&t, &plan).await else {
        panic!("checkout should fail");
    };
    assert!(stderr.contains("a.txt"), "{stderr}");
    assert_eq!(
        classify_error(plan.kind, &stderr),
        Some(ErrorKind::CheckoutConflict)
    );
    assert_eq!(
        std::fs::read_to_string(t.path().join("a.txt")).unwrap(),
        "mine\n"
    );
    assert_eq!(t.git(&["symbolic-ref", "--short", "HEAD"]), "main");
}

#[tokio::test]
async fn checkout_of_a_branch_used_by_another_worktree_is_branch_checked_out() {
    let t = test_repo();
    t.commit("a.txt", "base\n", "base");
    t.branch("other");
    let wt = tempfile::tempdir().unwrap();
    let wt_path = wt.path().join("wt").to_string_lossy().into_owned();
    t.git(&["worktree", "add", "-q", &wt_path, "other"]);
    let repo = open(t.path()).unwrap();
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Local {
            name: "other".into(),
        },
    )
    .unwrap();
    let Err(GitError::Failed { stderr, .. }) = run(&t, &plan).await else {
        panic!("checkout should fail");
    };
    assert_eq!(
        classify_error(plan.kind, &stderr),
        Some(ErrorKind::BranchCheckedOut),
        "{stderr}"
    );
    // Older git words it differently; both are anchored to git's own `fatal:` line.
    let older = "fatal: 'other' is already checked out at '/tmp/wt'\n";
    assert_eq!(
        classify_error(OpKind::Checkout, older),
        Some(ErrorKind::BranchCheckedOut)
    );
    let hook = "hook: 'x' is already used by worktree at '/tmp'\n";
    assert_eq!(classify_error(OpKind::Checkout, hook), None);
}

#[tokio::test]
async fn checkout_carries_a_non_conflicting_edit() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    t.branch("other");
    t.checkout("other");
    t.commit("b.txt", "b\n", "other change");
    t.checkout("main");
    std::fs::write(t.path().join("a.txt"), "edited\n").unwrap();
    let repo = open(t.path()).unwrap();
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Local {
            name: "other".into(),
        },
    )
    .unwrap();
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["symbolic-ref", "--short", "HEAD"]), "other");
    assert_eq!(
        std::fs::read_to_string(t.path().join("a.txt")).unwrap(),
        "edited\n"
    );
}

#[test]
fn leaving_a_detached_head_with_unreferenced_commits_is_risky() {
    let t = test_repo();
    let base = t.commit("a.txt", "a", "base");
    t.git(&["checkout", "-q", "--detach", &base]);
    t.commit("b.txt", "b", "orphan 1");
    let tip = t.commit("c.txt", "c", "orphan 2");
    let repo = open(t.path()).unwrap();
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Local {
            name: "main".into(),
        },
    )
    .unwrap();
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::LeaveCommits {
            count: 2,
            head: short(&tip)
        })
    );
    // Once a branch points at the tip, nothing would be left behind.
    t.branch("keep");
    let plan = plan_checkout(
        &repo,
        CheckoutTarget::Local {
            name: "main".into(),
        },
    )
    .unwrap();
    assert_eq!(plan.risky, None);
}

#[test]
fn leave_commits_serializes_with_camel_case_fields() {
    let v = serde_json::to_value(RiskyConsequence::DeleteBranch {
        name: "x".into(),
        unique_commits: 3,
    })
    .unwrap();
    assert_eq!(v["kind"], "deleteBranch");
    assert_eq!(v["uniqueCommits"], 3);
    let v = serde_json::to_value(RiskyConsequence::AbortMerge {
        changed: 5,
        conflicted: 2,
    })
    .unwrap();
    assert_eq!(v["kind"], "abortMerge");
    assert_eq!(
        (v["changed"].as_u64(), v["conflicted"].as_u64()),
        (Some(5), Some(2))
    );
    let v = serde_json::to_value(RiskyConsequence::DropStash {
        index: 0,
        message: "m".into(),
        files: 4,
    })
    .unwrap();
    assert_eq!(
        (v["kind"].as_str(), v["files"].as_u64()),
        (Some("dropStash"), Some(4))
    );
}

#[test]
fn builders_refuse_while_an_operation_is_in_progress() {
    let t = test_repo();
    t.commit("a.txt", "base\n", "base");
    t.branch("feat");
    t.commit("a.txt", "main\n", "main change");
    t.checkout("feat");
    t.commit("a.txt", "feat\n", "feat change");
    t.checkout("main");
    assert!(t.try_git(&["merge", "feat"]).is_err());
    let repo = open(t.path()).unwrap();
    let head = t.git(&["rev-parse", "HEAD"]);
    assert_eq!(
        rejected(plan_checkout(
            &repo,
            CheckoutTarget::Local {
                name: "feat".into()
            }
        )),
        ErrorKind::OperationInProgress
    );
    assert_eq!(
        rejected(plan_create_branch(&repo, "n", &head, false)),
        ErrorKind::OperationInProgress
    );
    assert_eq!(
        rejected(plan_rename_branch(&repo, "feat", "g")),
        ErrorKind::OperationInProgress
    );
    assert_eq!(
        rejected(plan_delete_branch(&repo, "feat")),
        ErrorKind::OperationInProgress
    );
    assert_eq!(
        rejected(plan_create_tag(&repo, "t", &head, None)),
        ErrorKind::OperationInProgress
    );
    assert_eq!(
        rejected(plan_delete_tag(&repo, "t")),
        ErrorKind::OperationInProgress
    );
}

// ---- rename and delete ---------------------------------------------------------------

#[tokio::test]
async fn rename_branch() {
    let t = test_repo();
    let head = t.commit("a.txt", "a", "first");
    t.branch("old");
    t.branch("taken");
    let repo = open(t.path()).unwrap();
    let plan = plan_rename_branch(&repo, "old", "new/name").unwrap();
    assert_eq!(plan.kind, OpKind::Branch);
    assert_eq!(args(&plan), [["branch", "-m", "old", "new/name"]]);
    run(&t, &plan).await.unwrap();
    assert_eq!(t.git(&["rev-parse", "new/name"]), head);
    assert!(t
        .try_git(&["rev-parse", "--verify", "refs/heads/old"])
        .is_err());
    assert_eq!(
        rejected(plan_rename_branch(&repo, "new/name", "taken")),
        ErrorKind::RefExists
    );
    assert_eq!(
        rejected(plan_rename_branch(&repo, "ghost", "x")),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_rename_branch(&repo, "new/name", "-x")),
        ErrorKind::InvalidRefName
    );
}

#[tokio::test]
async fn delete_branch_counts_unique_commits() {
    let t = test_repo();
    t.commit("a.txt", "a", "base");
    t.branch("merged");
    t.branch("work");
    t.checkout("work");
    t.commit("w1.txt", "1", "w1");
    t.commit("w2.txt", "2", "w2");
    t.commit("w3.txt", "3", "w3");
    t.checkout("main");
    let repo = open(t.path()).unwrap();

    let plan = plan_delete_branch(&repo, "work").unwrap();
    assert_eq!(plan.kind, OpKind::Branch);
    assert_eq!(args(&plan), [["branch", "-D", "work"]]);
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::DeleteBranch {
            name: "work".into(),
            unique_commits: 3
        })
    );
    let plan0 = plan_delete_branch(&repo, "merged").unwrap();
    assert_eq!(
        plan0.risky,
        Some(RiskyConsequence::DeleteBranch {
            name: "merged".into(),
            unique_commits: 0
        })
    );
    run(&t, &plan).await.unwrap();
    assert!(t
        .try_git(&["rev-parse", "--verify", "refs/heads/work"])
        .is_err());

    assert_eq!(
        rejected(plan_delete_branch(&repo, "main")),
        ErrorKind::BranchCheckedOut
    );
    assert_eq!(
        rejected(plan_delete_branch(&repo, "ghost")),
        ErrorKind::RefNotFound
    );
}

// ---- tags ----------------------------------------------------------------------------

#[tokio::test]
async fn lightweight_and_annotated_tags() {
    let t = test_repo();
    let head = t.commit("a.txt", "a", "first");
    let repo = open(t.path()).unwrap();

    let light = plan_create_tag(&repo, "light", &head, None).unwrap();
    assert_eq!(light.kind, OpKind::Tag);
    assert_eq!(args(&light), [["tag", "light", head.as_str()]]);
    assert_eq!(light.invocations[0].stdin, None);
    run(&t, &light).await.unwrap();
    assert_eq!(t.git(&["cat-file", "-t", "refs/tags/light"]), "commit");

    let blank = plan_create_tag(&repo, "blank", &head, Some("  \n")).unwrap();
    assert_eq!(args(&blank), [["tag", "blank", head.as_str()]]);

    let message = "Sürüm 1.0: çok güzel şeyler, ığüşöç\n\nAyrıntılar burada.";
    let ann = plan_create_tag(&repo, "v1.0", &head, Some(message)).unwrap();
    assert_eq!(
        args(&ann),
        [[
            "-c",
            "i18n.commitEncoding=UTF-8",
            "tag",
            "-a",
            "v1.0",
            "-F",
            "-",
            head.as_str()
        ]]
    );
    assert_eq!(
        ann.invocations[0].stdin.as_deref(),
        Some(message.as_bytes())
    );
    assert!(!ann.invocations[0].args.iter().any(|a| a.contains("Sürüm")));
    run(&t, &ann).await.unwrap();
    assert_eq!(t.git(&["cat-file", "-t", "refs/tags/v1.0"]), "tag");
    let body = t.git(&["tag", "-l", "--format=%(contents)", "v1.0"]);
    assert_eq!(body.trim_end(), message);
}

#[tokio::test]
async fn tag_refusals_and_delete() {
    let t = test_repo();
    let head = t.commit("a.txt", "a", "first");
    t.tag("v1", false);
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_create_tag(&repo, "v1", &head, None)),
        ErrorKind::RefExists
    );
    assert_eq!(
        rejected(plan_create_tag(&repo, "-v", &head, None)),
        ErrorKind::InvalidRefName
    );
    assert_eq!(
        rejected(plan_create_tag(&repo, "v2", &"2".repeat(40), None)),
        ErrorKind::RefNotFound
    );
    assert_eq!(
        rejected(plan_delete_tag(&repo, "nope")),
        ErrorKind::RefNotFound
    );
    let plan = plan_delete_tag(&repo, "v1").unwrap();
    assert_eq!(args(&plan), [["tag", "-d", "v1"]]);
    assert!(plan.risky.is_none());
    run(&t, &plan).await.unwrap();
    assert!(t
        .try_git(&["rev-parse", "--verify", "refs/tags/v1"])
        .is_err());
}

// ---- classify_error ------------------------------------------------------------------

#[test]
fn classify_error_rules_per_kind() {
    use ErrorKind as E;
    let overwritten = "error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt\n";
    let merge_overwritten = "error: Your local changes to the following files would be overwritten by merge:\n\ta.txt\n";
    let untracked = "error: The following untracked working tree files would be overwritten by checkout:\n\tb\n";
    assert_eq!(
        classify_error(OpKind::Checkout, overwritten),
        Some(E::CheckoutConflict)
    );
    assert_eq!(
        classify_error(OpKind::Checkout, untracked),
        Some(E::CheckoutConflict)
    );
    assert_eq!(
        classify_error(OpKind::Merge, merge_overwritten),
        Some(E::CheckoutConflict)
    );
    assert_eq!(
        classify_error(OpKind::Merge, overwritten),
        Some(E::CheckoutConflict)
    );
    assert_eq!(
        classify_error(
            OpKind::Checkout,
            "fatal: a branch named 'x' already exists\n"
        ),
        Some(E::RefExists)
    );

    assert_eq!(
        classify_error(OpKind::Branch, "fatal: a branch named 'x' already exists\n"),
        Some(E::RefExists)
    );
    assert_eq!(
        classify_error(
            OpKind::Branch,
            "error: Cannot delete branch 'x' checked out at '/tmp/wt'\n"
        ),
        Some(E::BranchCheckedOut)
    );
    assert_eq!(
        classify_error(
            OpKind::Branch,
            "error: cannot delete branch 'x' used by worktree at '/tmp/wt'\n"
        ),
        Some(E::BranchCheckedOut)
    );
    assert_eq!(
        classify_error(OpKind::Tag, "fatal: tag 'v1' already exists\n"),
        Some(E::RefExists)
    );

    assert_eq!(
        classify_error(
            OpKind::Merge,
            "Auto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed; fix conflicts and then commit the result.\n"
        ),
        Some(E::MergeConflict)
    );

    assert_eq!(
        classify_error(OpKind::Stash, "No local changes to save\n"),
        Some(E::NothingToStash)
    );
    assert_eq!(
        classify_error(
            OpKind::Stash,
            "CONFLICT (content): Merge conflict in a.txt\nThe stash entry is kept in case you need it again.\n"
        ),
        Some(E::StashConflict)
    );
    assert_eq!(
        classify_error(
            OpKind::Stash,
            "error: Your local changes to the following files would be overwritten by merge:\n\ta.txt\n"
        ),
        Some(E::StashBlocked)
    );
    // `git stash pop` of a modify/delete conflict: git reports it on stdout only, and the
    // failure text starts with that line.
    assert_eq!(
        classify_error(
            OpKind::Stash,
            "CONFLICT (modify/delete): a.txt deleted in Updated upstream and modified in Stashed changes.\nThe stash entry is kept in case you need it again.\n"
        ),
        Some(E::StashConflict)
    );

    // Rules are per kind: a checkout never reports a merge conflict, and a hook that
    // prints a keyword of another kind stays a plain failure.
    assert_eq!(classify_error(OpKind::Checkout, "CONFLICT (content)"), None);
    assert_eq!(
        classify_error(OpKind::Branch, "No local changes to save"),
        None
    );
    assert_eq!(
        classify_error(OpKind::Merge, "No local changes to save"),
        None
    );
    assert_eq!(classify_error(OpKind::Stash, "already exists"), None);

    // Hook output that mentions the words mid-line is not git's refusal.
    let hook =
        "hook: the file already exists, merge conflict ahead\nhook: tag 'x' already exists\n";
    for k in [
        OpKind::Checkout,
        OpKind::Branch,
        OpKind::Tag,
        OpKind::Merge,
        OpKind::Stash,
    ] {
        assert_eq!(classify_error(k, hook), None, "{k:?}");
    }
}

#[test]
fn leave_commits_ignores_commits_the_target_keeps() {
    let t = test_repo();
    let base = t.commit("a.txt", "a", "base");
    t.git(&["checkout", "-q", "--detach", &base]);
    let mid = t.commit("b.txt", "b", "orphan 1");
    let tip = t.commit("c.txt", "c", "orphan 2");
    let repo = open(t.path()).unwrap();
    // Detached HEAD is `tip`; an unreferenced ancestor-or-descendant target keeps it.
    t.git(&["checkout", "-q", "--detach", &mid]);
    let plan = plan_checkout(&repo, CheckoutTarget::Detached { oid: tip.clone() }).unwrap();
    assert_eq!(plan.risky, None);
    let plan = plan_create_branch(&repo, "up", &tip, true).unwrap();
    assert_eq!(plan.risky, None);
    // A target that does not contain the HEAD commits still warns (HEAD `mid`, whose
    // commit is reachable from `tip`, so use a side commit instead).
    t.git(&["checkout", "-q", "--detach", &base]);
    let side = t.commit("d.txt", "d", "side");
    t.git(&["checkout", "-q", "--detach", &tip]);
    let plan = plan_checkout(&repo, CheckoutTarget::Detached { oid: side }).unwrap();
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::LeaveCommits {
            count: 2,
            head: short(&tip)
        })
    );
}
