use ggit_core::diff::{
    commit_detail, file_diff, intraline::highlight, FileStatus, LineKind, MAX_DIFF_LINES,
};
use ggit_core::repo::open;
use ggit_core::testing::TestRepo;

fn numstat(t: &TestRepo, sha: &str) -> Vec<(String, String, String)> {
    let mut v: Vec<_> = t
        .git(&["show", "--numstat", "--format=", sha])
        .lines()
        .map(|l| {
            let p: Vec<&str> = l.split('\t').collect();
            (p[2].to_string(), p[0].to_string(), p[1].to_string())
        })
        .collect();
    v.sort();
    v
}

fn ten_lines() -> String {
    (1..=10).map(|i| format!("line {i}\n")).collect()
}

#[test]
fn detail_lists_changed_files_with_counts() {
    let t = TestRepo::new();
    t.commit("a.txt", "one\ntwo\nthree\n", "base");
    std::fs::write(t.path().join("b.txt"), "x\ny\nz\n").unwrap();
    std::fs::write(t.path().join("a.txt"), "one\nTWO\nthree\nfour\n").unwrap();
    t.git(&["add", "a.txt", "b.txt"]);
    t.git(&["commit", "-q", "-m", "second\n\nbody text"]);
    let sha = t.git(&["rev-parse", "HEAD"]);

    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert_eq!(d.id, sha);
    assert_eq!(d.parents.len(), 1);
    assert_eq!(d.message, "second\n\nbody text");
    assert_eq!(d.author_name, "Test");
    assert_eq!(d.committer_email, "test@example.com");
    assert_eq!(
        d.author_time.to_string(),
        t.git(&["show", "-s", "--format=%at", &sha])
    );
    assert_eq!(
        d.committer_time.to_string(),
        t.git(&["show", "-s", "--format=%ct", &sha])
    );
    let got: Vec<_> = d
        .files
        .iter()
        .map(|f| {
            (
                f.path.as_str(),
                f.status,
                f.additions,
                f.deletions,
                f.binary,
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![
            ("a.txt", FileStatus::Modified, 2, 1, false),
            ("b.txt", FileStatus::Added, 3, 0, false),
        ]
    );
    // git is the oracle for the counts.
    let mut ours: Vec<_> = d
        .files
        .iter()
        .map(|f| {
            (
                f.path.clone(),
                f.additions.to_string(),
                f.deletions.to_string(),
            )
        })
        .collect();
    ours.sort();
    assert_eq!(ours, numstat(&t, &sha));
}

#[test]
fn root_commit_diffs_against_empty_tree() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "root");
    std::fs::create_dir_all(t.path().join("d")).unwrap();
    std::fs::write(t.path().join("d/b.txt"), "b\n").unwrap();
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "--amend", "-m", "root"]);
    let sha = t.git(&["rev-parse", "HEAD"]);
    let d = commit_detail(&open(t.path()).unwrap(), &sha).unwrap();
    assert!(d.parents.is_empty());
    let got: Vec<_> = d
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.status))
        .collect();
    assert_eq!(
        got,
        vec![("a.txt", FileStatus::Added), ("d/b.txt", FileStatus::Added)]
    );
}

#[test]
fn rename_detected() {
    let t = TestRepo::new();
    t.commit("a.txt", &ten_lines(), "base");
    t.git(&["mv", "a.txt", "c.txt"]);
    t.git(&["commit", "-q", "-m", "rename"]);
    let sha = t.git(&["rev-parse", "HEAD"]);
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert_eq!(d.files.len(), 1);
    let f = &d.files[0];
    assert_eq!(f.status, FileStatus::Renamed);
    assert_eq!(f.path, "c.txt");
    assert_eq!(f.old_path.as_deref(), Some("a.txt"));
    assert_eq!((f.additions, f.deletions), (0, 0));
    let fd = file_diff(&repo, &sha, "c.txt").unwrap();
    assert!(fd.hunks.is_empty());
}

#[test]
fn file_diff_hunks_and_line_numbers() {
    let t = TestRepo::new();
    t.commit("f.txt", &ten_lines(), "base");
    let changed = ten_lines().replace("line 5\n", "line five\n");
    let sha = t.commit("f.txt", &changed, "edit");
    let repo = open(t.path()).unwrap();
    let fd = file_diff(&repo, &sha, "f.txt").unwrap();
    assert!(!fd.binary && !fd.truncated);
    assert_eq!(fd.hunks.len(), 1);
    let h = &fd.hunks[0];
    assert_eq!(h.header, "@@ -2,7 +2,7 @@");
    assert_eq!(
        (h.old_start, h.old_lines, h.new_start, h.new_lines),
        (2, 7, 2, 7)
    );
    assert_eq!(h.lines.len(), 8);
    let del = h.lines.iter().find(|l| l.kind == LineKind::Del).unwrap();
    assert_eq!(
        (del.old_no, del.new_no, del.text.as_str()),
        (Some(5), None, "line 5")
    );
    let add = h.lines.iter().find(|l| l.kind == LineKind::Add).unwrap();
    assert_eq!(
        (add.old_no, add.new_no, add.text.as_str()),
        (None, Some(5), "line five")
    );
    assert_eq!(del.highlights, vec![[5, 6]]);
    assert_eq!(add.highlights, vec![[5, 9]]);
    let first = &h.lines[0];
    assert_eq!(
        (first.kind, first.old_no, first.new_no),
        (LineKind::Context, Some(2), Some(2))
    );
    let last = h.lines.last().unwrap();
    assert_eq!((last.old_no, last.new_no), (Some(8), Some(8)));
    // git agrees on the hunk header.
    let out = t.git(&["show", "-U3", "--format=", &sha, "--", "f.txt"]);
    assert!(out.lines().any(|l| l.starts_with(&h.header)), "{out}");
}

#[test]
fn hunks_match_git_for_multiple_hunks_and_edge_ranges() {
    let t = TestRepo::new();
    let old: String = (1..=40).map(|i| format!("l{i}\n")).collect();
    t.commit("m.txt", &old, "base");
    let mut new = old.replace("l3\n", "l3 changed\n").replace("l30\n", "");
    new.push_str("tail\n");
    let sha = t.commit("m.txt", &new, "edit");
    let repo = open(t.path()).unwrap();
    let fd = file_diff(&repo, &sha, "m.txt").unwrap();
    let headers: Vec<String> = fd.hunks.iter().map(|h| h.header.clone()).collect();
    let out = t.git(&["show", "-U3", "--format=", &sha, "--", "m.txt"]);
    let theirs: Vec<String> = out
        .lines()
        .filter(|l| l.starts_with("@@"))
        .map(|l| l.splitn(3, "@@").take(2).collect::<Vec<_>>().join("@@") + "@@")
        .map(|s| s.trim_end().to_string())
        .collect();
    assert_eq!(headers, theirs);
    assert_eq!(headers.len(), 3);
}

#[test]
fn deleted_and_empty_sides() {
    let t = TestRepo::new();
    t.commit("gone.txt", "a\nb\n", "base");
    t.git(&["rm", "-q", "gone.txt"]);
    t.git(&["commit", "-q", "-m", "rm"]);
    let sha = t.git(&["rev-parse", "HEAD"]);
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert_eq!(
        (d.files[0].status, d.files[0].deletions),
        (FileStatus::Deleted, 2)
    );
    let fd = file_diff(&repo, &sha, "gone.txt").unwrap();
    assert_eq!(fd.hunks[0].header, "@@ -1,2 +0,0 @@");
}

#[test]
fn intraline_marks_changed_word() {
    assert_eq!(
        highlight("let x = 1;", "let x = 2;"),
        (vec![[8, 9]], vec![[8, 9]])
    );
}

#[test]
fn intraline_uses_char_indices_for_non_ascii() {
    assert_eq!(highlight("çalış", "çalışma"), (vec![], vec![[5, 7]]));
}

#[test]
fn line_endings_and_missing_trailing_newline() {
    let t = TestRepo::new();
    t.commit("w.txt", "a\r\nb\r\n", "base");
    let sha = t.commit("w.txt", "a\r\nb2\r\nlast", "edit");
    let repo = open(t.path()).unwrap();
    let fd = file_diff(&repo, &sha, "w.txt").unwrap();
    let texts: Vec<&str> = fd.hunks[0].lines.iter().map(|l| l.text.as_str()).collect();
    assert_eq!(texts, vec!["a", "b", "b2", "last"]);
    assert!(fd.hunks[0].lines.iter().all(|l| !l.text.ends_with('\r')));
    let d = commit_detail(&repo, &sha).unwrap();
    assert_eq!(
        (d.files[0].additions, d.files[0].deletions),
        (2, 1),
        "{:?}",
        numstat(&t, &sha)
    );
    assert_eq!(numstat(&t, &sha)[0].1, "2");
}

#[test]
fn binary_file_flagged() {
    let t = TestRepo::new();
    t.commit("keep.txt", "k\n", "base");
    let sha = t.commit("bin.dat", "ab\0cd\n", "bin");
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert!(d.files[0].binary);
    assert_eq!((d.files[0].additions, d.files[0].deletions), (0, 0));
    let fd = file_diff(&repo, &sha, "bin.dat").unwrap();
    assert!(fd.binary);
    assert!(fd.hunks.is_empty());
}

#[test]
fn huge_diff_truncated() {
    let t = TestRepo::new();
    t.commit("keep.txt", "k\n", "base");
    let big: String = (0..6000).map(|i| format!("row {i}\n")).collect();
    let sha = t.commit("big.txt", &big, "big");
    let repo = open(t.path()).unwrap();
    let fd = file_diff(&repo, &sha, "big.txt").unwrap();
    assert!(fd.truncated);
    let total: usize = fd.hunks.iter().map(|h| h.lines.len()).sum();
    assert_eq!(total, MAX_DIFF_LINES);
    assert_eq!(MAX_DIFF_LINES, 5_000);
}

#[test]
fn merge_commit_diffs_against_first_parent() {
    let t = TestRepo::new();
    t.commit("base.txt", "b\n", "base");
    t.branch("feat");
    t.commit("main.txt", "m\n", "on main");
    t.checkout("feat");
    t.commit("feat.txt", "f1\nf2\n", "on feat");
    t.checkout("main");
    let sha = t.merge("feat", "merge feat");
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert_eq!(d.parents.len(), 2);
    let got: Vec<_> = d
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.status, f.additions))
        .collect();
    assert_eq!(got, vec![("feat.txt", FileStatus::Added, 2)]);
}

#[test]
fn submodule_gitlink_is_modified_without_hunks() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "base");
    let c1 = "1111111111111111111111111111111111111111";
    let c2 = "2222222222222222222222222222222222222222";
    t.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{c1},sub"),
    ]);
    t.git(&["commit", "-q", "-m", "add sub"]);
    t.git(&["update-index", "--cacheinfo", &format!("160000,{c2},sub")]);
    t.git(&["commit", "-q", "-m", "bump sub"]);
    let sha = t.git(&["rev-parse", "HEAD"]);
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert_eq!(d.files.len(), 1);
    assert_eq!(d.files[0].status, FileStatus::Modified);
    assert!(!d.files[0].binary);
    let fd = file_diff(&repo, &sha, "sub").unwrap();
    assert!(!fd.binary && fd.hunks.is_empty());
}

#[test]
fn unchanged_path_is_an_error() {
    let t = TestRepo::new();
    let sha = t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    assert!(file_diff(&repo, &sha, "nope.txt").is_err());
}

#[test]
fn types_serialize_as_lowercase_camel_case() {
    let t = TestRepo::new();
    let sha = t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    let v = serde_json::to_value(commit_detail(&repo, &sha).unwrap()).unwrap();
    assert_eq!(v["files"][0]["status"], "added");
    assert!(v["authorName"].is_string() && v["files"][0]["oldPath"].is_null());
    let v = serde_json::to_value(file_diff(&repo, &sha, "a.txt").unwrap()).unwrap();
    assert_eq!(v["hunks"][0]["lines"][0]["kind"], "add");
}

#[test]
fn lone_cr_is_not_a_line_break() {
    let t = TestRepo::new();
    t.commit("cr.txt", "a\rb\nz\n", "base");
    let sha = t.commit("cr.txt", "a\rB\nz\n", "edit");
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert_eq!((d.files[0].additions, d.files[0].deletions), (1, 1));
    assert_eq!(numstat(&t, &sha)[0].1, "1");
    let fd = file_diff(&repo, &sha, "cr.txt").unwrap();
    let h = &fd.hunks[0];
    assert_eq!(h.lines.len(), 3);
    assert_eq!(h.lines[0].text, "a\rb");
    let out = t.git(&["show", "-U3", "--format=", &sha, "--", "cr.txt"]);
    assert!(out.lines().any(|l| l.starts_with(&h.header)), "{out}");
    assert_eq!(h.header, "@@ -1,2 +1,2 @@");
}

#[test]
fn oversized_blob_is_too_large_not_diffed() {
    let t = TestRepo::new();
    t.commit("keep.txt", "k\n", "base");
    let limit = ggit_core::diff::MAX_DIFF_BYTES as usize;
    let exact = "x\n".repeat(limit / 2);
    let sha = t.commit("exact.txt", &exact, "exactly at the cap");
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert!(!d.files[0].too_large);
    assert!(d.files[0].additions > 0);

    let over = format!("{exact}y\n");
    let sha = t.commit("over.txt", &over, "over the cap");
    let d = commit_detail(&repo, &sha).unwrap();
    let f = &d.files[0];
    assert!(f.too_large && !f.binary);
    assert_eq!((f.additions, f.deletions), (0, 0));
    let fd = file_diff(&repo, &sha, "over.txt").unwrap();
    assert!(fd.too_large && fd.hunks.is_empty() && !fd.binary);
}

#[test]
fn non_utf8_without_nul_is_decoded_lossily_not_binary() {
    let t = TestRepo::new();
    t.commit("keep.txt", "k\n", "base");
    std::fs::write(t.path().join("latin.txt"), b"caf\xe9\nok\n").unwrap();
    t.git(&["add", "latin.txt"]);
    t.git(&["commit", "-q", "-m", "latin1"]);
    let sha = t.git(&["rev-parse", "HEAD"]);
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert!(!d.files[0].binary);
    assert_eq!(d.files[0].additions, 2);
    let fd = file_diff(&repo, &sha, "latin.txt").unwrap();
    assert!(!fd.binary);
    assert_eq!(fd.hunks[0].lines[0].text, "caf\u{fffd}");
}

#[test]
fn rename_with_edits_diffs_old_to_new() {
    let t = TestRepo::new();
    t.commit("a.txt", &ten_lines(), "base");
    t.git(&["mv", "a.txt", "c.txt"]);
    std::fs::write(
        t.path().join("c.txt"),
        ten_lines().replace("line 5\n", "line five\n"),
    )
    .unwrap();
    t.git(&["add", "c.txt"]);
    t.git(&["commit", "-q", "-m", "rename and edit"]);
    let sha = t.git(&["rev-parse", "HEAD"]);
    let repo = open(t.path()).unwrap();
    let d = commit_detail(&repo, &sha).unwrap();
    assert_eq!(d.files.len(), 1);
    let f = &d.files[0];
    assert_eq!(
        (f.status, f.old_path.as_deref()),
        (FileStatus::Renamed, Some("a.txt"))
    );
    assert_eq!((f.additions, f.deletions), (1, 1));
    let out = t.git(&["show", "-M", "--numstat", "--format=", &sha]);
    assert!(out.starts_with("1\t1\t"), "{out}");
    let fd = file_diff(&repo, &sha, "c.txt").unwrap();
    assert_eq!(fd.hunks.len(), 1);
    let h = &fd.hunks[0];
    assert_eq!(h.header, "@@ -2,7 +2,7 @@");
    assert!(h
        .lines
        .iter()
        .any(|l| l.kind == LineKind::Del && l.text == "line 5"));
    assert!(h
        .lines
        .iter()
        .any(|l| l.kind == LineKind::Add && l.text == "line five"));
}

#[test]
fn commit_diff_reports_no_newline_at_eof_per_side() {
    let t = TestRepo::new();
    t.commit("a.txt", "one\ntwo", "base");
    let sha = t.commit("a.txt", "one\ntwo\nthree\n", "second");
    let repo = open(t.path()).unwrap();
    let d = file_diff(&repo, &sha, "a.txt").unwrap();
    assert!(d.no_newline_at_eof.old && !d.no_newline_at_eof.new);
    assert!(!d.submodule);
}
