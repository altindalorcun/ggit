//! Working-tree status, checked against `git status --porcelain=v2` as the oracle.

use ggit_core::repo::{self, HeadState, RepoError};
use ggit_core::status::{status, StatusEntry, StatusKind, WorkingStatus};
use ggit_core::testing::TestRepo;
use std::process::Command;

fn kind_from_xy(c: char) -> Option<StatusKind> {
    match c {
        'A' => Some(StatusKind::Added),
        'M' => Some(StatusKind::Modified),
        'D' => Some(StatusKind::Deleted),
        'R' => Some(StatusKind::Renamed),
        'T' => Some(StatusKind::Typechange),
        '.' => None,
        other => panic!("unexpected XY char {other}"),
    }
}

struct Oracle {
    upstream: Option<String>,
    staged: Vec<StatusEntry>,
    unstaged: Vec<StatusEntry>,
    untracked: Vec<StatusEntry>,
    conflicted: Vec<StatusEntry>,
}

/// Parses `git status --porcelain=v2 -z --untracked-files=all --branch`.
fn oracle(t: &TestRepo) -> Oracle {
    let out = Command::new("git")
        .current_dir(t.path())
        .args([
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
            "--branch",
        ])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("spawn git status");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let text = String::from_utf8(out.stdout).expect("utf8 status");
    let mut o = Oracle {
        upstream: None,
        staged: vec![],
        unstaged: vec![],
        untracked: vec![],
        conflicted: vec![],
    };
    let entry = |path: &str, old: Option<&str>, kind| StatusEntry {
        path: path.to_string(),
        old_path: old.map(str::to_string),
        kind,
    };
    let mut records = text.split('\0').filter(|r| !r.is_empty());
    while let Some(rec) = records.next() {
        if let Some(h) = rec.strip_prefix("# ") {
            if let Some(u) = h.strip_prefix("branch.upstream ") {
                o.upstream = Some(u.to_string());
            }
            // `branch.ab` is not compared: ahead/behind is `Repo::branch_divergence`.
            continue;
        }
        let kind = &rec[..1];
        match kind {
            "?" => o
                .untracked
                .push(entry(&rec[2..], None, StatusKind::Untracked)),
            "u" => {
                let path = rec.splitn(11, ' ').last().unwrap();
                o.conflicted.push(entry(path, None, StatusKind::Conflicted));
            }
            "1" | "2" => {
                let n = if kind == "1" { 9 } else { 10 };
                let parts: Vec<&str> = rec.splitn(n, ' ').collect();
                let xy: Vec<char> = parts[1].chars().collect();
                let path = parts[n - 1];
                let old = (kind == "2").then(|| records.next().unwrap());
                if let Some(k) = kind_from_xy(xy[0]) {
                    o.staged.push(entry(path, old, k));
                }
                if let Some(k) = kind_from_xy(xy[1]) {
                    o.unstaged.push(entry(path, None, k));
                }
            }
            other => panic!("unexpected record {other}: {rec}"),
        }
    }
    for l in [
        &mut o.staged,
        &mut o.unstaged,
        &mut o.untracked,
        &mut o.conflicted,
    ] {
        l.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
    }
    o
}

fn check(t: &TestRepo) -> WorkingStatus {
    let repo = repo::open(t.path()).unwrap();
    let s = status(&repo).unwrap();
    let o = oracle(t);
    assert_eq!(s.staged, o.staged, "staged");
    assert_eq!(s.unstaged, o.unstaged, "unstaged");
    assert_eq!(s.untracked, o.untracked, "untracked");
    assert_eq!(s.conflicted, o.conflicted, "conflicted");
    assert_eq!(s.upstream, o.upstream, "upstream");
    assert_eq!(
        s.is_clean,
        s.staged.is_empty()
            && s.unstaged.is_empty()
            && s.untracked.is_empty()
            && s.conflicted.is_empty()
    );
    s
}

fn write(t: &TestRepo, file: &str, content: &str) {
    let p = t.path().join(file);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, content).unwrap();
}

fn paths(v: &[StatusEntry]) -> Vec<&str> {
    v.iter().map(|e| e.path.as_str()).collect()
}

fn base() -> TestRepo {
    let t = TestRepo::new();
    t.commit("a.txt", "one\n", "c1");
    t.commit("b.txt", "two\n", "c2");
    t
}

#[test]
fn clean() {
    let t = base();
    let s = check(&t);
    assert!(s.is_clean);
    assert!(matches!(s.head, HeadState::Branch { .. }));
    assert_eq!(s.upstream, None);
}

#[test]
fn unstaged_modify() {
    let t = base();
    write(&t, "a.txt", "changed\n");
    let s = check(&t);
    assert!(!s.is_clean);
    assert!(s.staged.is_empty());
    assert_eq!(s.unstaged.len(), 1);
    assert_eq!(s.unstaged[0].kind, StatusKind::Modified);
}

#[test]
fn staged_add() {
    let t = base();
    write(&t, "new.txt", "n\n");
    t.git(&["add", "new.txt"]);
    let s = check(&t);
    assert_eq!(s.staged.len(), 1);
    assert_eq!(s.staged[0].kind, StatusKind::Added);
    assert!(s.unstaged.is_empty() && s.untracked.is_empty());
}

#[test]
fn staged_and_modified_again_appears_in_both() {
    let t = base();
    write(&t, "a.txt", "staged\n");
    t.git(&["add", "a.txt"]);
    write(&t, "a.txt", "worktree again\n");
    let s = check(&t);
    assert_eq!(paths(&s.staged), ["a.txt"]);
    assert_eq!(paths(&s.unstaged), ["a.txt"]);
}

#[test]
fn deleted_in_index_and_in_worktree() {
    let t = base();
    t.git(&["rm", "-q", "a.txt"]);
    std::fs::remove_file(t.path().join("b.txt")).unwrap();
    let s = check(&t);
    assert_eq!(s.staged[0].kind, StatusKind::Deleted);
    assert_eq!(s.unstaged[0].kind, StatusKind::Deleted);
    assert_eq!(paths(&s.staged), ["a.txt"]);
    assert_eq!(paths(&s.unstaged), ["b.txt"]);
}

#[test]
fn staged_rename() {
    let t = base();
    t.git(&["mv", "a.txt", "renamed.txt"]);
    let s = check(&t);
    assert_eq!(s.staged.len(), 1);
    assert_eq!(s.staged[0].kind, StatusKind::Renamed);
    assert_eq!(s.staged[0].path, "renamed.txt");
    assert_eq!(s.staged[0].old_path.as_deref(), Some("a.txt"));
}

#[test]
fn worktree_rename_is_deleted_plus_untracked() {
    let t = base();
    std::fs::rename(t.path().join("a.txt"), t.path().join("moved.txt")).unwrap();
    let s = check(&t);
    assert_eq!(s.unstaged[0].kind, StatusKind::Deleted);
    assert_eq!(paths(&s.untracked), ["moved.txt"]);
}

#[test]
fn untracked_in_new_nested_dir_is_listed_per_file() {
    let t = base();
    write(&t, "x/y/z/one.txt", "1");
    write(&t, "x/y/two.txt", "2");
    let s = check(&t);
    assert_eq!(paths(&s.untracked), ["x/y/two.txt", "x/y/z/one.txt"]);
}

#[test]
fn ignored_files_are_excluded() {
    let t = base();
    t.commit(".gitignore", "*.log\nbuild/\n", "ignore");
    write(&t, "debug.log", "x");
    write(&t, "build/out.bin", "x");
    write(&t, "secret.tmp", "x");
    std::fs::write(t.path().join(".git/info/exclude"), "*.tmp\n").unwrap();
    write(&t, "keep.txt", "x");
    let s = check(&t);
    assert_eq!(paths(&s.untracked), ["keep.txt"]);
}

#[test]
fn unicode_space_and_leading_dash_names() {
    let t = base();
    write(&t, "dir with space/ünï cödé.txt", "x");
    write(&t, "-dash.txt", "x");
    write(&t, "日本語.txt", "x");
    t.git(&["add", "--", "-dash.txt"]);
    let s = check(&t);
    assert_eq!(paths(&s.staged), ["-dash.txt"]);
    assert_eq!(s.untracked.len(), 2);
}

#[test]
fn unborn_head_with_staged_files() {
    let t = TestRepo::new();
    write(&t, "a.txt", "a");
    write(&t, "dir/b.txt", "b");
    t.git(&["add", "a.txt", "dir/b.txt"]);
    write(&t, "c.txt", "c");
    let s = check(&t);
    assert!(matches!(s.head, HeadState::Unborn { .. }));
    assert_eq!(paths(&s.staged), ["a.txt", "dir/b.txt"]);
    assert!(s.staged.iter().all(|e| e.kind == StatusKind::Added));
    assert_eq!(paths(&s.untracked), ["c.txt"]);
}

#[test]
fn ahead_behind_on_a_clone() {
    let origin = base();
    let clone = origin.clone_to();
    clone.commit("local1.txt", "1", "l1");
    clone.commit("local2.txt", "2", "l2");
    origin.commit("up.txt", "u", "u1");
    clone.git(&["fetch", "-q"]);
    let s = check(&clone);
    assert!(s.upstream.is_some());
}

/// `status()` must not walk history: with the upstream tip pointing at an object that
/// does not exist, any ahead/behind walk errors, while a refs-only read succeeds.
#[test]
fn status_does_not_walk_history() {
    let origin = base();
    let clone = origin.clone_to();
    clone.commit("local.txt", "1", "l1");
    let up_ref = clone.path().join(".git/refs/remotes/origin/main");
    let up_ref = if up_ref.exists() {
        up_ref
    } else {
        // Packed after the clone: write a loose ref, which takes precedence.
        std::fs::create_dir_all(up_ref.parent().unwrap()).unwrap();
        up_ref
    };
    std::fs::write(&up_ref, "1234567890123456789012345678901234567890\n").unwrap();
    let repo = repo::open(clone.path()).unwrap();
    let s = status(&repo).expect("status must not read upstream history");
    assert_eq!(s.upstream.as_deref(), Some("origin/main"));
}

/// Timing budget on the diverged 100k bench repo (see docs/perf.md); release only:
/// `GGIT_BENCH_REPO=<repo> cargo test --release -p ggit-core --test status bench_status -- --ignored --nocapture`.
#[test]
#[ignore = "benchmark; needs GGIT_BENCH_REPO"]
fn bench_status_on_diverged_repo() {
    let Some(path) = std::env::var_os("GGIT_BENCH_REPO") else {
        eprintln!("bench_status: GGIT_BENCH_REPO is not set; skipping");
        return;
    };
    let repo = repo::open(std::path::Path::new(&path)).unwrap();
    let mut runs = Vec::new();
    for _ in 0..3 {
        let t0 = std::time::Instant::now();
        let s = status(&repo).unwrap();
        runs.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert!(s.upstream.is_some(), "bench repo must have HEAD's upstream");
    }
    println!("status_ms runs={runs:.1?}");
    let best = runs.iter().cloned().fold(f64::MAX, f64::min);
    assert!(best < 300.0, "status took {best:.1} ms");
}

#[test]
fn merge_conflict_appears_only_in_conflicted() {
    let t = base();
    t.branch("topic");
    t.commit("a.txt", "main side\n", "main change");
    t.checkout("topic");
    t.commit("a.txt", "topic side\n", "topic change");
    t.checkout("main");
    let out = Command::new("git")
        .current_dir(t.path())
        .args(["merge", "topic"])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .envs(IDENTITY)
        .output()
        .unwrap();
    assert!(!out.status.success(), "merge should conflict");
    write(&t, "other.txt", "o");
    let s = check(&t);
    assert_eq!(paths(&s.conflicted), ["a.txt"]);
    assert_eq!(s.conflicted[0].kind, StatusKind::Conflicted);
    assert!(s.staged.iter().all(|e| e.path != "a.txt"));
    assert!(s.unstaged.iter().all(|e| e.path != "a.txt"));
}

#[test]
fn bare_repository_is_rejected() {
    let t = base();
    let dir = tempfile::tempdir().unwrap();
    let dst = dir.path().join("bare.git");
    t.git(&[
        "clone",
        "-q",
        "--bare",
        t.path().to_str().unwrap(),
        dst.to_str().unwrap(),
    ]);
    let repo = repo::open(&dst).unwrap();
    match status(&repo) {
        Err(RepoError::Bare(_)) => {}
        other => panic!("expected Bare, got {other:?}"),
    }
    assert_eq!(
        serde_json::to_value(status(&repo).unwrap_err()).unwrap()["kind"],
        "bare"
    );
}

#[cfg(unix)]
#[test]
fn exec_bit_change() {
    use std::os::unix::fs::PermissionsExt;
    let t = base();
    let p = t.path().join("a.txt");
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    let s = check(&t);
    assert_eq!(s.unstaged.len(), 1);
    assert_eq!(s.unstaged[0].kind, StatusKind::Modified);
    t.git(&["add", "a.txt"]);
    let s = check(&t);
    assert_eq!(s.staged[0].kind, StatusKind::Modified);
    assert!(s.unstaged.is_empty());
}

#[cfg(unix)]
#[test]
fn file_to_symlink_is_typechange() {
    let t = base();
    std::fs::remove_file(t.path().join("a.txt")).unwrap();
    std::os::unix::fs::symlink("b.txt", t.path().join("a.txt")).unwrap();
    let s = check(&t);
    assert_eq!(s.unstaged[0].kind, StatusKind::Typechange);
    t.git(&["add", "a.txt"]);
    let s = check(&t);
    assert_eq!(s.staged[0].kind, StatusKind::Typechange);
}

#[test]
fn intent_to_add_matches_git() {
    let t = base();
    write(&t, "n.txt", "n");
    t.git(&["add", "-N", "n.txt"]);
    check(&t);
}

#[test]
fn submodule_head_moved_is_modified() {
    let sub = TestRepo::new();
    sub.commit("s.txt", "1", "s1");
    let t = base();
    t.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sub.path().to_str().unwrap(),
        "sm",
    ]);
    t.git(&["commit", "-q", "-m", "add sm"]);
    sub.commit("s2.txt", "2", "s2");
    let smdir = t.path().join("sm");
    let run = |args: &[&str]| {
        let o = Command::new("git")
            .current_dir(&smdir)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    };
    run(&["pull", "-q", "origin", "main"]);
    let s = check(&t);
    assert_eq!(paths(&s.unstaged), ["sm"]);
    assert_eq!(s.unstaged[0].kind, StatusKind::Modified);
}

/// A committer identity: without one, `git merge` fails before merging wherever git
/// cannot guess one from the host (containers, CI).
const IDENTITY: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "Test"),
    ("GIT_AUTHOR_EMAIL", "test@example.com"),
    ("GIT_COMMITTER_NAME", "Test"),
    ("GIT_COMMITTER_EMAIL", "test@example.com"),
];

fn git_in(dir: &std::path::Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .envs(IDENTITY)
        .output()
        .unwrap()
}

#[test]
fn dirty_submodule_worktree_is_modified_not_clean() {
    let sub = TestRepo::new();
    sub.commit("s.txt", "1\n", "s1");
    let t = base();
    t.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sub.path().to_str().unwrap(),
        "sm",
    ]);
    t.git(&["commit", "-q", "-m", "add sm"]);
    assert!(check(&t).is_clean);
    std::fs::write(t.path().join("sm/s.txt"), "dirty\n").unwrap();
    write(&t, "sm/untr.txt", "new");
    let s = check(&t);
    assert!(!s.is_clean);
    assert_eq!(paths(&s.unstaged), ["sm"]);
    assert_eq!(s.unstaged[0].kind, StatusKind::Modified);
    assert!(s.untracked.is_empty());
}

#[test]
fn stat_only_changes_count_as_needs_index_refresh() {
    let t = base();
    t.commit("c.txt", "three\n", "c3");
    // Rewrite identical content: mtime changes, content does not.
    for f in ["a.txt", "b.txt", "c.txt"] {
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(t.path().join(f), std::fs::read(t.path().join(f)).unwrap()).unwrap();
    }
    let s = check(&t);
    assert!(s.needs_index_refresh);
    assert!(s.unstaged.is_empty() && s.is_clean);
}

#[cfg(unix)]
#[test]
fn ignored_directory_is_not_walked() {
    use std::os::unix::fs::PermissionsExt;
    let t = base();
    t.commit(".gitignore", "node_modules/\n", "ignore");
    for i in 0..1000 {
        write(&t, &format!("node_modules/pkg{}/f{i}.js", i % 10), "x");
    }
    let locked = t.path().join("node_modules/locked");
    std::fs::create_dir_all(&locked).unwrap();
    std::fs::write(locked.join("hidden.js"), "x").unwrap();
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    struct Restore(std::path::PathBuf);
    impl Drop for Restore {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
        }
    }
    let _restore = Restore(locked);
    let s = check(&t);
    assert!(s.is_clean);
}

#[test]
fn deleted_by_us_conflict() {
    let t = base();
    t.branch("topic");
    t.git(&["rm", "-q", "a.txt"]);
    t.git(&["commit", "-q", "-m", "delete a"]);
    t.checkout("topic");
    t.commit("a.txt", "topic edit\n", "edit a");
    t.checkout("main");
    assert!(!git_in(t.path(), &["merge", "topic"]).status.success());
    let s = check(&t);
    assert_eq!(paths(&s.conflicted), ["a.txt"]);
    assert!(s.staged.is_empty() && s.unstaged.is_empty());
}

#[test]
fn both_added_conflict() {
    let t = base();
    t.branch("topic");
    t.commit("new.txt", "main\n", "main adds");
    t.checkout("topic");
    t.commit("new.txt", "topic\n", "topic adds");
    t.checkout("main");
    assert!(!git_in(t.path(), &["merge", "topic"]).status.success());
    let s = check(&t);
    assert_eq!(paths(&s.conflicted), ["new.txt"]);
    assert!(s.staged.is_empty() && s.unstaged.is_empty());
}

#[test]
fn submodule_ignore_dirty_in_gitmodules_is_honoured() {
    let sub = TestRepo::new();
    sub.commit("s.txt", "1\n", "s1");
    let t = base();
    t.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sub.path().to_str().unwrap(),
        "sm",
    ]);
    t.git(&[
        "config",
        "-f",
        ".gitmodules",
        "submodule.sm.ignore",
        "dirty",
    ]);
    t.git(&["add", ".gitmodules"]);
    t.git(&["commit", "-q", "-m", "add sm"]);
    std::fs::write(t.path().join("sm/s.txt"), "dirty\n").unwrap();
    write(&t, "sm/untr.txt", "new");
    let s = check(&t);
    assert!(s.is_clean, "{s:?}");
}
