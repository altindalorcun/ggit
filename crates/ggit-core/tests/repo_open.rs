use ggit_core::repo::{open, HeadState, RemoteBranch, RemoteGroup, RepoError};
use ggit_core::testing::TestRepo;

#[test]
fn open_from_subdirectory_resolves_root() {
    let t = TestRepo::new();
    t.commit("a.txt", "a", "first");
    let sub = t.path().join("sub").join("dir");
    std::fs::create_dir_all(&sub).unwrap();
    let repo = open(&sub).unwrap();
    let summary = repo.summary().unwrap();
    let root = std::fs::canonicalize(t.path()).unwrap();
    assert_eq!(std::path::PathBuf::from(&summary.path), root);
    assert_eq!(summary.id, repo.id());
    assert!(!summary.is_bare);
}

#[test]
fn open_non_repo_is_error() {
    let dir = tempfile::tempdir().unwrap();
    assert!(matches!(
        open(dir.path()),
        Err(RepoError::NotARepository(_))
    ));
}

#[test]
fn empty_repo_has_unborn_head() {
    let t = TestRepo::new();
    let repo = open(t.path()).unwrap();
    assert_eq!(
        repo.summary().unwrap().head,
        HeadState::Unborn {
            name: "main".into()
        }
    );
    let refs = repo.refs().unwrap();
    assert_eq!(
        refs.head,
        HeadState::Unborn {
            name: "main".into()
        }
    );
    assert!(refs.local.is_empty() && refs.remotes.is_empty());
    assert!(refs.tags.is_empty() && refs.stashes.is_empty());
}

#[test]
fn refs_snapshot_reports_head() {
    let t = TestRepo::new();
    let c1 = t.commit("a.txt", "a", "first");
    t.branch("feature");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        repo.refs().unwrap().head,
        HeadState::Branch {
            name: "main".into(),
            target: Some(c1.clone())
        }
    );
    // The same handle sees a checkout made after it was opened.
    t.checkout("feature");
    let c2 = t.commit("b.txt", "b", "second");
    assert_eq!(
        repo.refs().unwrap().head,
        HeadState::Branch {
            name: "feature".into(),
            target: Some(c2)
        }
    );
    t.git(&["checkout", "-q", &c1]);
    assert_eq!(
        repo.refs().unwrap().head,
        HeadState::Detached { target: c1 }
    );
}

#[test]
fn refs_snapshot_lists_branches_tags_stashes() {
    let t = TestRepo::new();
    let c1 = t.commit("a.txt", "a", "first");
    t.branch("feature");
    t.checkout("feature");
    let c2 = t.commit("b.txt", "b", "feat");
    t.checkout("main");
    t.tag("v1", false);
    t.tag("v2", true);

    let repo = open(t.path()).unwrap();
    let refs = repo.refs().unwrap();
    let names: Vec<_> = refs
        .local
        .iter()
        .map(|b| (b.name.as_str(), b.is_head))
        .collect();
    assert_eq!(names, vec![("feature", false), ("main", true)]);
    assert_eq!(refs.local[0].target, c2);
    assert_eq!(refs.local[1].target, c1);
    assert_eq!(refs.local[1].upstream, None);

    assert_eq!(refs.tags.len(), 2);
    assert_eq!(refs.tags[0].name, "v1");
    assert!(!refs.tags[0].annotated);
    assert_eq!(refs.tags[0].target, c1);
    assert_eq!(refs.tags[1].name, "v2");
    assert!(refs.tags[1].annotated);
    assert_eq!(refs.tags[1].target, c1);
    assert!(refs.stashes.is_empty());

    t.stash("a.txt", "older", "older stash");
    t.stash("a.txt", "newer", "newer stash");
    let stashes = open(t.path()).unwrap().refs().unwrap().stashes;
    assert_eq!(stashes.len(), 2);
    assert_eq!(stashes[0].index, 0);
    assert!(
        stashes[0].message.contains("newer stash"),
        "{}",
        stashes[0].message
    );
    assert_eq!(stashes[1].index, 1);
    assert!(
        stashes[1].message.contains("older stash"),
        "{}",
        stashes[1].message
    );
    assert_ne!(stashes[0].target, stashes[1].target);
}

#[test]
fn remote_branches_grouped_and_head_skipped() {
    let t = TestRepo::new();
    let c1 = t.commit("a.txt", "a", "first");
    let clone = t.clone_to();
    let refs = open(clone.path()).unwrap().refs().unwrap();
    assert_eq!(
        refs.remotes,
        vec![RemoteGroup {
            remote: "origin".into(),
            branches: vec![RemoteBranch {
                name: "main".into(),
                full_name: "origin/main".into(),
                target: c1,
            }],
        }]
    );
    assert_eq!(refs.local[0].name, "main");
    assert_eq!(refs.local[0].upstream.as_deref(), Some("origin/main"));
}

#[test]
fn detached_head_reported() {
    let t = TestRepo::new();
    let c1 = t.commit("a.txt", "a", "first");
    t.commit("a.txt", "b", "second");
    t.git(&["checkout", "-q", &c1]);
    let repo = open(t.path()).unwrap();
    assert_eq!(
        repo.summary().unwrap().head,
        HeadState::Detached { target: c1 }
    );
    assert!(repo.refs().unwrap().local.iter().all(|b| !b.is_head));
}
