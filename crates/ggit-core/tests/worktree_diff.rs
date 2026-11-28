//! Working-copy diffs, checked against `git diff` as the oracle (hunk headers and +/- counts).

use ggit_core::diff::{worktree_diff, DiffSide, FileDiff, LineKind, MAX_DIFF_BYTES};
use ggit_core::repo::{open, RepoError};
use ggit_core::testing::TestRepo;
use std::process::Command;

/// `(header, additions, deletions)` per hunk, parsed from unified `git diff -U3` output.
type HunkSummary = Vec<(String, usize, usize)>;

fn git_diff(t: &TestRepo, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(t.path())
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("spawn git diff");
    // `--no-index` exits 1 when the files differ.
    assert!(
        out.status.code().is_some_and(|c| c <= 1),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).expect("utf8 diff")
}

fn oracle(t: &TestRepo, side: DiffSide, path: &str) -> HunkSummary {
    let text = match side {
        DiffSide::Staged => git_diff(t, &["diff", "--cached", "-U3", "--", path]),
        DiffSide::Unstaged => git_diff(t, &["diff", "-U3", "--", path]),
        DiffSide::Untracked => git_diff(t, &["diff", "--no-index", "-U3", "/dev/null", path]),
    };
    let mut out: HunkSummary = Vec::new();
    for line in text.lines() {
        if line.starts_with("@@") {
            let end = line.rfind("@@").expect("closing @@");
            out.push((line[..end + 2].to_string(), 0, 0));
        } else if let Some(h) = out.last_mut() {
            match line.as_bytes().first() {
                Some(b'+') => h.1 += 1,
                Some(b'-') => h.2 += 1,
                _ => {}
            }
        }
    }
    out
}

fn ours(d: &FileDiff) -> HunkSummary {
    d.hunks
        .iter()
        .map(|h| {
            let n = |k| h.lines.iter().filter(|l| l.kind == k).count();
            (h.header.clone(), n(LineKind::Add), n(LineKind::Del))
        })
        .collect()
}

/// Diffs `path` and asserts the hunks equal git's; returns the diff.
fn check(t: &TestRepo, side: DiffSide, path: &str) -> FileDiff {
    let repo = open(t.path()).unwrap();
    let d = worktree_diff(&repo, path, side).unwrap();
    let expected = oracle(t, side, path);
    assert!(!expected.is_empty(), "oracle produced no hunks");
    assert_eq!(ours(&d), expected);
    d
}

fn write(t: &TestRepo, path: &str, content: impl AsRef<[u8]>) {
    std::fs::write(t.path().join(path), content).unwrap();
}

fn numbered(n: usize) -> String {
    (1..=n).map(|i| format!("line {i}\n")).collect()
}

#[test]
fn unstaged_modify_matches_git() {
    let t = TestRepo::new();
    t.commit("a.txt", &numbered(30), "base");
    let edited = numbered(30)
        .replace("line 3\n", "THREE\n")
        .replace("line 25\n", "line 25\nextra\n");
    write(&t, "a.txt", edited);
    let d = check(&t, DiffSide::Unstaged, "a.txt");
    assert_eq!(d.hunks.len(), 2);
    assert!(!d.no_newline_at_eof.old && !d.no_newline_at_eof.new);
    assert!(!d.binary && !d.submodule);
}

#[test]
fn staged_modify_matches_git_and_ignores_unstaged_edits() {
    let t = TestRepo::new();
    t.commit("a.txt", &numbered(20), "base");
    write(&t, "a.txt", numbered(20).replace("line 10\n", "TEN\n"));
    t.git(&["add", "a.txt"]);
    // A further unstaged edit must not leak into the staged diff.
    write(
        &t,
        "a.txt",
        numbered(20).replace("line 10\n", "TEN\n") + "tail\n",
    );
    let d = check(&t, DiffSide::Staged, "a.txt");
    assert_eq!(d.hunks.len(), 1);
    check(&t, DiffSide::Unstaged, "a.txt");
}

#[test]
fn staged_in_unborn_repo_is_all_additions() {
    let t = TestRepo::new();
    write(&t, "new.txt", "one\ntwo\n");
    t.git(&["add", "new.txt"]);
    let d = check(&t, DiffSide::Staged, "new.txt");
    assert_eq!(ours(&d), vec![("@@ -0,0 +1,2 @@".to_string(), 2, 0)]);
}

#[test]
fn staged_new_file_in_born_repo_diffs_against_empty() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    write(&t, "b.txt", "x\n");
    t.git(&["add", "b.txt"]);
    check(&t, DiffSide::Staged, "b.txt");
}

#[test]
fn untracked_file_is_all_additions() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    write(&t, "u.txt", "x\ny\nz\n");
    let d = check(&t, DiffSide::Untracked, "u.txt");
    assert_eq!(d.hunks[0].lines[0].new_no, Some(1));
    assert_eq!(d.hunks[0].lines[0].old_no, None);
}

#[test]
fn no_newline_flags_per_side() {
    let t = TestRepo::new();
    t.commit("a.txt", "one\ntwo", "base");
    write(&t, "a.txt", "one\ntwo\nthree\n");
    let d = check(&t, DiffSide::Unstaged, "a.txt");
    assert!(d.no_newline_at_eof.old && !d.no_newline_at_eof.new);

    write(&t, "a.txt", "one\ntwo\nthree");
    let d = check(&t, DiffSide::Unstaged, "a.txt");
    assert!(d.no_newline_at_eof.old && d.no_newline_at_eof.new);

    // An empty side never sets the flag.
    write(&t, "u.txt", "no eol");
    let d = check(&t, DiffSide::Untracked, "u.txt");
    assert!(!d.no_newline_at_eof.old && d.no_newline_at_eof.new);
}

#[test]
fn crlf_is_diffed_as_raw_bytes() {
    let t = TestRepo::new();
    t.commit("a.txt", "one\r\ntwo\r\nthree\r\n", "base");
    write(&t, "a.txt", "one\r\nTWO\r\nthree\r\n");
    let d = check(&t, DiffSide::Unstaged, "a.txt");
    let texts: Vec<_> = d.hunks[0].lines.iter().map(|l| l.text.as_str()).collect();
    assert_eq!(texts, ["one", "two", "TWO", "three"]);
    // Switching only the line endings is a real change, as for `git diff` without autocrlf.
    write(&t, "a.txt", "one\ntwo\nthree\n");
    check(&t, DiffSide::Unstaged, "a.txt");
}

#[test]
fn deleted_in_worktree_is_all_deletions() {
    let t = TestRepo::new();
    t.commit("a.txt", "one\ntwo\n", "base");
    std::fs::remove_file(t.path().join("a.txt")).unwrap();
    let d = check(&t, DiffSide::Unstaged, "a.txt");
    assert_eq!(ours(&d), vec![("@@ -1,2 +0,0 @@".to_string(), 0, 2)]);
}

#[test]
fn binary_files_have_no_hunks() {
    let t = TestRepo::new();
    t.commit("a.bin", "text\n", "base");
    write(&t, "a.bin", [0u8, 1, 2, 3]);
    let repo = open(t.path()).unwrap();
    let d = worktree_diff(&repo, "a.bin", DiffSide::Unstaged).unwrap();
    assert!(d.binary && d.hunks.is_empty());
    write(&t, "u.bin", [9u8, 0, 9]);
    let d = worktree_diff(&repo, "u.bin", DiffSide::Untracked).unwrap();
    assert!(d.binary && d.hunks.is_empty());
}

#[test]
fn path_absent_on_both_sides_is_path_not_changed() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    for side in [DiffSide::Staged, DiffSide::Unstaged, DiffSide::Untracked] {
        let e = worktree_diff(&repo, "nope.txt", side).unwrap_err();
        assert!(matches!(e, RepoError::PathNotChanged(_)), "{side:?}: {e}");
        assert_eq!(serde_json::to_value(&e).unwrap()["kind"], "pathNotChanged");
    }
}

#[test]
fn oversized_worktree_file_is_too_large() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    write(&t, "big.txt", vec![b'x'; MAX_DIFF_BYTES as usize + 1]);
    let repo = open(t.path()).unwrap();
    let d = worktree_diff(&repo, "big.txt", DiffSide::Untracked).unwrap();
    assert!(d.too_large && d.hunks.is_empty());
}

#[test]
fn gitlink_is_flagged_as_submodule() {
    let t = TestRepo::new();
    let sha = t.commit("a.txt", "a\n", "base");
    t.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{sha},sub"),
    ]);
    let repo = open(t.path()).unwrap();
    let d = worktree_diff(&repo, "sub", DiffSide::Staged).unwrap();
    assert!(d.submodule && !d.binary && d.hunks.is_empty());
}

#[cfg(unix)]
#[test]
fn symlink_diffs_as_its_target_text() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    std::os::unix::fs::symlink("a.txt", t.path().join("link")).unwrap();
    t.git(&["add", "link"]);
    std::fs::remove_file(t.path().join("link")).unwrap();
    std::os::unix::fs::symlink("b.txt", t.path().join("link")).unwrap();
    let d = check(&t, DiffSide::Unstaged, "link");
    let texts: Vec<_> = d.hunks[0].lines.iter().map(|l| l.text.as_str()).collect();
    assert_eq!(texts, ["a.txt", "b.txt"]);
    assert!(d.no_newline_at_eof.old && d.no_newline_at_eof.new);
}

#[test]
fn rejects_paths_escaping_the_repo() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    assert!(worktree_diff(&repo, "../x", DiffSide::Untracked).is_err());
}
