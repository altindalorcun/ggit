//! Write operations as previewable plans, executed against real repositories. The
//! oracle is always git itself: index blobs (`git cat-file blob :<path>`), working-tree
//! bytes, `git status --porcelain=v2` and `git diff --cached`.

use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli};
use ggit_core::diff::{worktree_diff, DiffSide};
use ggit_core::error::{ErrorKind, GitError};
use ggit_core::ops::{
    classify_error, execute, plan_commit, plan_discard, plan_discard_hunk, plan_stage,
    plan_stage_hunk, plan_unstage, plan_unstage_hunk, OpKind, OpPlan, RiskyConsequence,
    ARGV_PATH_BUDGET,
};
use ggit_core::repo::{open, RepoError};
use ggit_core::testing::TestRepo;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, Once};

#[derive(Default)]
struct VecSink(Mutex<Vec<CommandLogEntry>>);

impl CommandSink for VecSink {
    fn record(&self, entry: CommandLogEntry) {
        self.0.lock().unwrap().push(entry);
    }
}

fn empty_config() -> PathBuf {
    PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("ops-empty-gitconfig")
}

/// A `GitCli` whose children see no global or system git config (no user identity,
/// signing or hooks path from the developer's machine).
fn cli() -> (GitCli, Arc<VecSink>) {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        std::fs::write(empty_config(), "").unwrap();
        // std serializes environment access, so this is safe next to running tests.
        std::env::set_var("GIT_CONFIG_GLOBAL", empty_config());
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    });
    let sink = Arc::new(VecSink::default());
    (GitCli::discover(sink.clone()).expect("git on PATH"), sink)
}

/// A repository with a local identity, so commits run through `GitCli` succeed.
fn test_repo() -> TestRepo {
    let t = TestRepo::new();
    t.git(&["config", "user.name", "Test"]);
    t.git(&["config", "user.email", "test@example.com"]);
    t
}

async fn run(t: &TestRepo, plan: &OpPlan) -> Result<(), GitError> {
    let (git, _) = cli();
    execute(&git, t.path(), None, plan).await.map(|_| ())
}

fn git_raw(t: &TestRepo, args: &[&str]) -> Vec<u8> {
    let out = Command::new("git")
        .current_dir(t.path())
        .args(["-c", "core.quotePath=false"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", empty_config())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}

/// The staged blob of `path`, byte for byte.
fn index_blob(t: &TestRepo, path: &str) -> Vec<u8> {
    git_raw(t, &["cat-file", "blob", &format!(":{path}")])
}

fn worktree(t: &TestRepo, path: &str) -> Vec<u8> {
    std::fs::read(t.path().join(path)).unwrap()
}

fn write(t: &TestRepo, path: &str, content: impl AsRef<[u8]>) {
    let p = t.path().join(path);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, content).unwrap();
}

/// `(XY, path)` per entry of `git status --porcelain=v2 -z --untracked-files=all`.
fn porcelain(t: &TestRepo) -> Vec<(String, String)> {
    let out = git_raw(
        t,
        &["status", "--porcelain=v2", "-z", "--untracked-files=all"],
    );
    let out = String::from_utf8(out).unwrap();
    let mut entries = Vec::new();
    for rec in out.split('\0').filter(|r| !r.is_empty()) {
        if let Some(p) = rec.strip_prefix("? ") {
            entries.push(("??".to_string(), p.to_string()));
        } else if rec.starts_with("1 ") {
            let f: Vec<&str> = rec.splitn(9, ' ').collect();
            entries.push((f[1].to_string(), f[8].to_string()));
        } else {
            panic!("unexpected porcelain record {rec:?}");
        }
    }
    entries.sort_by(|a, b| a.1.cmp(&b.1));
    entries
}

fn entry(xy: &str, path: &str) -> (String, String) {
    (xy.to_string(), path.to_string())
}

fn args(plan: &OpPlan) -> Vec<Vec<&str>> {
    plan.invocations
        .iter()
        .map(|i| i.args.iter().map(String::as_str).collect())
        .collect()
}

fn numbered(n: usize) -> String {
    (1..=n).map(|i| format!("line {i}\n")).collect()
}

fn stdin_text(plan: &OpPlan) -> String {
    String::from_utf8(plan.invocations[0].stdin.clone().unwrap()).unwrap()
}

/// Hunk headers of `git diff [--cached] -U3 -- <path>`.
fn git_hunk_headers(t: &TestRepo, cached: bool, path: &str) -> Vec<String> {
    let mut a = vec!["diff"];
    if cached {
        a.push("--cached");
    }
    a.extend(["-U3", "--", path]);
    String::from_utf8_lossy(&git_raw(t, &a))
        .lines()
        .filter(|l| l.starts_with("@@"))
        .map(|l| l[..l.rfind("@@").unwrap() + 2].to_string())
        .collect()
}

fn failed_output(err: GitError) -> String {
    match err {
        GitError::Failed { stderr, .. } => stderr,
        other => panic!("expected Failed, got {other:?}"),
    }
}

// ---- stage / unstage -------------------------------------------------------------

#[tokio::test]
async fn stage_adds_new_modified_deleted_and_awkward_paths() {
    let t = test_repo();
    t.commit("tracked.txt", "a\n", "base");
    t.commit("gone.txt", "g\n", "base 2");
    write(&t, "tracked.txt", "b\n");
    std::fs::remove_file(t.path().join("gone.txt")).unwrap();
    for p in [
        "-dash.txt",
        "with space.txt",
        "çalışma.txt",
        "nested/deep/new.txt",
    ] {
        write(&t, p, "x\n");
    }
    let paths = [
        "-dash.txt",
        "with space.txt",
        "çalışma.txt",
        "nested/deep/new.txt",
        "tracked.txt",
        "gone.txt",
    ];
    let repo = open(t.path()).unwrap();
    let plan = plan_stage(&repo, &paths).unwrap();
    let mut expected = vec!["--literal-pathspecs", "add", "--"];
    expected.extend(paths);
    assert_eq!(args(&plan), vec![expected]);
    assert!(plan.risky.is_none());
    assert!(plan.invocations[0].stdin.is_none());
    run(&t, &plan).await.unwrap();
    assert_eq!(
        porcelain(&t),
        vec![
            entry("A.", "-dash.txt"),
            entry("D.", "gone.txt"),
            entry("A.", "nested/deep/new.txt"),
            entry("M.", "tracked.txt"),
            entry("A.", "with space.txt"),
            entry("A.", "çalışma.txt"),
        ]
    );
}

#[tokio::test]
async fn unstage_restores_the_index_from_head() {
    let t = test_repo();
    t.commit("tracked.txt", "a\n", "base");
    write(&t, "tracked.txt", "b\n");
    write(&t, "-dash.txt", "x\n");
    write(&t, "çalışma.txt", "x\n");
    t.git(&["add", "--", "tracked.txt", "-dash.txt", "çalışma.txt"]);
    let repo = open(t.path()).unwrap();
    let paths = ["tracked.txt", "-dash.txt", "çalışma.txt"];
    let plan = plan_unstage(&repo, &paths).unwrap();
    let mut expected = vec!["--literal-pathspecs", "restore", "--staged", "--"];
    expected.extend(paths);
    assert_eq!(args(&plan), vec![expected]);
    run(&t, &plan).await.unwrap();
    assert_eq!(
        porcelain(&t),
        vec![
            entry("??", "-dash.txt"),
            entry(".M", "tracked.txt"),
            entry("??", "çalışma.txt"),
        ]
    );
    assert_eq!(worktree(&t, "tracked.txt"), b"b\n");
}

#[tokio::test]
async fn unstage_in_unborn_repo_uses_rm_cached_and_keeps_the_file() {
    let t = test_repo();
    write(&t, "a.txt", "staged\n");
    write(&t, "b.txt", "b\n");
    t.git(&["add", "a.txt", "b.txt"]);
    // Staged content that differs from the working tree (rm --cached refuses this without -f).
    write(&t, "a.txt", "staged\nthen edited\n");
    let repo = open(t.path()).unwrap();
    let plan = plan_unstage(&repo, &["a.txt"]).unwrap();
    assert_eq!(
        args(&plan),
        vec![vec![
            "--literal-pathspecs",
            "rm",
            "--cached",
            "-r",
            "-f",
            "--quiet",
            "--",
            "a.txt"
        ]]
    );
    run(&t, &plan).await.unwrap();
    assert_eq!(
        porcelain(&t),
        vec![entry("??", "a.txt"), entry("A.", "b.txt")]
    );
    assert_eq!(worktree(&t, "a.txt"), b"staged\nthen edited\n");
}

#[tokio::test]
async fn path_lists_are_validated_before_any_plan_is_built() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    let bad = [
        "../outside.txt",
        ".git/config",
        "sub/.GIT/hooks/pre-commit",
        "/etc/passwd",
        "",
    ];
    for p in bad {
        for result in [
            plan_stage(&repo, &[p]),
            plan_unstage(&repo, &[p]),
            plan_discard(&repo, &[p]),
            plan_stage_hunk(&repo, p, DiffSide::Unstaged, 0),
            plan_unstage_hunk(&repo, p, 0),
            plan_discard_hunk(&repo, p, 0),
        ] {
            assert!(
                matches!(result, Err(RepoError::InvalidPath(_))),
                "{p:?}: {:?}",
                result.map(|p| p.invocations)
            );
        }
    }
    let none: [&str; 0] = [];
    for result in [
        plan_stage(&repo, &none),
        plan_unstage(&repo, &none),
        plan_discard(&repo, &none),
    ] {
        assert!(matches!(result, Err(RepoError::InvalidPath(_))));
    }
}

// ---- stage / unstage hunks -------------------------------------------------------

/// `numbered(30)` with lines 2, 15 and 28 replaced: three separate hunks.
fn three_hunks(eol: &str) -> (Vec<u8>, Vec<u8>) {
    let mk = |edit: &dyn Fn(usize) -> Option<&'static str>| -> Vec<u8> {
        (1..=30)
            .map(|i| match edit(i) {
                Some(s) => format!("{s}{eol}"),
                None => format!("line {i}{eol}"),
            })
            .collect::<String>()
            .into_bytes()
    };
    let base = mk(&|_| None);
    let edited = mk(&|i| match i {
        2 => Some("TWO"),
        15 => Some("FIFTEEN"),
        28 => Some("TWENTY-EIGHT"),
        _ => None,
    });
    (base, edited)
}

/// `numbered(30)`-style content with only the lines in `edits` replaced.
fn with_edits(eol: &str, edits: &[usize]) -> Vec<u8> {
    let (_, all) = three_hunks(eol);
    let (base, _) = three_hunks(eol);
    let split = |b: &[u8]| -> Vec<Vec<u8>> {
        b.split_inclusive(|&c| c == b'\n')
            .map(<[u8]>::to_vec)
            .collect()
    };
    let (base, all) = (split(&base), split(&all));
    (0..30)
        .flat_map(|i| {
            if edits.contains(&(i + 1)) {
                all[i].clone()
            } else {
                base[i].clone()
            }
        })
        .collect()
}

async fn stage_middle_hunk(eol: &str) {
    let t = test_repo();
    let (base, edited) = three_hunks(eol);
    write(&t, "a.txt", &base);
    t.git(&["add", "a.txt"]);
    t.git(&["commit", "-q", "-m", "base"]);
    write(&t, "a.txt", &edited);
    let repo = open(t.path()).unwrap();
    let shown = worktree_diff(&repo, "a.txt", DiffSide::Unstaged).unwrap();
    assert_eq!(shown.hunks.len(), 3);

    let plan = plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 1).unwrap();
    assert_eq!(
        args(&plan),
        vec![vec!["apply", "--cached", "--whitespace=nowarn", "-"]]
    );
    assert!(plan.risky.is_none());
    run(&t, &plan).await.unwrap();

    assert_eq!(index_blob(&t, "a.txt"), with_edits(eol, &[15]));
    assert_eq!(worktree(&t, "a.txt"), edited, "worktree untouched");
    assert_eq!(
        git_hunk_headers(&t, true, "a.txt"),
        vec![shown.hunks[1].header.clone()]
    );
    assert_eq!(
        git_hunk_headers(&t, false, "a.txt"),
        vec![shown.hunks[0].header.clone(), shown.hunks[2].header.clone()]
    );
}

#[tokio::test]
async fn stage_hunk_two_of_three_stages_only_it() {
    stage_middle_hunk("\n").await;
}

#[tokio::test]
async fn stage_hunk_keeps_crlf_bytes() {
    stage_middle_hunk("\r\n").await;
}

#[tokio::test]
async fn stage_hunk_patch_is_exact() {
    let t = test_repo();
    t.commit("a.txt", "one\ntwo\nthree\n", "base");
    write(&t, "a.txt", "one\nTWO\nthree\n");
    let repo = open(t.path()).unwrap();
    let plan = plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 0).unwrap();
    assert_eq!(
        stdin_text(&plan),
        "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n"
    );
}

#[tokio::test]
async fn stage_hunk_at_eof_without_trailing_newline() {
    let t = test_repo();
    let base = numbered(30).trim_end().to_string(); // "... line 30" without "\n"
    t.commit("a.txt", &base, "base");
    let edited = base.replace("line 2\n", "TWO\n").replace("line 30", "LAST");
    write(&t, "a.txt", &edited);
    let repo = open(t.path()).unwrap();
    let plan = plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 1).unwrap();
    let patch = stdin_text(&plan);
    assert!(
        patch.ends_with(
            "-line 30\n\\ No newline at end of file\n+LAST\n\\ No newline at end of file\n"
        ),
        "{patch}"
    );
    run(&t, &plan).await.unwrap();
    assert_eq!(
        index_blob(&t, "a.txt"),
        base.replace("line 30", "LAST").into_bytes()
    );
}

#[tokio::test]
async fn stage_hunk_adding_and_removing_the_final_newline() {
    for (old, new) in [
        ("a\nb", "a\nb\nc\n"),
        ("a\nb\n", "a\nB"),
        ("x\r\ny", "x\r\ny\r\n"),
        ("same\nend", "same\nend\n"),
    ] {
        let t = test_repo();
        t.commit("f.txt", old, "base");
        write(&t, "f.txt", new);
        let repo = open(t.path()).unwrap();
        let plan = plan_stage_hunk(&repo, "f.txt", DiffSide::Unstaged, 0).unwrap();
        run(&t, &plan).await.unwrap();
        assert_eq!(
            index_blob(&t, "f.txt"),
            new.as_bytes(),
            "{old:?} -> {new:?}"
        );
    }
}

#[tokio::test]
async fn stage_hunk_with_non_utf8_lines_is_byte_exact() {
    let t = test_repo();
    let base = [b"x\n".as_slice(), b"\xff\xfe\n", b"y\n"].concat();
    let edited = [b"x\n".as_slice(), b"\xfe\xff\n", b"y\n"].concat();
    write(&t, "bytes.txt", &base);
    t.git(&["add", "bytes.txt"]);
    t.git(&["commit", "-q", "-m", "base"]);
    write(&t, "bytes.txt", &edited);
    let repo = open(t.path()).unwrap();
    // Lossy decoding maps both lines to U+FFFD U+FFFD; the diff must still see the change.
    let shown = worktree_diff(&repo, "bytes.txt", DiffSide::Unstaged).unwrap();
    assert_eq!(shown.hunks.len(), 1);
    let plan = plan_stage_hunk(&repo, "bytes.txt", DiffSide::Unstaged, 0).unwrap();
    run(&t, &plan).await.unwrap();
    assert_eq!(index_blob(&t, "bytes.txt"), edited);
}

#[tokio::test]
async fn stage_hunk_works_for_awkward_paths() {
    let mut names = vec![
        "with space.txt",
        "-dash.txt",
        "çalışma.txt",
        "dir with space/a b.txt",
    ];
    if cfg!(unix) {
        // Not representable on Windows file systems.
        names.extend([
            "tab\there.txt",
            "q\"uote.txt",
            "back\\slash.txt",
            "new\nline.txt",
        ]);
    }
    for name in names {
        let t = test_repo();
        t.commit(name, &numbered(10), "base");
        let edited = numbered(10).replace("line 5\n", "FIVE\n");
        write(&t, name, &edited);
        let repo = open(t.path()).unwrap();
        let plan = plan_stage_hunk(&repo, name, DiffSide::Unstaged, 0).unwrap();
        run(&t, &plan)
            .await
            .unwrap_or_else(|e| panic!("{name:?}: {e}\n{}", stdin_text(&plan)));
        assert_eq!(index_blob(&t, name), edited.as_bytes(), "{name:?}");
    }
}

#[tokio::test]
async fn special_characters_are_c_quoted_in_patch_headers() {
    if cfg!(not(unix)) {
        return;
    }
    let t = test_repo();
    let name = "a\"b\\c\td.txt";
    t.commit(name, "x\n", "base");
    write(&t, name, "y\n");
    let repo = open(t.path()).unwrap();
    let plan = plan_stage_hunk(&repo, name, DiffSide::Unstaged, 0).unwrap();
    let q = "a\\\"b\\\\c\\td.txt";
    assert!(
        stdin_text(&plan).starts_with(&format!(
            "diff --git \"a/{q}\" \"b/{q}\"\n--- \"a/{q}\"\n+++ \"b/{q}\"\n"
        )),
        "{}",
        stdin_text(&plan)
    );
    // Spaces stay unquoted, with git's trailing tab on the ---/+++ lines.
    let t = test_repo();
    t.commit("a b.txt", "x\n", "base");
    write(&t, "a b.txt", "y\n");
    let repo = open(t.path()).unwrap();
    let plan = plan_stage_hunk(&repo, "a b.txt", DiffSide::Unstaged, 0).unwrap();
    assert!(stdin_text(&plan)
        .starts_with("diff --git a/a b.txt b/a b.txt\n--- a/a b.txt\t\n+++ b/a b.txt\t\n"));
}

#[tokio::test]
async fn unstage_hunk_reverses_exactly_that_hunk() {
    for eol in ["\n", "\r\n"] {
        let t = test_repo();
        let (base, edited) = three_hunks(eol);
        write(&t, "a.txt", &base);
        t.git(&["add", "a.txt"]);
        t.git(&["commit", "-q", "-m", "base"]);
        write(&t, "a.txt", &edited);
        t.git(&["add", "a.txt"]);
        let repo = open(t.path()).unwrap();
        let shown = worktree_diff(&repo, "a.txt", DiffSide::Staged).unwrap();
        let plan = plan_unstage_hunk(&repo, "a.txt", 1).unwrap();
        assert_eq!(
            args(&plan),
            vec![vec![
                "apply",
                "--cached",
                "--reverse",
                "--whitespace=nowarn",
                "-"
            ]]
        );
        run(&t, &plan).await.unwrap();
        assert_eq!(index_blob(&t, "a.txt"), with_edits(eol, &[2, 28]));
        assert_eq!(worktree(&t, "a.txt"), edited);
        assert_eq!(
            git_hunk_headers(&t, false, "a.txt"),
            vec![shown.hunks[1].header.clone()]
        );
    }
}

#[tokio::test]
async fn unstage_hunk_at_eof_without_trailing_newline() {
    let t = test_repo();
    t.commit("f.txt", "a\nb\nc", "base");
    write(&t, "f.txt", "a\nb\nC");
    t.git(&["add", "f.txt"]);
    let repo = open(t.path()).unwrap();
    let plan = plan_unstage_hunk(&repo, "f.txt", 0).unwrap();
    run(&t, &plan).await.unwrap();
    assert_eq!(index_blob(&t, "f.txt"), b"a\nb\nc");
    assert_eq!(worktree(&t, "f.txt"), b"a\nb\nC");
}

#[tokio::test]
async fn stage_hunk_of_untracked_file_adds_it() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    write(&t, "new dir/çalışma.txt", "x\ny");
    let repo = open(t.path()).unwrap();
    let plan = plan_stage_hunk(&repo, "new dir/çalışma.txt", DiffSide::Untracked, 0).unwrap();
    assert_eq!(
        args(&plan),
        vec![vec!["apply", "--cached", "--whitespace=nowarn", "-"]]
    );
    assert_eq!(
        stdin_text(&plan),
        "diff --git a/new dir/çalışma.txt b/new dir/çalışma.txt\nnew file mode 100644\n\
         --- /dev/null\n+++ b/new dir/çalışma.txt\t\n@@ -0,0 +1,2 @@\n+x\n+y\n\\ No newline at end of file\n"
    );
    run(&t, &plan).await.unwrap();
    assert_eq!(index_blob(&t, "new dir/çalışma.txt"), b"x\ny");
    assert_eq!(porcelain(&t), vec![entry("A.", "new dir/çalışma.txt")]);
}

#[cfg(unix)]
#[tokio::test]
async fn stage_hunk_of_untracked_executable_keeps_the_mode() {
    use std::os::unix::fs::PermissionsExt;
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    write(&t, "run.sh", "#!/bin/sh\n");
    std::fs::set_permissions(
        t.path().join("run.sh"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    let repo = open(t.path()).unwrap();
    let plan = plan_stage_hunk(&repo, "run.sh", DiffSide::Untracked, 0).unwrap();
    assert!(stdin_text(&plan).contains("\nnew file mode 100755\n"));
    run(&t, &plan).await.unwrap();
    let ls = git_raw(&t, &["ls-files", "-s", "--", "run.sh"]);
    assert!(String::from_utf8_lossy(&ls).starts_with("100755 "));
}

#[tokio::test]
async fn hunk_of_a_deleted_file_stages_and_unstages_the_deletion() {
    let t = test_repo();
    t.commit("keep.txt", "k\n", "base");
    t.commit("gone.txt", "a\nb\n", "base 2");
    std::fs::remove_file(t.path().join("gone.txt")).unwrap();
    let repo = open(t.path()).unwrap();
    let plan = plan_stage_hunk(&repo, "gone.txt", DiffSide::Unstaged, 0).unwrap();
    assert!(
        stdin_text(&plan).starts_with(
            "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n"
        ),
        "{}",
        stdin_text(&plan)
    );
    run(&t, &plan).await.unwrap();
    assert_eq!(porcelain(&t), vec![entry("D.", "gone.txt")]);

    let repo = open(t.path()).unwrap();
    let plan = plan_unstage_hunk(&repo, "gone.txt", 0).unwrap();
    run(&t, &plan).await.unwrap();
    assert_eq!(porcelain(&t), vec![entry(".D", "gone.txt")]);
    assert_eq!(index_blob(&t, "gone.txt"), b"a\nb\n");
}

#[tokio::test]
async fn unstage_hunk_of_a_staged_new_file_removes_it_from_the_index() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    write(&t, "new.txt", "n\n");
    t.git(&["add", "new.txt"]);
    let repo = open(t.path()).unwrap();
    let plan = plan_unstage_hunk(&repo, "new.txt", 0).unwrap();
    run(&t, &plan).await.unwrap();
    assert_eq!(porcelain(&t), vec![entry("??", "new.txt")]);
    assert_eq!(worktree(&t, "new.txt"), b"n\n");
}

#[tokio::test]
async fn hunks_that_cannot_be_patched_are_hunk_unavailable() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    t.commit("bin.dat", "\0\x01\x02", "bin");
    write(&t, "a.txt", "b\n");
    write(&t, "bin.dat", "\0\x03");
    let repo = open(t.path()).unwrap();
    let unavailable = |r: Result<OpPlan, RepoError>| match r {
        Err(e) => {
            assert_eq!(e.kind(), ErrorKind::HunkUnavailable, "{e}");
        }
        Ok(p) => panic!("expected hunkUnavailable, got {:?}", p.invocations),
    };
    unavailable(plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 1));
    unavailable(plan_stage_hunk(&repo, "a.txt", DiffSide::Staged, 0));
    unavailable(plan_discard_hunk(&repo, "a.txt", 7));
    unavailable(plan_stage_hunk(&repo, "bin.dat", DiffSide::Unstaged, 0));
    unavailable(plan_unstage_hunk(&repo, "a.txt", 0)); // nothing staged
}

#[cfg(unix)]
#[tokio::test]
async fn hunk_of_a_typechange_is_hunk_unavailable() {
    let t = test_repo();
    t.commit("link", "target\n", "base");
    std::fs::remove_file(t.path().join("link")).unwrap();
    std::os::unix::fs::symlink("target", t.path().join("link")).unwrap();
    let repo = open(t.path()).unwrap();
    let err = plan_stage_hunk(&repo, "link", DiffSide::Unstaged, 0).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::HunkUnavailable);
}

#[tokio::test]
async fn stale_hunk_plan_fails_as_patch_failed() {
    let t = test_repo();
    t.commit("a.txt", "one\ntwo\nthree\n", "base");
    write(&t, "a.txt", "one\nTWO\nthree\n");
    let repo = open(t.path()).unwrap();
    let plan = plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 0).unwrap();
    // The index moves on before the plan runs.
    write(&t, "a.txt", "other\n");
    t.git(&["add", "a.txt"]);
    let out = failed_output(run(&t, &plan).await.unwrap_err());
    assert_eq!(plan.kind, OpKind::Apply);
    assert_eq!(
        classify_error(plan.kind, &out),
        Some(ErrorKind::PatchFailed),
        "{out}"
    );
    assert_eq!(index_blob(&t, "a.txt"), b"other\n");
}

// ---- discard ---------------------------------------------------------------------

#[tokio::test]
async fn discard_restores_tracked_and_cleans_untracked() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    t.commit("deleted.txt", "d\n", "base 2");
    write(&t, "a.txt", "edited\n");
    std::fs::remove_file(t.path().join("deleted.txt")).unwrap();
    write(&t, "staged-new.txt", "staged\n");
    t.git(&["add", "staged-new.txt"]);
    write(&t, "staged-new.txt", "staged\nthen edited\n");
    write(&t, "nested/u.txt", "untracked\n");
    write(&t, "-dash.txt", "untracked\n");
    write(&t, "keep.txt", "not selected\n");
    let paths = [
        "a.txt",
        "nested/u.txt",
        "deleted.txt",
        "staged-new.txt",
        "-dash.txt",
    ];
    let repo = open(t.path()).unwrap();
    let plan = plan_discard(&repo, &paths).unwrap();
    assert_eq!(
        args(&plan),
        vec![
            vec![
                "--literal-pathspecs",
                "restore",
                "--worktree",
                "--",
                "a.txt",
                "deleted.txt",
                "staged-new.txt"
            ],
            vec![
                "--literal-pathspecs",
                "clean",
                "-f",
                "-q",
                "--",
                "nested/u.txt",
                "-dash.txt"
            ],
        ]
    );
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::DiscardChanges {
            revert: vec![
                "a.txt".into(),
                "deleted.txt".into(),
                "staged-new.txt".into()
            ],
            delete: vec!["nested/u.txt".into(), "-dash.txt".into()],
        })
    );
    run(&t, &plan).await.unwrap();
    assert_eq!(worktree(&t, "a.txt"), b"a\n");
    assert_eq!(worktree(&t, "deleted.txt"), b"d\n");
    assert_eq!(worktree(&t, "staged-new.txt"), b"staged\n");
    assert!(!t.path().join("nested/u.txt").exists());
    assert!(!t.path().join("-dash.txt").exists());
    assert_eq!(
        porcelain(&t),
        vec![entry("??", "keep.txt"), entry("A.", "staged-new.txt")]
    );
}

#[tokio::test]
async fn discard_only_tracked_or_only_untracked_is_one_command() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    write(&t, "a.txt", "b\n");
    write(&t, "u.txt", "u\n");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        args(&plan_discard(&repo, &["a.txt"]).unwrap()),
        vec![vec![
            "--literal-pathspecs",
            "restore",
            "--worktree",
            "--",
            "a.txt"
        ]]
    );
    assert_eq!(
        args(&plan_discard(&repo, &["u.txt"]).unwrap()),
        vec![vec![
            "--literal-pathspecs",
            "clean",
            "-f",
            "-q",
            "--",
            "u.txt"
        ]]
    );
}

#[tokio::test]
async fn discard_treats_glob_characters_literally() {
    let t = test_repo();
    t.commit("base.txt", "b\n", "base");
    for p in ["[ab].txt", "a.txt", "b.txt"] {
        write(&t, p, "u\n");
    }
    if cfg!(unix) {
        write(&t, "*.txt", "u\n");
    }
    let repo = open(t.path()).unwrap();
    let mut victims = vec!["[ab].txt"];
    if cfg!(unix) {
        victims.push("*.txt");
    }
    let plan = plan_discard(&repo, &victims).unwrap();
    run(&t, &plan).await.unwrap();
    for v in &victims {
        assert!(!t.path().join(v).exists(), "{v} removed");
    }
    assert!(t.path().join("a.txt").exists());
    assert!(t.path().join("b.txt").exists());
    assert!(t.path().join("base.txt").exists());
}

#[tokio::test]
async fn discard_rejects_directories_unknown_and_intent_to_add_paths() {
    let t = test_repo();
    t.commit("dir/tracked.txt", "t\n", "base");
    write(&t, "dir/untracked.txt", "u\n");
    write(&t, "udir/x.txt", "u\n");
    write(&t, "ita.txt", "precious\n");
    t.git(&["add", "-N", "ita.txt"]);
    let repo = open(t.path()).unwrap();
    for p in ["dir", "udir"] {
        assert!(
            matches!(plan_discard(&repo, &[p]), Err(RepoError::InvalidPath(_))),
            "{p}"
        );
    }
    assert!(matches!(
        plan_discard(&repo, &["missing.txt"]),
        Err(RepoError::PathNotChanged(_))
    ));
    // `git restore --worktree` would empty an intent-to-add file.
    let err = plan_discard(&repo, &["ita.txt"]).unwrap_err();
    assert!(matches!(err, RepoError::IntentToAdd(_)), "{err:?}");
    assert_eq!(err.kind(), ErrorKind::IntentToAdd);
    assert_eq!(serde_json::to_value(&err).unwrap()["kind"], "intentToAdd");
    let err = plan_discard_hunk(&repo, "ita.txt", 0).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::IntentToAdd);
    assert_eq!(worktree(&t, "ita.txt"), b"precious\n");
}

#[tokio::test]
async fn discard_conflicted_path_is_conflicted() {
    let t = test_repo();
    t.commit("c.txt", "base\n", "base");
    t.branch("other");
    t.commit("c.txt", "ours\n", "ours");
    t.checkout("other");
    t.commit("c.txt", "theirs\n", "theirs");
    t.checkout("main");
    let _ = Command::new("git")
        .current_dir(t.path())
        .args([
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@e.c",
            "merge",
            "-q",
            "other",
        ])
        .env("GIT_CONFIG_GLOBAL", empty_config())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    let repo = open(t.path()).unwrap();
    assert!(matches!(
        plan_discard(&repo, &["c.txt"]),
        Err(RepoError::Conflicted(_))
    ));
}

#[tokio::test]
async fn discard_hunk_reverts_only_that_hunk_in_the_worktree() {
    for eol in ["\n", "\r\n"] {
        let t = test_repo();
        let (base, edited) = three_hunks(eol);
        write(&t, "a.txt", &base);
        t.git(&["add", "a.txt"]);
        t.git(&["commit", "-q", "-m", "base"]);
        write(&t, "a.txt", &edited);
        let repo = open(t.path()).unwrap();
        let plan = plan_discard_hunk(&repo, "a.txt", 1).unwrap();
        assert_eq!(
            args(&plan),
            vec![vec!["apply", "--reverse", "--whitespace=nowarn", "-"]]
        );
        assert_eq!(
            plan.risky,
            Some(RiskyConsequence::DiscardHunk {
                path: "a.txt".into(),
                lines: 2
            })
        );
        run(&t, &plan).await.unwrap();
        assert_eq!(worktree(&t, "a.txt"), with_edits(eol, &[2, 28]));
        assert_eq!(index_blob(&t, "a.txt"), base, "index untouched");
    }
}

#[tokio::test]
async fn discard_hunk_of_a_deleted_file_restores_it() {
    let t = test_repo();
    t.commit("gone.txt", "a\nb", "base");
    std::fs::remove_file(t.path().join("gone.txt")).unwrap();
    let repo = open(t.path()).unwrap();
    let plan = plan_discard_hunk(&repo, "gone.txt", 0).unwrap();
    run(&t, &plan).await.unwrap();
    assert_eq!(worktree(&t, "gone.txt"), b"a\nb");
    assert!(porcelain(&t).is_empty());
}

// ---- commit ----------------------------------------------------------------------

#[tokio::test]
async fn commit_with_multiline_unicode_message() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    write(&t, "a.txt", "b\n");
    t.git(&["add", "a.txt"]);
    let message = "Başlık: çalışma ✓\n\nGövde satırı — ünicode 🚀\n- madde";
    let plan = plan_commit(message, false).unwrap();
    assert_eq!(
        args(&plan),
        vec![vec![
            "-c",
            "i18n.commitEncoding=UTF-8",
            "commit",
            "--cleanup=whitespace",
            "--file=-"
        ]]
    );
    assert_eq!(
        plan.invocations[0].stdin.as_deref(),
        Some(message.as_bytes())
    );
    assert!(plan.risky.is_none());
    run(&t, &plan).await.unwrap();
    let body = git_raw(&t, &["log", "-1", "--format=%B"]);
    assert_eq!(String::from_utf8(body).unwrap(), format!("{message}\n\n"));
    assert_eq!(t.git(&["rev-list", "--count", "HEAD"]), "2");
}

#[tokio::test]
async fn amend_keeps_the_tree_and_replaces_the_message() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    let parent = t.commit("b.txt", "b\n", "second");
    let tree = t.git(&["rev-parse", "HEAD^{tree}"]);
    let plan = plan_commit("Second, reworded", true).unwrap();
    assert_eq!(
        args(&plan),
        vec![vec![
            "-c",
            "i18n.commitEncoding=UTF-8",
            "commit",
            "--cleanup=whitespace",
            "--file=-",
            "--amend"
        ]]
    );
    run(&t, &plan).await.unwrap();
    assert_ne!(t.git(&["rev-parse", "HEAD"]), parent);
    assert_eq!(t.git(&["rev-parse", "HEAD^{tree}"]), tree);
    assert_eq!(t.git(&["log", "-1", "--format=%B"]), "Second, reworded");
    assert_eq!(t.git(&["rev-list", "--count", "HEAD"]), "2");
}

#[test]
fn empty_message_is_rejected_before_git_runs() {
    for m in ["", "   ", "\n\n\t \n"] {
        let err = plan_commit(m, false).unwrap_err();
        assert!(matches!(err, RepoError::EmptyMessage), "{m:?}");
        assert_eq!(err.kind(), ErrorKind::EmptyMessage);
        assert_eq!(serde_json::to_value(&err).unwrap()["kind"], "emptyMessage");
    }
}

#[tokio::test]
async fn missing_identity_is_identity_missing() {
    let t = TestRepo::new(); // no local identity; global config is empty
    t.git(&["config", "user.useConfigOnly", "true"]);
    write(&t, "a.txt", "a\n");
    t.git(&["add", "a.txt"]);
    let out = failed_output(
        run(&t, &plan_commit("first", false).unwrap())
            .await
            .unwrap_err(),
    );
    assert_eq!(
        classify_error(OpKind::Commit, &out),
        Some(ErrorKind::IdentityMissing),
        "{out}"
    );
}

#[tokio::test]
async fn nothing_staged_is_nothing_to_commit() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    let clean = failed_output(
        run(&t, &plan_commit("x", false).unwrap())
            .await
            .unwrap_err(),
    );
    assert_eq!(
        classify_error(OpKind::Commit, &clean),
        Some(ErrorKind::NothingToCommit),
        "{clean}"
    );
    write(&t, "a.txt", "changed\n");
    let unstaged = failed_output(
        run(&t, &plan_commit("x", false).unwrap())
            .await
            .unwrap_err(),
    );
    assert_eq!(
        classify_error(OpKind::Commit, &unstaged),
        Some(ErrorKind::NothingToCommit),
        "{unstaged}"
    );
    write(&t, "u.txt", "u\n");
    std::fs::write(t.path().join("a.txt"), "a\n").unwrap();
    let untracked = failed_output(
        run(&t, &plan_commit("x", false).unwrap())
            .await
            .unwrap_err(),
    );
    assert_eq!(
        classify_error(OpKind::Commit, &untracked),
        Some(ErrorKind::NothingToCommit),
        "{untracked}"
    );
}

#[tokio::test]
async fn hash_lines_survive_in_the_commit_message() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    write(&t, "a.txt", "b\n");
    t.git(&["add", "a.txt"]);
    let message = "#123 fix login\n\n# not a comment either";
    run(&t, &plan_commit(message, false).unwrap())
        .await
        .unwrap();
    let body = git_raw(&t, &["log", "-1", "--format=%B"]);
    assert_eq!(String::from_utf8(body).unwrap(), format!("{message}\n\n"));
}

#[cfg(unix)]
#[tokio::test]
async fn rejecting_commit_msg_hook_is_failed_with_its_text() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    write(&t, "a.txt", "b\n");
    t.git(&["add", "a.txt"]);
    let hook = t.path().join(".git/hooks/commit-msg");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    // Mentions phrases the classifier knows, to prove they are not misread.
    ggit_core::testing::write_executable(
        &hook,
        "#!/bin/sh\necho 'commit-msg: subject needs a ticket (patch failed: policy)' >&2\nexit 1\n",
    );
    let plan = plan_commit("no ticket", false).unwrap();
    let err = run(&t, &plan).await.unwrap_err();
    assert!(
        matches!(err, GitError::Failed { exit_code: 1, .. }),
        "{err:?}"
    );
    let out = failed_output(err);
    assert!(out.contains("commit-msg: subject needs a ticket"), "{out}");
    assert_eq!(classify_error(plan.kind, &out), None, "{out}");
    assert_eq!(t.git(&["rev-list", "--count", "HEAD"]), "1");
}

// ---- classify_error / execute / view ---------------------------------------------

/// Real git 2.54 output, captured from the runs above.
#[test]
fn classify_error_table() {
    use OpKind::{Apply, Commit, Paths};
    let cases: &[(OpKind, &str, Option<ErrorKind>)] = &[
        (
            Commit, "Author identity unknown\n\n*** Please tell me who you are.\n\nRun\n\n  git config --global user.email \"you@example.com\"\n  git config --global user.name \"Your Name\"\n\nto set your account's default identity.\nOmit --global to set the identity only in this repository.\n\nfatal: no email was given and auto-detection is disabled\n",
            Some(ErrorKind::IdentityMissing),
        ),
        (
            Commit, "On branch main\nnothing to commit, working tree clean\n",
            Some(ErrorKind::NothingToCommit),
        ),
        (
            Commit, "On branch main\nChanges not staged for commit:\n  (use \"git add <file>...\" to update what will be committed)\n\tmodified:   a.txt\n\nno changes added to commit (use \"git add\" and/or \"git commit -a\")\n",
            Some(ErrorKind::NothingToCommit),
        ),
        (
            Commit, "On branch main\nUntracked files:\n\tu.txt\n\nnothing added to commit but untracked files present (use \"git add\" to track)\n",
            Some(ErrorKind::NothingToCommit),
        ),
        (
            Commit, "Aborting commit due to empty commit message.\n",
            Some(ErrorKind::EmptyMessage),
        ),
        (
            Apply, "error: patch failed: a.txt:1\nerror: a.txt: patch does not apply\n",
            Some(ErrorKind::PatchFailed),
        ),
        (
            Apply, "error: nope.txt: does not exist in index\n",
            Some(ErrorKind::PatchFailed),
        ),
        (
            Apply, "error: No valid patches in input (allow with \"--allow-empty\")\n",
            Some(ErrorKind::PatchFailed),
        ),
        (Commit, "fatal: You have nothing to amend.\n", None),
        (Commit, "error: pre-commit hook rejected the commit\n", None),
        (Commit, "", None),
        // Each kind only means something for the plan that can produce it.
        (Commit, "error: patch failed: a.txt:1\n", None),
        (Apply, "nothing to commit, working tree clean\n", None),
        (Apply, "*** Please tell me who you are.\n", None),
        (Paths, "error: patch failed: a.txt:1\n", None),
        (Paths, "nothing to commit\n", None),
    ];
    for (op, stderr, kind) in cases {
        assert_eq!(classify_error(*op, stderr), *kind, "{op:?} {stderr:?}");
    }
}

#[test]
fn new_error_kinds_serialize_camel_case() {
    for (k, wire) in [
        (ErrorKind::IdentityMissing, "identityMissing"),
        (ErrorKind::NothingToCommit, "nothingToCommit"),
        (ErrorKind::PatchFailed, "patchFailed"),
        (ErrorKind::EmptyMessage, "emptyMessage"),
        (ErrorKind::HunkUnavailable, "hunkUnavailable"),
    ] {
        assert_eq!(serde_json::to_value(k).unwrap(), wire);
    }
}

#[tokio::test]
async fn execute_runs_in_order_and_stops_at_the_first_failure() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    let inv = |a: &[&str]| ggit_core::cli::GitInvocation {
        args: a.iter().map(|s| s.to_string()).collect(),
        stdin: None,
    };
    let plan = OpPlan {
        kind: OpKind::Paths,
        invocations: vec![
            inv(&["rev-parse", "HEAD"]),
            inv(&["rev-parse", "--verify", "-q", "no-such-ref"]),
            inv(&["tag", "never-created"]),
        ],
        risky: None,
    };
    let (git, sink) = cli();
    let err = execute(&git, t.path(), Some("repo-1"), &plan)
        .await
        .unwrap_err();
    assert!(
        matches!(err, GitError::Failed { exit_code: 1, .. }),
        "{err:?}"
    );
    {
        let log = sink.0.lock().unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[1].repo_id.as_deref(), Some("repo-1"));
    }
    assert_eq!(t.git(&["tag", "--list"]), "");

    let ok = OpPlan {
        kind: OpKind::Paths,
        invocations: vec![
            inv(&["rev-parse", "HEAD"]),
            inv(&["rev-parse", "HEAD^{tree}"]),
        ],
        risky: None,
    };
    let outs = execute(&git, t.path(), None, &ok).await.unwrap();
    assert_eq!(outs.len(), 2);
    assert_eq!(outs[0].stdout.trim(), t.git(&["rev-parse", "HEAD"]));
}

#[test]
fn view_shows_args_and_a_bounded_stdin_preview() {
    let long: String = (1..=30).map(|i| format!("line {i}\n")).collect();
    let plan = plan_commit(&format!("subject\n\n{long}"), false).unwrap();
    let view = plan.view();
    assert_eq!(view.len(), 1);
    assert_eq!(view[0].args, plan.invocations[0].args);
    let preview = view[0].stdin_preview.as_deref().unwrap();
    assert_eq!(preview.lines().count(), 20);
    assert!(preview.starts_with("subject\n\nline 1\n"));

    let wide = "ş".repeat(5_000); // 10,000 bytes on one line
    let view = plan_commit(&wide, false).unwrap().view();
    let preview = view[0].stdin_preview.as_deref().unwrap();
    assert!(
        preview.len() <= 4096 && preview.len() > 4000,
        "{}",
        preview.len()
    );
    assert!(preview.chars().all(|c| c == 'ş'));

    let json = serde_json::to_value(&plan.view()[0]).unwrap();
    assert!(json.get("stdinPreview").is_some());
    let risky = serde_json::to_value(RiskyConsequence::DiscardHunk {
        path: "a".into(),
        lines: 3,
    })
    .unwrap();
    assert_eq!(
        risky,
        serde_json::json!({"kind": "discardHunk", "path": "a", "lines": 3})
    );
    let risky = serde_json::to_value(RiskyConsequence::DiscardChanges {
        revert: vec!["a".into()],
        delete: vec!["u".into()],
    })
    .unwrap();
    assert_eq!(
        risky,
        serde_json::json!({"kind": "discardChanges", "revert": ["a"], "delete": ["u"]})
    );
}

#[test]
fn stage_plan_has_no_stdin_preview() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    let view = plan_stage(&repo, &["a.txt"]).unwrap().view();
    assert_eq!(view[0].stdin_preview, None);
}

#[tokio::test]
async fn hunks_cut_off_by_the_diff_line_limit_are_unavailable() {
    let t = test_repo();
    t.commit("a.txt", &numbered(20), "base");
    // Hunk 0 is small; hunk 1 adds 6,000 lines and is truncated in the diff view.
    let big: String = (0..6_000).map(|i| format!("new {i}\n")).collect();
    let edited = numbered(20).replace("line 2\n", "TWO\n") + &big;
    write(&t, "a.txt", &edited);
    let repo = open(t.path()).unwrap();
    let shown = worktree_diff(&repo, "a.txt", DiffSide::Unstaged).unwrap();
    assert!(shown.truncated);
    assert!(plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 0).is_ok());
    let err = plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 1).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::HunkUnavailable);
    write(&t, "big.txt", &big);
    let err = plan_stage_hunk(&repo, "big.txt", DiffSide::Untracked, 0).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::HunkUnavailable);
}

#[test]
fn duplicate_paths_are_listed_once() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    write(&t, "a.txt", "b\n");
    let repo = open(t.path()).unwrap();
    let plan = plan_discard(&repo, &["a.txt", "a.txt"]).unwrap();
    assert_eq!(
        args(&plan),
        vec![vec![
            "--literal-pathspecs",
            "restore",
            "--worktree",
            "--",
            "a.txt"
        ]]
    );
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::DiscardChanges {
            revert: vec!["a.txt".into()],
            delete: vec![],
        })
    );
}

// ---- line-ending conversion and filters --------------------------------------------

/// Commits `numbered`-style LF content as `a.txt`, runs `configure`, then writes the
/// CRLF working-tree copy with line 15 edited (what a checkout under CRLF conversion
/// plus a one-line edit looks like).
fn crlf_worktree(configure: &dyn Fn(&TestRepo)) -> TestRepo {
    let t = test_repo();
    let (base, _) = three_hunks("\n");
    write(&t, "a.txt", &base);
    t.git(&["add", "a.txt"]);
    t.git(&["commit", "-q", "-m", "base"]);
    configure(&t);
    write(&t, "a.txt", with_edits("\r\n", &[15]));
    t
}

async fn stage_hunk_stores_git_form(t: TestRepo) {
    let repo = open(t.path()).unwrap();
    let shown = worktree_diff(&repo, "a.txt", DiffSide::Unstaged).unwrap();
    assert_eq!(shown.hunks.len(), 1, "a one-line change, not a rewrite");
    assert_eq!(
        git_hunk_headers(&t, false, "a.txt"),
        vec![shown.hunks[0].header.clone()]
    );
    let plan = plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 0).unwrap();
    assert_eq!(plan.kind, OpKind::Apply);
    assert!(!plan.invocations[0].stdin.as_ref().unwrap().contains(&b'\r'));
    run(&t, &plan).await.unwrap();
    assert_eq!(index_blob(&t, "a.txt"), with_edits("\n", &[15]));
    assert_eq!(
        git_hunk_headers(&t, true, "a.txt"),
        vec![shown.hunks[0].header.clone()]
    );
    assert!(git_hunk_headers(&t, false, "a.txt").is_empty());
}

#[tokio::test]
async fn stage_hunk_under_autocrlf_stores_lf() {
    let t = crlf_worktree(&|t| {
        t.git(&["config", "core.autocrlf", "true"]);
    });
    stage_hunk_stores_git_form(t).await;
}

#[tokio::test]
async fn stage_hunk_under_eol_crlf_attribute_stores_lf() {
    let t = crlf_worktree(&|t| {
        t.commit(".gitattributes", "*.txt text eol=crlf\n", "attributes");
    });
    stage_hunk_stores_git_form(t).await;
}

/// Commits `numbered(30)` (LF) as `a.txt`, runs `configure`, writes `worktree`.
fn converted_repo(configure: &dyn Fn(&TestRepo), worktree: &[u8]) -> TestRepo {
    let t = test_repo();
    let (base, _) = three_hunks("\n");
    write(&t, "a.txt", &base);
    t.git(&["add", "a.txt"]);
    t.git(&["commit", "-q", "-m", "base"]);
    configure(&t);
    write(&t, "a.txt", worktree);
    t
}

fn autocrlf(t: &TestRepo) {
    t.git(&["config", "core.autocrlf", "true"]);
}

#[tokio::test]
async fn discard_hunk_of_lf_file_under_autocrlf_is_unavailable() {
    // `git apply` would write the whole file back with CRLF.
    let edited = with_edits("\n", &[2, 28]);
    let t = converted_repo(&autocrlf, &edited);
    let repo = open(t.path()).unwrap();
    let err = plan_discard_hunk(&repo, "a.txt", 0).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::HunkUnavailable, "{err}");
    assert_eq!(worktree(&t, "a.txt"), edited);
    // Staging a hunk is unaffected, and the whole file can still be discarded.
    assert!(plan_stage_hunk(&repo, "a.txt", DiffSide::Unstaged, 0).is_ok());
    assert!(plan_discard(&repo, &["a.txt"]).is_ok());
}

#[tokio::test]
async fn discard_hunk_with_unexpanded_ident_is_unavailable() {
    let t = test_repo();
    t.commit(".gitattributes", "*.txt ident\n", "attributes");
    t.commit("a.txt", "$Id$\none\ntwo\n", "base");
    write(&t, "a.txt", "$Id$\none\nTWO\n");
    let repo = open(t.path()).unwrap();
    let err = plan_discard_hunk(&repo, "a.txt", 0).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::HunkUnavailable, "{err}");
}

#[tokio::test]
async fn discard_hunk_of_crlf_checkout_under_autocrlf_is_byte_exact() {
    let t = converted_repo(&autocrlf, &with_edits("\r\n", &[2, 28]));
    let repo = open(t.path()).unwrap();
    let plan = plan_discard_hunk(&repo, "a.txt", 0).unwrap();
    assert_eq!(
        plan.risky,
        Some(RiskyConsequence::DiscardHunk {
            path: "a.txt".into(),
            lines: 2
        })
    );
    run(&t, &plan).await.unwrap();
    assert_eq!(worktree(&t, "a.txt"), with_edits("\r\n", &[28]));
    assert_eq!(
        index_blob(&t, "a.txt"),
        three_hunks("\n").0,
        "index untouched"
    );
}

#[tokio::test]
async fn smudge_driver_makes_discard_hunk_unavailable_without_running_it() {
    let t = test_repo();
    // With `text`, gix would read the driver's output to the end (so it would really run).
    t.commit(
        ".gitattributes",
        "*.dat filter=mark text eol=lf\n",
        "attributes",
    );
    t.commit("f.dat", "a\nb\n", "base");
    t.git(&["config", "filter.mark.smudge", "touch smudge-ran; cat"]);
    write(&t, "f.dat", "a\nB\n");
    let repo = open(t.path()).unwrap();
    let err = plan_discard_hunk(&repo, "f.dat", 0).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::HunkUnavailable, "{err}");
    // Refused by the configuration check, before any conversion could start the driver.
    assert!(
        err.to_string()
            .contains("uses the external filter driver mark"),
        "{err}"
    );
    // A smudge-only driver does not affect what git stores.
    assert!(plan_stage_hunk(&repo, "f.dat", DiffSide::Unstaged, 0).is_ok());
    assert!(!t.path().join("smudge-ran").exists());
}

#[tokio::test]
async fn clean_filter_driver_makes_hunks_unavailable_without_running_it() {
    let t = test_repo();
    // With `text`, gix would read the driver's output to the end (so it would really run).
    t.commit(
        ".gitattributes",
        "*.dat filter=mark text eol=lf\n",
        "attributes",
    );
    t.commit("f.dat", "a\nb\n", "base");
    t.git(&["config", "filter.mark.clean", "touch filter-ran; cat"]);
    write(&t, "f.dat", "a\nB\n");
    let repo = open(t.path()).unwrap();
    for result in [
        plan_stage_hunk(&repo, "f.dat", DiffSide::Unstaged, 0),
        plan_discard_hunk(&repo, "f.dat", 0),
    ] {
        let err = result.unwrap_err();
        assert_eq!(err.kind(), ErrorKind::HunkUnavailable, "{err}");
    }
    // The view falls back to raw bytes.
    let shown = worktree_diff(&repo, "f.dat", DiffSide::Unstaged).unwrap();
    assert_eq!(shown.hunks.len(), 1);
    assert!(!t.path().join("filter-ran").exists());
}

#[test]
fn plans_carry_their_kind() {
    let t = test_repo();
    t.commit("a.txt", "a\n", "base");
    let repo = open(t.path()).unwrap();
    assert_eq!(plan_stage(&repo, &["a.txt"]).unwrap().kind, OpKind::Paths);
    assert_eq!(plan_unstage(&repo, &["a.txt"]).unwrap().kind, OpKind::Paths);
    assert_eq!(plan_commit("m", false).unwrap().kind, OpKind::Commit);
}

// ---- bounded argv for long path lists -------------------------------------------

fn path_args(inv: &ggit_core::cli::GitInvocation) -> &[String] {
    let at = inv.args.iter().position(|a| a == "--").expect("-- present");
    &inv.args[at + 1..]
}

fn path_bytes(inv: &ggit_core::cli::GitInvocation) -> usize {
    path_args(inv).iter().map(|p| p.len() + 1).sum()
}

fn many_paths(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("dir/{i:032}.txt")).collect() // 40 bytes each
}

#[test]
fn long_stage_list_is_split_within_the_budget_in_order() {
    let t = test_repo();
    let paths = many_paths(5_000);
    assert!(paths.iter().all(|p| p.len() == 40));
    let plan = plan_stage(&open(t.path()).unwrap(), &paths).unwrap();
    assert!(plan.invocations.len() >= 2, "{}", plan.invocations.len());
    let mut joined = Vec::new();
    for inv in &plan.invocations {
        assert_eq!(inv.args[0], "--literal-pathspecs");
        assert_eq!(inv.args[1], "add");
        assert!(path_bytes(inv) <= ARGV_PATH_BUDGET);
        joined.extend(path_args(inv).iter().cloned());
    }
    assert_eq!(joined, paths);
    // deterministic
    let again = plan_stage(&open(t.path()).unwrap(), &paths).unwrap();
    assert_eq!(plan.invocations, again.invocations);
}

#[test]
fn a_path_longer_than_the_budget_gets_its_own_invocation() {
    let t = test_repo();
    let long = format!("{}.txt", "a".repeat(30 * 1024));
    let paths = vec![
        "small1.txt".to_string(),
        long.clone(),
        "small2.txt".to_string(),
    ];
    let plan = plan_stage(&open(t.path()).unwrap(), &paths).unwrap();
    let groups: Vec<Vec<String>> = plan
        .invocations
        .iter()
        .map(|i| path_args(i).to_vec())
        .collect();
    assert_eq!(
        groups,
        vec![
            vec!["small1.txt".to_string()],
            vec![long],
            vec!["small2.txt".to_string()]
        ]
    );
}

#[tokio::test]
async fn stage_all_of_thousands_of_untracked_files_then_unstage_all() {
    let t = test_repo();
    t.commit("base.txt", "x", "base");
    let paths = many_paths(3_000);
    for p in &paths {
        write(&t, p, "x");
    }
    let repo = open(t.path()).unwrap();
    let plan = plan_stage(&repo, &paths).unwrap();
    assert!(plan.invocations.len() >= 2);
    run(&t, &plan).await.unwrap();
    let status = porcelain(&t);
    assert_eq!(status.len(), 3_000);
    assert!(status.iter().all(|(xy, _)| xy == "A."));
    let plan = plan_unstage(&repo, &paths).unwrap();
    assert!(plan.invocations.len() >= 2);
    run(&t, &plan).await.unwrap();
    assert!(porcelain(&t).iter().all(|(xy, _)| xy == "??"));
}

#[tokio::test]
async fn discard_of_large_mixed_lists_splits_restore_and_clean() {
    let t = test_repo();
    let tracked: Vec<String> = (0..1_500).map(|i| format!("t/{i:035}.txt")).collect();
    for p in &tracked {
        write(&t, p, "old");
    }
    t.git(&["add", "-A"]);
    t.git(&["commit", "-q", "-m", "base"]);
    for p in &tracked {
        write(&t, p, "new");
    }
    let untracked: Vec<String> = (0..1_500).map(|i| format!("u/{i:035}.txt")).collect();
    for p in &untracked {
        write(&t, p, "x");
    }
    let all: Vec<String> = tracked.iter().chain(&untracked).cloned().collect();
    let plan = plan_discard(&open(t.path()).unwrap(), &all).unwrap();
    let restores = plan
        .invocations
        .iter()
        .filter(|i| i.args[1] == "restore")
        .count();
    let cleans = plan
        .invocations
        .iter()
        .filter(|i| i.args[1] == "clean")
        .count();
    assert!(restores >= 2 && cleans >= 2, "{restores} {cleans}");
    assert!(plan
        .invocations
        .iter()
        .all(|i| path_bytes(i) <= ARGV_PATH_BUDGET));
    match &plan.risky {
        Some(RiskyConsequence::DiscardChanges { revert, delete }) => {
            assert_eq!((revert.len(), delete.len()), (1_500, 1_500));
        }
        other => panic!("{other:?}"),
    }
    run(&t, &plan).await.unwrap();
    assert!(porcelain(&t).is_empty());
}
