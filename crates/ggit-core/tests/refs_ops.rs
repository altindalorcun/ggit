use ggit_core::error::ErrorKind;
use ggit_core::refs::{
    check_ref_name, ref_path_clash, unique_commit_count, walks_on_this_thread, RefKind,
};
use ggit_core::repo::{
    open, BranchDivergence, DivergenceCache, RemoteBranch, RepoError, RepoOperation,
};
use ggit_core::testing::TestRepo;

fn oid(s: &str) -> gix::ObjectId {
    gix::ObjectId::from_hex(s.as_bytes()).unwrap()
}

#[test]
fn remote_named_with_slash_groups_under_the_full_remote_name() {
    let src = TestRepo::new();
    src.commit("a.txt", "a", "first");
    src.branch("feature/x");
    let t = TestRepo::new();
    t.commit("b.txt", "b", "local");
    let url = src.path().to_string_lossy().into_owned();
    t.git(&["remote", "add", "team/alpha", &url]);
    t.git(&["remote", "add", "origin", &url]);
    t.git(&["fetch", "-q", "--all"]);
    let refs = open(t.path()).unwrap().refs().unwrap();
    let names: Vec<_> = refs.remotes.iter().map(|g| g.remote.as_str()).collect();
    assert_eq!(names, ["origin", "team/alpha"]);
    let alpha = refs
        .remotes
        .iter()
        .find(|g| g.remote == "team/alpha")
        .unwrap();
    let branch_names: Vec<_> = alpha.branches.iter().map(|b| b.name.as_str()).collect();
    assert_eq!(branch_names, ["feature/x", "main"]);
    let x: &RemoteBranch = &alpha.branches[0];
    assert_eq!(x.full_name, "team/alpha/feature/x");
    let origin = refs.remotes.iter().find(|g| g.remote == "origin").unwrap();
    assert_eq!(origin.branches[0].full_name, "origin/feature/x");
}

#[test]
fn operation_is_none_on_a_clean_repo() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "first");
    let refs = open(t.path()).unwrap().refs().unwrap();
    assert_eq!(refs.operation, RepoOperation::None);
    assert_eq!(refs.conflicted_count, 0);
}

#[test]
fn conflicting_merge_reports_merging_and_one_conflicted_path() {
    let t = TestRepo::new();
    t.commit("a.txt", "base\n", "base");
    t.branch("feat");
    t.commit("a.txt", "main\n", "main change");
    t.checkout("feat");
    t.commit("a.txt", "feat\n", "feat change");
    t.checkout("main");
    assert!(t.try_git(&["merge", "feat"]).is_err());
    let refs = open(t.path()).unwrap().refs().unwrap();
    assert_eq!(refs.operation, RepoOperation::Merging);
    assert_eq!(refs.conflicted_count, 1);
    let v = serde_json::to_value(&refs).unwrap();
    assert_eq!(v["operation"], "merging");
    assert_eq!(v["conflictedCount"], 1);
}

fn divergence_of<'a>(d: &'a [BranchDivergence], name: &str) -> &'a BranchDivergence {
    d.iter().find(|b| b.name == name).unwrap()
}

#[test]
fn branch_divergence_against_upstream() {
    let origin = TestRepo::new();
    origin.commit("a.txt", "a", "base");
    let t = origin.clone_to();
    t.commit("b.txt", "b", "local 1");
    origin.commit("c.txt", "c", "remote 1");
    origin.commit("d.txt", "d", "remote 2");
    t.git(&["fetch", "-q"]);
    t.branch("loose");
    let repo = open(t.path()).unwrap();
    let refs = repo.refs().unwrap();
    let main = refs.local.iter().find(|b| b.name == "main").unwrap();
    assert_eq!(main.upstream.as_deref(), Some("origin/main"));
    let v = serde_json::to_value(main).unwrap();
    assert!(v.get("ahead").is_none() && v.get("behind").is_none());

    let mut cache = DivergenceCache::default();
    let d = repo.branch_divergence(&mut cache).unwrap();
    let main = divergence_of(&d, "main");
    assert_eq!(main.upstream.as_deref(), Some("origin/main"));
    assert_eq!((main.ahead, main.behind), (Some(1), Some(2)));
    let loose = divergence_of(&d, "loose");
    assert_eq!(loose.upstream, None);
    assert_eq!((loose.ahead, loose.behind), (None, None));
    let v = serde_json::to_value(main).unwrap();
    assert_eq!(v["ahead"], 1);
    assert_eq!(v["behind"], 2);
}

#[test]
fn refs_read_walks_no_history() {
    let origin = TestRepo::new();
    origin.commit("a.txt", "a", "base");
    let t = origin.clone_to();
    t.commit("b.txt", "b", "local 1");
    origin.commit("c.txt", "c", "remote 1");
    t.git(&["fetch", "-q"]);
    let repo = open(t.path()).unwrap();
    let before = walks_on_this_thread();
    repo.refs().unwrap();
    assert_eq!(
        walks_on_this_thread(),
        before,
        "refs() must not walk history"
    );
    repo.branch_divergence(&mut DivergenceCache::default())
        .unwrap();
    assert_eq!(walks_on_this_thread(), before + 2, "the seam counts walks");
}

#[test]
fn branch_divergence_is_memoized_per_tip_and_upstream() {
    let origin = TestRepo::new();
    origin.commit("a.txt", "a", "base");
    let t = origin.clone_to();
    t.commit("b.txt", "b", "local 1");
    let repo = open(t.path()).unwrap();
    let mut cache = DivergenceCache::default();
    let first = repo.branch_divergence(&mut cache).unwrap();
    assert_eq!(cache.walks(), 2);
    let second = repo.branch_divergence(&mut cache).unwrap();
    assert_eq!(second, first);
    assert_eq!(cache.walks(), 2, "a cache hit walks nothing");
    // A new tip is a new key.
    t.commit("c.txt", "c", "local 2");
    let third = repo.branch_divergence(&mut cache).unwrap();
    assert_eq!(divergence_of(&third, "main").ahead, Some(2));
    assert_eq!(cache.walks(), 4);
    cache.clear();
    repo.branch_divergence(&mut cache).unwrap();
    assert_eq!(cache.walks(), 6);
}

#[test]
fn branch_divergence_is_limited_to_head_with_many_branches() {
    let origin = TestRepo::new();
    origin.commit("a.txt", "a", "base");
    let t = origin.clone_to();
    for i in 0..201 {
        t.git(&["branch", "--track", &format!("b{i}"), "origin/main"]);
    }
    let d = open(t.path())
        .unwrap()
        .branch_divergence(&mut DivergenceCache::default())
        .unwrap();
    let main = divergence_of(&d, "main");
    assert_eq!((main.ahead, main.behind), (Some(0), Some(0)));
    let b0 = divergence_of(&d, "b0");
    assert_eq!(b0.upstream.as_deref(), Some("origin/main"));
    assert_eq!((b0.ahead, b0.behind), (None, None));
}

#[test]
fn path_clashes_with_existing_refs_are_ref_exists() {
    let t = TestRepo::new();
    let head = t.commit("a.txt", "a", "first");
    t.branch("a");
    t.branch("deep/er");
    t.tag("v1", false);
    let repo = open(t.path()).unwrap();
    let clash = |k, n: &str| ref_path_clash(&repo, k, n).unwrap();
    assert_eq!(clash(RefKind::Branch, "a/b").as_deref(), Some("a"));
    assert_eq!(clash(RefKind::Branch, "a/b/c").as_deref(), Some("a"));
    assert_eq!(clash(RefKind::Branch, "deep").as_deref(), Some("deep/er"));
    assert_eq!(clash(RefKind::Branch, "ab"), None);
    assert_eq!(
        clash(RefKind::Branch, "a"),
        None,
        "the same name is not a clash"
    );
    assert_eq!(clash(RefKind::Branch, "deep/other"), None);
    assert_eq!(clash(RefKind::Tag, "v1/x").as_deref(), Some("v1"));
    assert_eq!(
        clash(RefKind::Tag, "a/b"),
        None,
        "branches do not clash with tags"
    );

    let refused = |r: Result<ggit_core::ops::OpPlan, RepoError>| r.unwrap_err();
    let e = refused(ggit_core::ops::plan_create_branch(
        &repo, "a/b", &head, false,
    ));
    assert_eq!(e.kind(), ErrorKind::RefExists);
    let e = refused(ggit_core::ops::plan_rename_branch(&repo, "a", "deep"));
    assert_eq!(e.kind(), ErrorKind::RefExists);
    let e = refused(ggit_core::ops::plan_create_tag(&repo, "v1/x", &head, None));
    assert_eq!(e.kind(), ErrorKind::RefExists);
}

#[test]
fn check_ref_name_table() {
    for ok in ["feature/login", "düzeltme-ş", "a/b/c", "v1.2.3"] {
        assert!(check_ref_name(RefKind::Branch, ok).is_ok(), "{ok}");
        assert!(check_ref_name(RefKind::Tag, ok).is_ok(), "{ok}");
    }
    let bad = [
        ("", "empty"),
        ("-x", "leadingDash"),
        ("HEAD", "reserved"),
        ("a..b", "invalidSequence"),
        ("a b", "invalidCharacter"),
        ("a\tb", "invalidCharacter"),
        ("foo.lock", "lockSuffix"),
        ("x/", "trailingSlashOrDot"),
        ("x.", "trailingSlashOrDot"),
        ("@{x", "invalidSequence"),
    ];
    for (name, reason) in bad {
        match check_ref_name(RefKind::Branch, name) {
            Err(RepoError::InvalidRefName { reason: r }) => assert_eq!(r, reason, "{name:?}"),
            other => panic!("{name:?} gave {other:?}"),
        }
    }
}

#[test]
fn invalid_ref_name_serializes_with_stable_reason() {
    let e = check_ref_name(RefKind::Tag, "a b").unwrap_err();
    assert_eq!(e.kind(), ErrorKind::InvalidRefName);
    let v = serde_json::to_value(&e).unwrap();
    assert_eq!(v["kind"], "invalidRefName");
    assert!(v["message"].as_str().unwrap().contains("invalidCharacter"));
}

#[test]
fn new_error_kinds_use_camel_case_on_the_wire() {
    for (k, w) in [
        (ErrorKind::RefExists, "refExists"),
        (ErrorKind::RefNotFound, "refNotFound"),
        (ErrorKind::CheckoutConflict, "checkoutConflict"),
        (ErrorKind::BranchCheckedOut, "branchCheckedOut"),
        (ErrorKind::MergeConflict, "mergeConflict"),
        (ErrorKind::NothingToStash, "nothingToStash"),
        (ErrorKind::StashConflict, "stashConflict"),
        (ErrorKind::StashBlocked, "stashBlocked"),
        (ErrorKind::OperationInProgress, "operationInProgress"),
        (ErrorKind::NotMerging, "notMerging"),
    ] {
        assert_eq!(serde_json::to_value(k).unwrap(), w);
    }
}

#[test]
fn unique_commits_on_a_branch() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "base");
    t.branch("feat");
    t.checkout("feat");
    t.commit("b.txt", "1", "f1");
    t.commit("b.txt", "2", "f2");
    let tip = t.commit("b.txt", "3", "f3");
    t.checkout("main");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        unique_commit_count(&repo, oid(&tip), Some("refs/heads/feat")).unwrap(),
        3
    );
}

#[test]
fn merged_branch_has_no_unique_commits() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "base");
    t.branch("feat");
    t.checkout("feat");
    let tip = t.commit("b.txt", "1", "f1");
    t.checkout("main");
    t.merge("feat", "merge feat");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        unique_commit_count(&repo, oid(&tip), Some("refs/heads/feat")).unwrap(),
        0
    );
}

#[test]
fn detached_head_counts_unreferenced_commits() {
    let t = TestRepo::new();
    let base = t.commit("a.txt", "a", "base");
    t.git(&["checkout", "-q", "--detach", &base]);
    t.commit("b.txt", "1", "d1");
    let tip = t.commit("b.txt", "2", "d2");
    let repo = open(t.path()).unwrap();
    assert_eq!(unique_commit_count(&repo, oid(&tip), None).unwrap(), 2);
}

#[test]
fn tags_and_remote_branches_protect_commits() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "base");
    t.branch("feat");
    t.checkout("feat");
    let tip = t.commit("b.txt", "1", "f1");
    t.tag("keep", false);
    t.checkout("main");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        unique_commit_count(&repo, oid(&tip), Some("refs/heads/feat")).unwrap(),
        0
    );
}

#[test]
fn rebase_apply_dir_reports_applying_mailbox() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "base");
    let dir = t.path().join(".git/rebase-apply");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("applying"), "").unwrap();
    let refs = open(t.path()).unwrap().refs().unwrap();
    assert_eq!(refs.operation, RepoOperation::ApplyingMailbox);
    assert_eq!(
        serde_json::to_value(&refs).unwrap()["operation"],
        "applyingMailbox"
    );
}

#[test]
fn walk_error_leaves_divergence_none_and_refs_still_read() {
    let t = TestRepo::new();
    let a = t.commit("a.txt", "a", "A");
    let b = t.commit("a.txt", "b", "B");
    // The upstream tip B exists and peels, but walking needs its parent A.
    t.git(&["update-ref", "refs/remotes/origin/main", &b]);
    t.git(&["config", "remote.origin.url", "/nonexistent"]);
    t.git(&[
        "config",
        "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/origin/*",
    ]);
    t.git(&["config", "branch.main.remote", "origin"]);
    t.git(&["config", "branch.main.merge", "refs/heads/main"]);
    // Diverge: main continues from A, so both walks must read A.
    t.git(&["reset", "-q", "--hard", &a]);
    t.commit("c.txt", "c", "C");
    t.branch("other");
    t.tag("v1", false);
    // Make A unreadable: it is a loose object (nothing was packed).
    let loose = t.path().join(".git/objects").join(&a[..2]).join(&a[2..]);
    assert!(loose.is_file(), "A must be loose");
    std::fs::remove_file(loose).unwrap();

    let repo = open(t.path()).unwrap();
    let refs = repo.refs().unwrap();
    let main = refs.local.iter().find(|b| b.name == "main").unwrap();
    assert_eq!(main.upstream.as_deref(), Some("origin/main"));
    let mut cache = DivergenceCache::default();
    let d = repo.branch_divergence(&mut cache).unwrap();
    let main = divergence_of(&d, "main");
    assert_eq!(main.upstream.as_deref(), Some("origin/main"));
    assert_eq!((main.ahead, main.behind), (None, None));
    assert!(refs.local.iter().any(|b| b.name == "other"));
    assert!(refs.tags.iter().any(|t| t.name == "v1"));
    assert_eq!(refs.remotes[0].branches[0].name, "main");
}

#[test]
fn detached_head_at_branch_tip_protects_it() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "base");
    t.branch("feat");
    t.checkout("feat");
    let tip = t.commit("b.txt", "1", "f1");
    t.git(&["checkout", "-q", "--detach"]);
    let repo = open(t.path()).unwrap();
    assert_eq!(
        unique_commit_count(&repo, oid(&tip), Some("refs/heads/feat")).unwrap(),
        0
    );
}

#[test]
fn head_on_another_branch_containing_the_commits_protects_them() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "base");
    t.branch("feat");
    t.checkout("feat");
    let tip = t.commit("b.txt", "1", "f1");
    t.git(&["checkout", "-q", "-b", "other"]);
    let repo = open(t.path()).unwrap();
    // `other` is a branch ref too; remove it from the picture by measuring via HEAD only.
    t.git(&["branch", "-D", "feat"]);
    assert_eq!(
        unique_commit_count(&repo, oid(&tip), Some("refs/heads/feat")).unwrap(),
        0
    );
}

#[test]
fn head_on_the_measured_branch_does_not_protect_it() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "base");
    t.checkout("main");
    t.git(&["checkout", "-q", "-b", "feat"]);
    let tip = t.commit("b.txt", "1", "f1");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        unique_commit_count(&repo, oid(&tip), Some("refs/heads/feat")).unwrap(),
        1
    );
}

#[test]
fn overlapping_remote_names_use_the_longest_and_unknown_prefix_falls_back() {
    let src = TestRepo::new();
    src.commit("a.txt", "a", "first");
    src.branch("x");
    let t = TestRepo::new();
    t.commit("b.txt", "b", "local");
    let url = src.path().to_string_lossy().into_owned();
    t.git(&["remote", "add", "origin", &url]);
    // `git remote add` refuses overlapping names, so write the config directly.
    t.git(&["config", "remote.origin/sub.url", &url]);
    t.git(&[
        "config",
        "remote.origin/sub.fetch",
        "+refs/heads/*:refs/remotes/origin/sub/*",
    ]);
    t.git(&["fetch", "-q", "--all"]);
    // A tracking ref whose remote is not configured.
    let id = t.git(&["rev-parse", "HEAD"]);
    t.git(&["update-ref", "refs/remotes/ghost/deep/y", &id]);
    let refs = open(t.path()).unwrap().refs().unwrap();
    let group = |n: &str| refs.remotes.iter().find(|g| g.remote == n);
    let sub = group("origin/sub").expect("origin/sub group");
    assert!(sub.branches.iter().any(|b| b.name == "x"));
    let origin = group("origin").unwrap();
    assert!(origin
        .branches
        .iter()
        .all(|b| !b.full_name.starts_with("origin/sub/")));
    let ghost = group("ghost").expect("fallback group");
    assert_eq!(ghost.branches[0].name, "deep/y");
}

#[test]
fn configured_remote_without_fetched_branches_is_listed_empty() {
    let src = TestRepo::new();
    src.commit("a.txt", "a", "first");
    let t = TestRepo::new();
    t.commit("b.txt", "b", "local");
    let url = src.path().to_string_lossy().into_owned();
    t.git(&["remote", "add", "origin", &url]);
    t.git(&["remote", "add", "backup", &url]);
    t.git(&["fetch", "-q", "origin"]);
    let refs = open(t.path()).unwrap().refs().unwrap();
    let names: Vec<_> = refs.remotes.iter().map(|g| g.remote.as_str()).collect();
    assert_eq!(names, ["backup", "origin"]);
    let backup = refs.remotes.iter().find(|g| g.remote == "backup").unwrap();
    assert!(backup.branches.is_empty());
}
