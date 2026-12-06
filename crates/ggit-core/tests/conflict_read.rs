//! The conflict read model, checked against real conflicts made by the git CLI.

use ggit_core::conflict::{
    conflict_file, operation_state, ConflictFile, ConflictKind, ConflictText, Eol, Region,
    SideLabel, TextUnavailable,
};
use ggit_core::error::ErrorKind;
use ggit_core::repo::{open, RepoOperation};
use ggit_core::testing::TestRepo;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Once;

/// Keeps the developer's own git config away from gix in this process.
fn isolate_config() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        let empty =
            PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("conflict-read-empty-gitconfig");
        std::fs::write(&empty, "").unwrap();
        std::env::set_var("GIT_CONFIG_GLOBAL", empty);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    });
}

fn test_repo() -> TestRepo {
    isolate_config();
    TestRepo::new()
}

/// Commits `base` as `file` on `main`, `ours` on `main` and `theirs` on `feat`, then
/// merges `feat` into `main` (with `merge_config`, `-c` pairs) and expects a conflict.
fn conflict_in(
    t: &TestRepo,
    file: &str,
    base: &str,
    ours: &str,
    theirs: &str,
    merge_config: &[&str],
) {
    t.commit(file, base, "base");
    t.branch("feat");
    t.commit(file, ours, "ours change");
    t.checkout("feat");
    t.commit(file, theirs, "theirs change");
    t.checkout("main");
    let mut args = Vec::new();
    for c in merge_config {
        args.extend(["-c", c]);
    }
    args.extend(["merge", "feat"]);
    assert!(t.try_git(&args).is_err(), "the merge should conflict");
}

fn conflicted(base: &str, ours: &str, theirs: &str) -> TestRepo {
    let t = test_repo();
    conflict_in(&t, "f", base, ours, theirs, &[]);
    t
}

fn read(t: &TestRepo, path: &str) -> ConflictFile {
    conflict_file(&open(t.path()).unwrap(), path).unwrap()
}

fn regions(file: &ConflictFile) -> (Eol, Vec<Region>) {
    match &file.text {
        ConflictText::Regions { eol, regions, .. } => (*eol, regions.clone()),
        other => panic!("expected regions, got {other:?}"),
    }
}

fn unavailable(file: &ConflictFile) -> TextUnavailable {
    match &file.text {
        ConflictText::Unavailable { reason } => *reason,
        other => panic!("expected unavailable text, got {other:?}"),
    }
}

/// The file rebuilt from its regions, taking `ours` (or else theirs) in each conflict.
fn rebuild(regions: &[Region], ours: bool) -> String {
    regions
        .iter()
        .map(|r| match r {
            Region::Common { text } => text.as_str(),
            Region::Conflict {
                ours: o, theirs: t, ..
            } => {
                if ours {
                    o.as_str()
                } else {
                    t.as_str()
                }
            }
        })
        .collect()
}

fn raw_git(t: &TestRepo, args: &[&str]) -> Vec<u8> {
    let out = Command::new("git")
        .current_dir(t.path())
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("spawn git");
    assert!(out.status.success(), "git {args:?} failed");
    out.stdout
}

fn blob(t: &TestRepo, oid: &str) -> String {
    String::from_utf8(raw_git(t, &["cat-file", "blob", oid])).unwrap()
}

fn common(text: &str) -> Region {
    Region::Common { text: text.into() }
}

#[test]
fn both_modified_parses_one_region() {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    let f = read(&t, "f");
    assert_eq!(f.path, "f");
    assert_eq!(f.kind, ConflictKind::BothModified);
    for (stage, side) in [(1, &f.base), (2, &f.ours), (3, &f.theirs)] {
        let side = side.as_ref().expect("stage present");
        assert_eq!(side.oid, t.git(&["rev-parse", &format!(":{stage}:f")]));
        assert_eq!(side.mode, 0o100644);
    }
    assert_eq!(
        f.worktree_oid.as_deref(),
        Some(t.git(&["hash-object", "--", "f"]).as_str())
    );
    let (eol, regions) = regions(&f);
    assert_eq!(eol, Eol::Lf);
    assert_eq!(
        regions,
        vec![
            common("a\n"),
            Region::Conflict {
                ours: "OURS\n".into(),
                base: None,
                theirs: "THEIRS\n".into(),
                ours_label: "HEAD".into(),
                theirs_label: "feat".into(),
            },
            common("c\n"),
        ]
    );
    assert_eq!(rebuild(&regions, true), blob(&t, &f.ours.unwrap().oid));
    assert_eq!(rebuild(&regions, false), blob(&t, &f.theirs.unwrap().oid));
}

#[test]
fn diff3_style_has_base() {
    let t = test_repo();
    conflict_in(
        &t,
        "f",
        "a\nb\nc\n",
        "a\nOURS\nc\n",
        "a\nTHEIRS\nc\n",
        &["merge.conflictStyle=diff3"],
    );
    let (_, regions) = regions(&read(&t, "f"));
    let conflict = regions
        .iter()
        .find_map(|r| match r {
            Region::Conflict { base, .. } => Some(base.clone()),
            Region::Common { .. } => None,
        })
        .expect("one conflict");
    assert_eq!(conflict.as_deref(), Some("b\n"));
}

#[test]
fn crlf_file_keeps_crlf_in_regions() {
    let t = test_repo();
    t.commit("f", "a\nb\nc\n", "base");
    t.branch("feat");
    t.commit("f", "a\nOURS\nc\n", "ours change");
    t.checkout("feat");
    t.commit("f", "a\nTHEIRS\nc\n", "theirs change");
    t.checkout("main");
    t.git(&["config", "core.autocrlf", "true"]);
    assert!(t
        .try_git(&["-c", "core.autocrlf=true", "merge", "feat"])
        .is_err());
    let raw = std::fs::read(t.path().join("f")).unwrap();
    assert!(raw.windows(2).any(|w| w == b"\r\n"), "git wrote CRLF");
    let (eol, regions) = regions(&read(&t, "f"));
    assert_eq!(eol, Eol::Crlf);
    assert_eq!(regions.len(), 3);
    for r in &regions {
        match r {
            Region::Common { text } => assert!(text.ends_with("\r\n"), "{text:?}"),
            Region::Conflict {
                ours,
                theirs,
                ours_label,
                theirs_label,
                ..
            } => {
                assert_eq!(ours, "OURS\r\n");
                assert_eq!(theirs, "THEIRS\r\n");
                assert_eq!(
                    (ours_label.as_str(), theirs_label.as_str()),
                    ("HEAD", "feat")
                );
            }
        }
    }
}

#[test]
fn no_final_newline_in_last_region() {
    let t = conflicted("a\nb\nc", "a\nOURS\nc", "a\nTHEIRS\nc");
    let f = read(&t, "f");
    let (eol, regions) = regions(&f);
    assert_eq!(eol, Eol::Lf);
    assert_eq!(regions.last(), Some(&common("c")));
    assert_eq!(rebuild(&regions, true), blob(&t, &f.ours.unwrap().oid));
}

#[test]
fn marker_size_attribute() {
    let t = test_repo();
    t.commit(
        ".gitattributes",
        "*.md conflict-marker-size=10\n",
        "attributes",
    );
    conflict_in(
        &t,
        "d.md",
        "x\n",
        "Ours\n=======\nmine\n",
        "Theirs\n-------\nyours\n",
        &[],
    );
    let raw = std::fs::read_to_string(t.path().join("d.md")).unwrap();
    assert!(raw.contains("<<<<<<<<<< HEAD\n"), "{raw}");
    let (_, regions) = regions(&read(&t, "d.md"));
    assert_eq!(
        regions,
        vec![Region::Conflict {
            ours: "Ours\n=======\nmine\n".into(),
            base: None,
            theirs: "Theirs\n-------\nyours\n".into(),
            ours_label: "HEAD".into(),
            theirs_label: "feat".into(),
        }]
    );
}

/// `(marker_size, ours_no_final_newline, theirs_no_final_newline)` of a text view.
fn regions_extra(file: &ConflictFile) -> (u32, bool, bool) {
    match &file.text {
        ConflictText::Regions {
            marker_size,
            ours_no_final_newline,
            theirs_no_final_newline,
            ..
        } => (
            *marker_size,
            *ours_no_final_newline,
            *theirs_no_final_newline,
        ),
        other => panic!("expected regions, got {other:?}"),
    }
}

#[test]
fn marker_size_is_reported_with_the_regions() {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    assert_eq!(regions_extra(&read(&t, "f")).0, 7);

    let t = test_repo();
    t.commit(
        ".gitattributes",
        "*.md conflict-marker-size=10\n",
        "attributes",
    );
    conflict_in(&t, "d.md", "x\n", "Ours\n", "Theirs\n", &[]);
    let f = read(&t, "d.md");
    assert_eq!(regions_extra(&f).0, 10);
    // Seven-character runs are content for this path: only the three long markers count.
    assert_eq!(f.marker_count, 3);
}

#[test]
fn final_newline_flags_follow_the_stages_when_the_file_ends_in_a_conflict() {
    // Neither side ends with a newline: git added one to each inside the markers.
    let t = conflicted("a\nb", "a\nOURS", "a\nTHEIRS");
    let f = read(&t, "f");
    assert!(matches!(
        regions(&f).1.last(),
        Some(Region::Conflict { .. })
    ));
    assert_eq!(regions_extra(&f), (7, true, true));

    let t = conflicted("a\nb", "a\nOURS\n", "a\nTHEIRS");
    assert_eq!(regions_extra(&read(&t, "f")), (7, false, true));

    // The file ends in common text: nothing was added.
    let t = conflicted("a\nb\nc", "a\nOURS\nc", "a\nTHEIRS\nc");
    assert_eq!(regions_extra(&read(&t, "f")), (7, false, false));
}

#[test]
fn marker_count_covers_regions_stray_and_malformed_markers() {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    assert_eq!(read(&t, "f").marker_count, 3);

    let t = test_repo();
    conflict_in(
        &t,
        "f",
        "a\nb\nc\n",
        "a\nOURS\nc\n",
        "a\nTHEIRS\nc\n",
        &["merge.conflictStyle=diff3"],
    );
    assert_eq!(read(&t, "f").marker_count, 4);

    let cases: [(&[u8], TextUnavailable, u32); 4] = [
        (b"a\nresolved\nc\n", TextUnavailable::NoMarkers, 0),
        (
            b"a\n=======\nb\n>>>>>>> feat\n",
            TextUnavailable::NoMarkers,
            2,
        ),
        (b"a\n<<<<<<< HEAD\nOURS\nc\n", TextUnavailable::Malformed, 1),
        (
            b"<<<<<<< HEAD\n\xe9\n=======\n>>>>>>> x\n",
            TextUnavailable::NotUtf8,
            0,
        ),
    ];
    for (bytes, reason, count) in cases {
        let f = read(&conflict_with_worktree(bytes), "f");
        assert_eq!(unavailable(&f), reason, "{bytes:?}");
        assert_eq!(f.marker_count, count, "{bytes:?}");
    }
    let binary = conflicted("a\0b\n", "a\0OURS\n", "a\0THEIRS\n");
    assert_eq!(read(&binary, "f").marker_count, 0);
}

#[test]
fn kinds_table() {
    let t = test_repo();
    t.write("uu", "uu base\n");
    t.write("du", "du base\n");
    t.write("ud", "ud base\n");
    t.write("r", "rename me\nwith several lines\nso it is found\n");
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "-m", "base"]);
    t.branch("feat");
    // main
    t.write("uu", "uu main\n");
    t.write("aa", "added on main\n");
    t.write("ud", "ud main\n");
    t.git(&["rm", "-q", "--", "du"]);
    t.git(&["mv", "r", "r1"]);
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "-m", "main side"]);
    // feat
    t.checkout("feat");
    t.write("uu", "uu feat\n");
    t.write("aa", "something else from feat\n");
    t.write("du", "du feat\n");
    t.git(&["rm", "-q", "--", "ud"]);
    t.git(&["mv", "r", "r2"]);
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "-m", "feat side"]);
    t.checkout("main");
    assert!(t.try_git(&["merge", "feat"]).is_err());

    let repo = open(t.path()).unwrap();
    let cases = [
        ("uu", ConflictKind::BothModified, (true, true, true)),
        ("aa", ConflictKind::BothAdded, (false, true, true)),
        ("du", ConflictKind::DeletedByUs, (true, false, true)),
        ("ud", ConflictKind::DeletedByThem, (true, true, false)),
        ("r1", ConflictKind::AddedByUs, (false, true, false)),
        ("r2", ConflictKind::AddedByThem, (false, false, true)),
        ("r", ConflictKind::BothDeleted, (true, false, false)),
    ];
    for (path, kind, (base, ours, theirs)) in cases {
        let f = conflict_file(&repo, path).unwrap();
        assert_eq!(f.kind, kind, "{path}");
        assert_eq!(
            (f.base.is_some(), f.ours.is_some(), f.theirs.is_some()),
            (base, ours, theirs),
            "{path}"
        );
        let present = t.path().join(path).exists();
        assert_eq!(f.worktree_oid.is_some(), present, "{path}");
        if !present {
            assert_eq!(unavailable(&f), TextUnavailable::Absent, "{path}");
        }
    }
    assert!(!t.path().join("r").exists(), "both deleted is absent");
}

/// A conflicted `f` whose working-tree bytes are then replaced by `bytes`.
fn conflict_with_worktree(bytes: &[u8]) -> TestRepo {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    std::fs::write(t.path().join("f"), bytes).unwrap();
    t
}

#[test]
fn unavailable_reasons() {
    let binary = conflicted("a\0b\n", "a\0OURS\n", "a\0THEIRS\n");
    assert_eq!(unavailable(&read(&binary, "f")), TextUnavailable::Binary);

    let mut big = b"<<<<<<< HEAD\n".to_vec();
    big.resize(9 * 1024 * 1024, b'x');
    let t = conflict_with_worktree(&big);
    let f = read(&t, "f");
    assert_eq!(unavailable(&f), TextUnavailable::TooLarge);
    assert_eq!(
        f.worktree_oid.as_deref(),
        Some(t.git(&["hash-object", "--", "f"]).as_str()),
        "a large file still has its id"
    );

    let t = conflict_with_worktree(b"<<<<<<< HEAD\n\xe9t\xe9\n=======\nb\n>>>>>>> feat\n");
    assert_eq!(unavailable(&read(&t, "f")), TextUnavailable::NotUtf8);

    let t = conflict_with_worktree(b"a\nresolved\nc\n");
    assert_eq!(unavailable(&read(&t, "f")), TextUnavailable::NoMarkers);

    let t = conflict_with_worktree(b"a\n<<<<<<< HEAD\nOURS\nc\n");
    assert_eq!(unavailable(&read(&t, "f")), TextUnavailable::Malformed);

    let t = test_repo();
    t.commit(".gitattributes", "*.dat filter=mark\n", "attributes");
    conflict_in(
        &t,
        "f.dat",
        "a\nb\nc\n",
        "a\nOURS\nc\n",
        "a\nTHEIRS\nc\n",
        &[],
    );
    t.git(&["config", "filter.mark.clean", "touch filter-ran; cat"]);
    t.git(&["config", "filter.mark.smudge", "touch filter-ran; cat"]);
    assert_eq!(unavailable(&read(&t, "f.dat")), TextUnavailable::Conversion);
    assert!(!t.path().join("filter-ran").exists(), "drivers never run");
}

#[test]
fn not_conflicted_path_is_refused() {
    let t = test_repo();
    t.commit("f", "a\n", "base");
    t.write("f", "changed\n");
    let repo = open(t.path()).unwrap();
    for path in ["f", "missing"] {
        let err = conflict_file(&repo, path).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::NotConflicted, "{path}: {err}");
    }
}

fn short(t: &TestRepo, rev: &str) -> String {
    t.git(&["rev-parse", "--short", rev])
}

#[test]
fn operation_state_labels_while_merging() {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    let state = operation_state(&open(t.path()).unwrap()).unwrap();
    assert_eq!(state.operation, RepoOperation::Merging);
    assert_eq!(state.ours.map(|s| s.name).as_deref(), Some("main"));
    assert_eq!(
        state.theirs,
        Some(SideLabel {
            name: "feat".into(),
            summary: Some("theirs change".into()),
        })
    );
    assert_eq!(state.merge_message.as_deref(), Some("Merge branch 'feat'"));
}

#[test]
fn operation_state_labels_while_rebasing() {
    let t = test_repo();
    t.commit("f", "a\nb\nc\n", "base");
    t.branch("feat");
    t.commit("f", "a\nOURS\nc\n", "ours change");
    t.checkout("feat");
    let replayed = t.commit("f", "a\nTHEIRS\nc\n", "theirs change");
    assert!(t.try_git(&["rebase", "main"]).is_err());
    let state = operation_state(&open(t.path()).unwrap()).unwrap();
    assert_eq!(state.operation, RepoOperation::Rebasing);
    assert_eq!(
        state.ours,
        Some(SideLabel {
            name: short(&t, "main"),
            summary: Some("ours change".into()),
        })
    );
    assert_eq!(
        state.theirs,
        Some(SideLabel {
            name: short(&t, &replayed),
            summary: Some("theirs change".into()),
        })
    );
    assert_eq!(state.merge_message, None);
}

#[test]
fn operation_state_labels_after_stash_pop_conflict() {
    let t = test_repo();
    t.commit("f", "a\nb\nc\n", "base");
    t.stash("f", "a\nSTASHED\nc\n", "wip");
    t.commit("f", "a\nCOMMITTED\nc\n", "committed change");
    assert!(t.try_git(&["stash", "pop"]).is_err());
    let state = operation_state(&open(t.path()).unwrap()).unwrap();
    assert_eq!(state.operation, RepoOperation::None);
    assert_eq!(state.ours.map(|s| s.name).as_deref(), Some("main"));
    assert_eq!(state.theirs, None);
    assert_eq!(state.merge_message, None);
    // The file is still readable; the UI falls back to the marker labels.
    let f = read(&t, "f");
    assert_eq!(f.kind, ConflictKind::BothModified);
    let (_, regions) = regions(&f);
    assert!(regions.iter().any(|r| matches!(r, Region::Conflict { .. })));
}
