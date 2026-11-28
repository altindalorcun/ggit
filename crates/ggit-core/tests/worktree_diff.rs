//! Working-copy diffs, checked against `git diff` as the oracle (hunk headers and +/- counts).

use ggit_core::diff::{worktree_diff, DiffSide, FileDiff, LineKind, MAX_DIFF_BYTES};
use ggit_core::paths::resolve_worktree_path;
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
    String::from_utf8_lossy(&out.stdout).into_owned()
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

fn is_invalid_path(e: &RepoError) -> bool {
    matches!(e, RepoError::InvalidPath(_))
        && serde_json::to_value(e).unwrap()["kind"] == "invalidPath"
}

#[test]
fn lexically_invalid_paths_are_rejected() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    for bad in ["../x", "/etc/passwd", "", "a/../b", ".", "./a.txt", "a\0b"] {
        for side in [DiffSide::Staged, DiffSide::Unstaged, DiffSide::Untracked] {
            let e = worktree_diff(&repo, bad, side).unwrap_err();
            assert!(is_invalid_path(&e), "{bad:?} {side:?}: {e}");
        }
        let e = resolve_worktree_path(t.path(), bad).unwrap_err();
        assert!(is_invalid_path(&e), "{bad:?}: {e}");
    }
}

#[test]
fn nested_path_resolves_inside_the_root() {
    let t = TestRepo::new();
    t.commit("dir/sub/a.txt", "a\n", "base");
    let p = resolve_worktree_path(t.path(), "dir/sub/a.txt").unwrap();
    assert_eq!(p, t.path().join("dir/sub/a.txt"));
    write(&t, "dir/sub/a.txt", "b\n");
    check(&t, DiffSide::Unstaged, "dir/sub/a.txt");
}

#[cfg(unix)]
#[test]
fn symlinked_parent_directory_is_rejected() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret"), "top secret\n").unwrap();
    std::os::unix::fs::symlink(outside.path(), t.path().join("linkdir")).unwrap();
    let repo = open(t.path()).unwrap();
    let e = worktree_diff(&repo, "linkdir/secret", DiffSide::Untracked).unwrap_err();
    assert!(is_invalid_path(&e), "{e}");
    let e = resolve_worktree_path(t.path(), "linkdir/secret").unwrap_err();
    assert!(is_invalid_path(&e), "{e}");
    // A symlink as the *final* component is still allowed.
    check(&t, DiffSide::Untracked, "a.txt");
}

#[test]
fn unstaged_diff_of_a_submodule_is_flagged() {
    let t = TestRepo::new();
    let sha = t.commit("a.txt", "a\n", "base");
    t.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{sha},sub"),
    ]);
    std::fs::create_dir(t.path().join("sub")).unwrap();
    Command::new("git")
        .current_dir(t.path().join("sub"))
        .args(["init", "-q"])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .status()
        .unwrap();
    let repo = open(t.path()).unwrap();
    let d = worktree_diff(&repo, "sub", DiffSide::Unstaged).unwrap();
    assert!(d.submodule && !d.binary && d.hunks.is_empty());
}

#[test]
fn untracked_nested_repository_is_flagged_as_submodule() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    std::fs::create_dir_all(t.path().join("nested/.git")).unwrap();
    write(&t, "nested/f.txt", "x\n");
    let repo = open(t.path()).unwrap();
    let d = worktree_diff(&repo, "nested", DiffSide::Untracked).unwrap();
    assert!(d.submodule && d.hunks.is_empty());
}

#[test]
fn conflicted_path_has_its_own_error_kind() {
    use std::io::Write;
    use std::process::Stdio;
    let t = TestRepo::new();
    t.commit("a.txt", "base\n", "base");
    let blob = |c: &str| {
        let p = t.path().join("tmp-blob");
        std::fs::write(&p, c).unwrap();
        let id = t.git(&["hash-object", "-w", "tmp-blob"]);
        std::fs::remove_file(p).unwrap();
        id
    };
    let (b1, b2, b3) = (blob("base\n"), blob("ours\n"), blob("theirs\n"));
    let info = format!(
        "0 {z}\ta.txt\n100644 {b1} 1\ta.txt\n100644 {b2} 2\ta.txt\n100644 {b3} 3\ta.txt\n",
        z = "0".repeat(40)
    );
    let mut c = Command::new("git")
        .current_dir(t.path())
        .args(["update-index", "--index-info"])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    c.stdin.take().unwrap().write_all(info.as_bytes()).unwrap();
    assert!(c.wait().unwrap().success());
    assert!(t.git(&["ls-files", "-u"]).lines().count() == 3);

    let repo = open(t.path()).unwrap();
    for side in [DiffSide::Staged, DiffSide::Unstaged] {
        let e = worktree_diff(&repo, "a.txt", side).unwrap_err();
        assert!(matches!(e, RepoError::Conflicted(_)), "{side:?}: {e}");
        assert_eq!(serde_json::to_value(&e).unwrap()["kind"], "conflicted");
    }
}

#[test]
fn staged_deletion_matches_git() {
    let t = TestRepo::new();
    t.commit("a.txt", "one\ntwo\n", "base");
    t.git(&["rm", "-q", "a.txt"]);
    let d = check(&t, DiffSide::Staged, "a.txt");
    assert_eq!(ours(&d), vec![("@@ -1,2 +0,0 @@".to_string(), 0, 2)]);
}

#[test]
fn oversized_index_blob_is_too_large_when_staged() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    write(&t, "big.txt", vec![b'x'; MAX_DIFF_BYTES as usize + 1]);
    t.git(&["add", "big.txt"]);
    let repo = open(t.path()).unwrap();
    let d = worktree_diff(&repo, "big.txt", DiffSide::Staged).unwrap();
    assert!(d.too_large && d.hunks.is_empty());
}

#[test]
fn dot_git_components_are_rejected_at_any_depth() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    for bad in [
        ".git/config",
        ".GIT/config",
        "a/.Git/x",
        ".git.",
        ".git ",
        ".git...",
        "x/.git",
    ] {
        let e = resolve_worktree_path(t.path(), bad).unwrap_err();
        assert!(is_invalid_path(&e), "{bad:?}: {e}");
        let e = worktree_diff(&repo, bad, DiffSide::Untracked).unwrap_err();
        assert!(is_invalid_path(&e), "{bad:?}: {e}");
    }
    // Lookalikes are fine.
    for ok in [".gitignore", ".github/x", "a.git", "x/.gitattributes"] {
        resolve_worktree_path(t.path(), ok).unwrap_or_else(|e| panic!("{ok:?}: {e}"));
    }
}

#[test]
fn distinct_non_utf8_lines_are_not_equal() {
    // Lossy decoding maps both lines to U+FFFD U+FFFD; they must still differ.
    let t = TestRepo::new();
    std::fs::write(t.path().join("b.txt"), b"x\n\xff\xfe\ny\n").unwrap();
    t.git(&["add", "b.txt"]);
    t.git(&["commit", "-q", "-m", "base"]);
    write(&t, "b.txt", b"x\n\xfe\xff\ny\n");
    let d = check(&t, DiffSide::Unstaged, "b.txt");
    assert_eq!(d.hunks[0].lines[1].text, "\u{FFFD}\u{FFFD}");
}

/// LF committed; CRLF working copy with one edited line, under `configure`.
fn crlf_checkout(configure: &dyn Fn(&TestRepo)) -> TestRepo {
    let t = TestRepo::new();
    t.commit("a.txt", &numbered(20), "base");
    configure(&t);
    let crlf = numbered(20)
        .replace("line 10\n", "TEN\n")
        .replace('\n', "\r\n");
    write(&t, "a.txt", crlf);
    t
}

#[test]
fn autocrlf_worktree_is_diffed_in_git_form() {
    let t = crlf_checkout(&|t| {
        t.git(&["config", "core.autocrlf", "true"]);
    });
    let d = check(&t, DiffSide::Unstaged, "a.txt");
    assert_eq!(ours(&d), vec![("@@ -7,7 +7,7 @@".to_string(), 1, 1)]);
}

#[test]
fn eol_crlf_attribute_is_diffed_in_git_form() {
    let t = crlf_checkout(&|t| {
        t.commit(".gitattributes", "*.txt text eol=crlf\n", "attributes");
    });
    let d = check(&t, DiffSide::Unstaged, "a.txt");
    assert_eq!(ours(&d), vec![("@@ -7,7 +7,7 @@".to_string(), 1, 1)]);
}
