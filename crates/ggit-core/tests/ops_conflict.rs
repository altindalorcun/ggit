//! Conflict resolution and rebase-continue plans, executed against real conflicts made
//! by the git CLI. The oracle is git itself: the index must lose every stage 1-3 entry
//! of a resolved path, and the staged blob and the working-tree file must hold exactly
//! the expected bytes.

#[cfg(unix)]
use ggit_core::cli::StreamOpts;
use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli};
use ggit_core::conflict::{conflict_file, ConflictFile, ConflictText, Region};
use ggit_core::error::{ErrorKind, GitError};
#[cfg(unix)]
use ggit_core::ops::failure_text;
use ggit_core::ops::{
    classify_error, execute, mergetool_config, plan_commit, plan_mark_resolved, plan_mergetool,
    plan_rebase_continue, plan_resolve_hunks, plan_resolve_text, plan_take_side, HunkChoice,
    MergetoolConfig, OpKind, OpPlan, Side, MERGETOOL_INACTIVITY,
};
use ggit_core::repo::{open, RepoError, RepoOperation};
use ggit_core::testing::TestRepo;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;

#[derive(Default)]
struct VecSink(Mutex<Vec<CommandLogEntry>>);

impl CommandSink for VecSink {
    fn record(&self, entry: CommandLogEntry) {
        self.0.lock().unwrap().push(entry);
    }
}

fn empty_config() -> PathBuf {
    PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("ops-conflict-empty-gitconfig")
}

/// The runner; also keeps the developer's own git config away from gix and git here.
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
    cli();
    let t = TestRepo::new();
    t.git(&["config", "user.name", "Test"]);
    t.git(&["config", "user.email", "test@example.com"]);
    t
}

async fn run(t: &TestRepo, plan: &OpPlan) -> Result<(), GitError> {
    execute(&cli(), t.path(), None, plan).await.map(|_| ())
}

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

fn paths(list: &[&str]) -> Vec<String> {
    list.iter().map(|p| p.to_string()).collect()
}

/// git's raw stdout (no trimming).
fn raw_git(t: &TestRepo, args: &[&str]) -> Vec<u8> {
    let out = Command::new("git")
        .current_dir(t.path())
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}

fn blob(t: &TestRepo, oid: &str) -> Vec<u8> {
    raw_git(t, &["cat-file", "blob", oid])
}

/// The stage-0 blob of `path`, byte for byte.
fn staged(t: &TestRepo, path: &str) -> Vec<u8> {
    raw_git(t, &["cat-file", "-p", &format!(":{path}")])
}

fn worktree(t: &TestRepo, path: &str) -> Option<Vec<u8>> {
    std::fs::read(t.path().join(path)).ok()
}

/// `path` has no stage 1-3 entry left in the index.
fn assert_resolved(t: &TestRepo, path: &str) {
    let unmerged = raw_git(t, &["ls-files", "-u", "--", path]);
    assert!(
        unmerged.is_empty(),
        "{path} still has stages: {}",
        String::from_utf8_lossy(&unmerged)
    );
}

fn assert_still_conflicted(t: &TestRepo, path: &str) {
    assert!(
        !raw_git(t, &["ls-files", "-u", "--", path]).is_empty(),
        "{path} should still be conflicted"
    );
}

fn read(t: &TestRepo, path: &str) -> ConflictFile {
    conflict_file(&open(t.path()).unwrap(), path).unwrap()
}

fn conflict_count(f: &ConflictFile) -> usize {
    match &f.text {
        ConflictText::Regions { regions, .. } => regions
            .iter()
            .filter(|r| matches!(r, Region::Conflict { .. }))
            .count(),
        other => panic!("expected regions, got {other:?}"),
    }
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

/// Every conflict kind at once (git status' UU, AA, DU, UD, AU, UA, DD).
fn all_kinds() -> TestRepo {
    let t = test_repo();
    t.write("uu", "uu base\n");
    t.write("du", "du base\n");
    t.write("ud", "ud base\n");
    t.write("r", "rename me\nwith several lines\nso it is found\n");
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "-m", "base"]);
    t.branch("feat");
    t.write("uu", "uu main\n");
    t.write("aa", "added on main\n");
    t.write("ud", "ud main\n");
    t.git(&["rm", "-q", "--", "du"]);
    t.git(&["mv", "r", "r1"]);
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "-m", "main side"]);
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
    t
}

const KINDS: [&str; 7] = ["uu", "aa", "du", "ud", "r1", "r2", "r"];

// ---- take a side ---------------------------------------------------------------------

#[tokio::test]
async fn take_side_table() {
    for side in [Side::Ours, Side::Theirs] {
        let t = all_kinds();
        let repo = open(t.path()).unwrap();
        let before: Vec<ConflictFile> = KINDS.iter().map(|p| read(&t, p)).collect();
        let chosen = |f: &ConflictFile| match side {
            Side::Ours => f.ours.clone(),
            Side::Theirs => f.theirs.clone(),
        };
        let (with, without): (Vec<&ConflictFile>, Vec<&ConflictFile>) =
            before.iter().partition(|f| chosen(f).is_some());
        let with: Vec<&str> = with.iter().map(|f| f.path.as_str()).collect();
        let without: Vec<&str> = without.iter().map(|f| f.path.as_str()).collect();
        let flag = match side {
            Side::Ours => "--ours",
            Side::Theirs => "--theirs",
        };
        let mut checkout = vec!["--literal-pathspecs", "checkout", flag, "--"];
        checkout.extend(&with);
        let mut add = vec!["--literal-pathspecs", "add", "-A", "--"];
        add.extend(&with);
        let mut rm = vec!["--literal-pathspecs", "rm", "--quiet", "--"];
        rm.extend(&without);

        let plan = plan_take_side(&repo, &paths(&KINDS), side).unwrap();
        assert_eq!(plan.kind, OpKind::Resolve);
        assert!(plan.risky.is_none());
        assert_eq!(args(&plan), [checkout, add, rm], "{side:?}");
        run(&t, &plan).await.unwrap();

        for f in &before {
            assert_resolved(&t, &f.path);
            match chosen(f) {
                Some(stage) => {
                    let expected = blob(&t, &stage.oid);
                    assert_eq!(
                        worktree(&t, &f.path),
                        Some(expected.clone()),
                        "{side:?} {}",
                        f.path
                    );
                    assert_eq!(staged(&t, &f.path), expected, "{side:?} {}", f.path);
                }
                None => {
                    assert_eq!(worktree(&t, &f.path), None, "{side:?} {}", f.path);
                    assert!(
                        raw_git(&t, &["ls-files", "--", &f.path]).is_empty(),
                        "{side:?} {} is not in the index",
                        f.path
                    );
                }
            }
        }
    }
}

#[tokio::test]
async fn take_side_batch_chunks() {
    let t = test_repo();
    let names: Vec<String> = (0..3000)
        .map(|i| format!("{}{i:04}.txt", "p".repeat(110)))
        .collect();
    for n in &names {
        t.write(n, "base\n");
    }
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "-m", "base"]);
    t.branch("feat");
    for n in &names {
        t.write(n, "main\n");
    }
    t.git(&["commit", "-q", "-a", "-m", "main"]);
    t.checkout("feat");
    for n in &names {
        t.write(n, "feat\n");
    }
    t.git(&["commit", "-q", "-a", "-m", "feat"]);
    t.checkout("main");
    assert!(t.try_git(&["merge", "feat"]).is_err());

    let repo = open(t.path()).unwrap();
    let plan = plan_take_side(&repo, &names, Side::Theirs).unwrap();
    let a = args(&plan);
    assert!(a.len() > 2, "several invocations: {}", a.len());
    let first_add = a.iter().position(|i| i[1] == "add").expect("an add");
    assert!(first_add >= 2, "checkouts are chunked too");
    for (i, inv) in a.iter().enumerate() {
        let head: &[&str] = if i < first_add {
            &["--literal-pathspecs", "checkout", "--theirs", "--"]
        } else {
            &["--literal-pathspecs", "add", "-A", "--"]
        };
        assert_eq!(&inv[..4], head, "invocation {i}");
        let bytes: usize = inv[4..].iter().map(|p| p.len() + 1).sum();
        assert!(bytes <= ggit_core::ops::ARGV_PATH_BUDGET);
    }
    let checked_out: Vec<&str> = a[..first_add]
        .iter()
        .flat_map(|i| i[4..].to_vec())
        .collect();
    let added: Vec<&str> = a[first_add..]
        .iter()
        .flat_map(|i| i[4..].to_vec())
        .collect();
    let all: Vec<&str> = names.iter().map(String::as_str).collect();
    assert_eq!(checked_out, all);
    assert_eq!(added, all);

    run(&t, &plan).await.unwrap();
    assert!(raw_git(&t, &["ls-files", "-u"]).is_empty());
    assert_eq!(worktree(&t, &names[2999]).unwrap(), b"feat\n");
}

#[tokio::test]
async fn take_side_refuses_unconflicted_and_gitlink_paths() {
    let t = test_repo();
    t.commit("clean", "c\n", "clean file");
    conflict_in(&t, "f", "a\n", "o\n", "t\n", &[]);
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_take_side(&repo, &paths(&["f", "clean"]), Side::Ours)),
        ErrorKind::NotConflicted
    );
    assert_eq!(
        rejected(plan_mark_resolved(&repo, &paths(&["missing"]))),
        ErrorKind::NotConflicted
    );
    assert_eq!(
        rejected(plan_take_side(&repo, &paths(&["../x"]), Side::Ours)),
        ErrorKind::InvalidPath
    );

    // A gitlink conflict: both sides moved a submodule to different commits.
    let sub = test_repo();
    sub.commit("s", "1\n", "one");
    let c1 = sub.git(&["rev-parse", "HEAD"]);
    let c2 = sub.commit("s", "2\n", "two");
    let c3 = sub.commit("s", "3\n", "three");
    let t = test_repo();
    t.commit("x", "x\n", "x");
    let gitlink = |c: &str| format!("160000,{c},sub");
    t.git(&["update-index", "--add", "--cacheinfo", &gitlink(&c1)]);
    t.git(&["commit", "-q", "-m", "add gitlink"]);
    t.branch("feat");
    t.git(&["update-index", "--cacheinfo", &gitlink(&c2)]);
    t.git(&["commit", "-q", "-m", "main moves"]);
    t.checkout("feat");
    t.git(&["update-index", "--cacheinfo", &gitlink(&c3)]);
    t.git(&["commit", "-q", "-m", "feat moves"]);
    t.checkout("main");
    assert!(t.try_git(&["merge", "feat"]).is_err());
    assert_still_conflicted(&t, "sub");
    let repo = open(t.path()).unwrap();
    for r in [
        plan_take_side(&repo, &paths(&["sub"]), Side::Theirs),
        plan_mark_resolved(&repo, &paths(&["sub"])),
        plan_resolve_text(&repo, "sub", "x", None),
        plan_resolve_hunks(&repo, "sub", &[], None),
    ] {
        assert_eq!(rejected(r), ErrorKind::ConflictUnsupported);
    }
}

// ---- mark resolved -------------------------------------------------------------------

#[tokio::test]
async fn mark_resolved_keeps_worktree_bytes() {
    let t = test_repo();
    t.write("f", "a\nb\nc\n");
    t.write("g", "1\n2\n");
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "-m", "base"]);
    t.branch("feat");
    t.write("f", "a\nO\nc\n");
    t.write("g", "1\nO\n");
    t.git(&["commit", "-q", "-a", "-m", "ours"]);
    t.checkout("feat");
    t.write("f", "a\nT\nc\n");
    t.write("g", "1\nT\n");
    t.git(&["commit", "-q", "-a", "-m", "theirs"]);
    t.checkout("main");
    assert!(t.try_git(&["merge", "feat"]).is_err());

    let mine: &[u8] = b"<<<<<<< kept\nmine\r\nno newline";
    std::fs::write(t.path().join("f"), mine).unwrap();
    std::fs::remove_file(t.path().join("g")).unwrap();
    let repo = open(t.path()).unwrap();
    let plan = plan_mark_resolved(&repo, &paths(&["f", "g"])).unwrap();
    assert_eq!(plan.kind, OpKind::Resolve);
    assert!(plan.risky.is_none());
    assert_eq!(
        args(&plan),
        [
            vec!["--literal-pathspecs", "add", "-A", "--", "f"],
            vec!["--literal-pathspecs", "rm", "--quiet", "--", "g"],
        ]
    );
    run(&t, &plan).await.unwrap();
    assert_resolved(&t, "f");
    assert_resolved(&t, "g");
    assert_eq!(staged(&t, "f"), mine);
    assert_eq!(worktree(&t, "f").unwrap(), mine);
    assert!(raw_git(&t, &["ls-files", "--", "g"]).is_empty());
    assert_eq!(
        String::from_utf8(raw_git(
            &t,
            &["diff", "--cached", "--name-status", "HEAD", "--", "g"]
        ))
        .unwrap(),
        "D\tg\n",
        "a staged deletion"
    );
}

// ---- resolve hunks -------------------------------------------------------------------

/// Resolves `f` in `t` with `choices` and checks the staged blob is `git_form` and the
/// working-tree file is `raw`.
async fn resolve_and_check(t: &TestRepo, choices: &[HunkChoice], raw: &[u8], git_form: &[u8]) {
    let f = read(t, "f");
    let repo = open(t.path()).unwrap();
    let plan = plan_resolve_hunks(&repo, "f", choices, f.worktree_oid.as_deref()).unwrap();
    assert_eq!(plan.kind, OpKind::Resolve);
    assert!(plan.risky.is_none());
    let a = args(&plan);
    assert_eq!(
        a,
        [
            vec!["apply", "--whitespace=nowarn", "-"],
            vec!["--literal-pathspecs", "add", "-A", "--", "f"],
        ]
    );
    assert!(
        plan.invocations[0].stdin.is_some(),
        "the patch goes on stdin"
    );
    run(t, &plan).await.unwrap();
    assert_resolved(t, "f");
    assert_eq!(
        String::from_utf8_lossy(&worktree(t, "f").expect("the file exists")),
        String::from_utf8_lossy(raw),
        "working tree"
    );
    assert_eq!(
        String::from_utf8_lossy(&staged(t, "f")),
        String::from_utf8_lossy(git_form),
        "staged blob"
    );
}

#[tokio::test]
async fn resolve_hunks_byte_exact_lf() {
    let t = conflicted(
        "1\n2\n3\n4\n5\n6\n7\n8\n9\n",
        "1\nO2\n3\n4\n5\n6\n7\nO8\n9\n",
        "1\nT2\n3\n4\n5\n6\n7\nT8\n9\n",
    );
    assert_eq!(conflict_count(&read(&t, "f")), 2);
    let want = b"1\nO2\n3\n4\n5\n6\n7\nT8\n9\n";
    resolve_and_check(&t, &[HunkChoice::Ours, HunkChoice::Theirs], want, want).await;
}

#[tokio::test]
async fn resolve_hunks_byte_exact_crlf_autocrlf() {
    let t = test_repo();
    t.git(&["config", "core.autocrlf", "true"]);
    conflict_in(
        &t,
        "f",
        "a\nb\nc\n",
        "a\nOURS\nc\n",
        "a\nTHEIRS\nc\n",
        &["core.autocrlf=true"],
    );
    resolve_and_check(
        &t,
        &[HunkChoice::Theirs],
        b"a\r\nTHEIRS\r\nc\r\n",
        b"a\nTHEIRS\nc\n",
    )
    .await;
}

#[tokio::test]
async fn resolve_hunks_byte_exact_crlf_eol_attribute() {
    let t = test_repo();
    t.commit(".gitattributes", "* text eol=crlf\n", "attributes");
    conflict_in(&t, "f", "a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n", &[]);
    let raw = worktree(&t, "f").unwrap();
    assert!(raw.windows(2).any(|w| w == b"\r\n"), "git wrote CRLF");
    resolve_and_check(
        &t,
        &[HunkChoice::Ours],
        b"a\r\nOURS\r\nc\r\n",
        b"a\nOURS\nc\n",
    )
    .await;
}

#[tokio::test]
async fn resolve_hunks_byte_exact_no_final_newline() {
    // A conflict on the last line, neither side ending in a newline: git writes a
    // newline after both sides inside the markers; the result must equal the stage.
    for (choice, want) in [
        (HunkChoice::Ours, &b"a\nOURS"[..]),
        (HunkChoice::Theirs, &b"a\nTHEIRS"[..]),
        (HunkChoice::Both, &b"a\nOURS\nTHEIRS"[..]),
    ] {
        let t = conflicted("a\nb", "a\nOURS", "a\nTHEIRS");
        let f = read(&t, "f");
        if choice == HunkChoice::Ours {
            assert_eq!(blob(&t, &f.ours.clone().unwrap().oid), want);
        }
        if choice == HunkChoice::Theirs {
            assert_eq!(blob(&t, &f.theirs.clone().unwrap().oid), want);
        }
        resolve_and_check(&t, &[choice], want, want).await;
    }
    // The last region is common text without a newline.
    let t = conflicted("a\nb\nc", "a\nOURS\nc", "a\nTHEIRS\nc");
    resolve_and_check(&t, &[HunkChoice::Ours], b"a\nOURS\nc", b"a\nOURS\nc").await;
}

#[tokio::test]
async fn resolve_hunks_byte_exact_both() {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    let want = b"a\nOURS\nTHEIRS\nc\n";
    resolve_and_check(&t, &[HunkChoice::Both], want, want).await;

    // Theirs emptied the file: the conflict is last and the theirs stage is the empty
    // blob, but ours' text ends the result, so its final newline stays.
    let t = conflicted("x\n", "o\n", "");
    let f = read(&t, "f");
    assert_eq!(blob(&t, &f.theirs.clone().unwrap().oid), b"");
    resolve_and_check(&t, &[HunkChoice::Both], b"o\n", b"o\n").await;
    let t = conflicted("x\n", "o\n", "");
    resolve_and_check(&t, &[HunkChoice::Theirs], b"", b"").await;
}

#[tokio::test]
async fn resolve_hunks_byte_exact_empty_result() {
    let t = conflicted("x\n", "", "y\n");
    assert_eq!(conflict_count(&read(&t, "f")), 1);
    resolve_and_check(&t, &[HunkChoice::Ours], b"", b"").await;
    assert!(t.path().join("f").is_file(), "the file stays, empty");
}

#[tokio::test]
async fn resolve_hunks_refuses_stale_expected() {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    let f = read(&t, "f");
    let mut changed = worktree(&t, "f").unwrap();
    changed.extend_from_slice(b"appended\n");
    std::fs::write(t.path().join("f"), &changed).unwrap();
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_resolve_hunks(
            &repo,
            "f",
            &[HunkChoice::Ours],
            f.worktree_oid.as_deref()
        )),
        ErrorKind::ConflictChanged
    );
    assert_eq!(
        rejected(plan_resolve_text(
            &repo,
            "f",
            "x\n",
            f.worktree_oid.as_deref()
        )),
        ErrorKind::ConflictChanged
    );
    assert_eq!(
        rejected(plan_resolve_hunks(&repo, "f", &[HunkChoice::Ours], None)),
        ErrorKind::ConflictChanged
    );
    assert_still_conflicted(&t, "f");
    assert_eq!(worktree(&t, "f").unwrap(), changed);
}

#[tokio::test]
async fn resolve_hunks_refuses_wrong_choice_count() {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    let f = read(&t, "f");
    let repo = open(t.path()).unwrap();
    let expected = f.worktree_oid.as_deref();
    for choices in [&[][..], &[HunkChoice::Ours, HunkChoice::Theirs][..]] {
        assert_eq!(
            rejected(plan_resolve_hunks(&repo, "f", choices, expected)),
            ErrorKind::ConflictChanged
        );
    }
    assert_still_conflicted(&t, "f");
}

// ---- resolve text --------------------------------------------------------------------

#[tokio::test]
async fn resolve_text_crlf_converts_newlines() {
    let t = test_repo();
    t.git(&["config", "core.autocrlf", "true"]);
    conflict_in(
        &t,
        "f",
        "a\nb\nc\n",
        "a\nOURS\nc\n",
        "a\nTHEIRS\nc\n",
        &["core.autocrlf=true"],
    );
    let f = read(&t, "f");
    let repo = open(t.path()).unwrap();
    let plan = plan_resolve_text(&repo, "f", "a\nmerged\nc\n", f.worktree_oid.as_deref()).unwrap();
    assert_eq!(plan.kind, OpKind::Resolve);
    assert_eq!(
        args(&plan),
        [
            vec!["apply", "--whitespace=nowarn", "-"],
            vec!["--literal-pathspecs", "add", "-A", "--", "f"],
        ]
    );
    run(&t, &plan).await.unwrap();
    assert_resolved(&t, "f");
    assert_eq!(worktree(&t, "f").unwrap(), b"a\r\nmerged\r\nc\r\n");
    assert_eq!(staged(&t, "f"), b"a\nmerged\nc\n");
}

#[tokio::test]
async fn resolve_text_crlf_keeps_existing_crlf() {
    let t = test_repo();
    t.git(&["config", "core.autocrlf", "true"]);
    conflict_in(
        &t,
        "f",
        "a\nb\nc\n",
        "a\nOURS\nc\n",
        "a\nTHEIRS\nc\n",
        &["core.autocrlf=true"],
    );
    let f = read(&t, "f");
    let repo = open(t.path()).unwrap();
    let text = "a\r\nbare\nkept\r\nc\n";
    let plan = plan_resolve_text(&repo, "f", text, f.worktree_oid.as_deref()).unwrap();
    run(&t, &plan).await.unwrap();
    assert_resolved(&t, "f");
    assert_eq!(worktree(&t, "f").unwrap(), b"a\r\nbare\r\nkept\r\nc\r\n");
    assert_eq!(staged(&t, "f"), b"a\nbare\nkept\nc\n");
}

#[tokio::test]
async fn resolve_text_lf_keeps_text() {
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    let f = read(&t, "f");
    let repo = open(t.path()).unwrap();
    let text = "a\r\nmixed\n  trailing space \nno newline";
    let plan = plan_resolve_text(&repo, "f", text, f.worktree_oid.as_deref()).unwrap();
    run(&t, &plan).await.unwrap();
    assert_resolved(&t, "f");
    assert_eq!(worktree(&t, "f").unwrap(), text.as_bytes());
    assert_eq!(staged(&t, "f"), text.as_bytes());

    // An empty text leaves an empty file.
    let t = conflicted("a\nb\nc\n", "a\nOURS\nc\n", "a\nTHEIRS\nc\n");
    let f = read(&t, "f");
    let repo = open(t.path()).unwrap();
    let plan = plan_resolve_text(&repo, "f", "", f.worktree_oid.as_deref()).unwrap();
    run(&t, &plan).await.unwrap();
    assert_resolved(&t, "f");
    assert_eq!(worktree(&t, "f").unwrap(), b"");
}

#[tokio::test]
async fn filter_driver_file_has_no_text_plans() {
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
    t.git(&["config", "filter.mark.clean", "cat"]);
    t.git(&["config", "filter.mark.smudge", "cat"]);
    let f = read(&t, "f.dat");
    let repo = open(t.path()).unwrap();
    let expected = f.worktree_oid.as_deref();
    assert_eq!(
        rejected(plan_resolve_hunks(
            &repo,
            "f.dat",
            &[HunkChoice::Ours],
            expected
        )),
        ErrorKind::ConflictUnsupported
    );
    assert_eq!(
        rejected(plan_resolve_text(&repo, "f.dat", "x\n", expected)),
        ErrorKind::ConflictUnsupported
    );
    let plan = plan_take_side(&repo, &paths(&["f.dat"]), Side::Ours).unwrap();
    run(&t, &plan).await.unwrap();
    assert_resolved(&t, "f.dat");
    assert_eq!(staged(&t, "f.dat"), b"a\nOURS\nc\n");
}

// ---- rebase continue -----------------------------------------------------------------

/// `feat` (one commit per file in `files`, each conflicting with `main`) stopped while
/// rebasing onto `main`. Every repo also has an untouched tracked file `other`.
fn conflicting_rebase(files: &[&str]) -> TestRepo {
    let t = test_repo();
    t.write("other", "other\n");
    for f in files {
        t.write(f, "base\n");
    }
    t.git(&["add", "."]);
    t.git(&["commit", "-q", "-m", "base"]);
    t.branch("feat");
    for f in files {
        t.write(f, "main\n");
    }
    t.git(&["commit", "-q", "-a", "-m", "main"]);
    t.checkout("feat");
    for f in files {
        t.commit(f, "feat\n", &format!("feat {f}"));
    }
    assert!(t.try_git(&["rebase", "main"]).is_err());
    t
}

fn operation(t: &TestRepo) -> RepoOperation {
    ggit_core::conflict::operation_state(&open(t.path()).unwrap())
        .unwrap()
        .operation
}

#[tokio::test]
async fn rebase_continue_preconditions() {
    let t = conflicting_rebase(&["f"]);
    // An editor that always fails: the continue must never start one.
    t.git(&["config", "core.editor", "false"]);
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_rebase_continue(&repo)),
        ErrorKind::ConflictsRemain
    );

    let take = plan_take_side(&repo, &paths(&["f"]), Side::Theirs).unwrap();
    run(&t, &take).await.unwrap();
    t.write("other", "changed\n");
    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_rebase_continue(&repo)),
        ErrorKind::UnstagedChanges
    );
    t.git(&["checkout", "--", "other"]);

    let repo = open(t.path()).unwrap();
    let plan = plan_rebase_continue(&repo).unwrap();
    assert_eq!(plan.kind, OpKind::Merge);
    assert!(plan.risky.is_none());
    assert_eq!(args(&plan), [["rebase", "--continue"]]);
    run(&t, &plan).await.unwrap();
    assert_eq!(operation(&t), RepoOperation::None);
    assert_eq!(t.git(&["log", "-1", "--format=%s"]), "feat f");
    assert_eq!(t.git(&["symbolic-ref", "HEAD"]), "refs/heads/feat");

    let repo = open(t.path()).unwrap();
    assert_eq!(
        rejected(plan_rebase_continue(&repo)),
        ErrorKind::NotRebasing
    );
}

#[tokio::test]
async fn rebase_continue_stops_on_next_conflict() {
    let t = conflicting_rebase(&["f", "g"]);
    let repo = open(t.path()).unwrap();
    let take = plan_take_side(&repo, &paths(&["f"]), Side::Theirs).unwrap();
    run(&t, &take).await.unwrap();
    let repo = open(t.path()).unwrap();
    let plan = plan_rebase_continue(&repo).unwrap();
    let out = run_failing(&t, &plan).await;
    assert_eq!(
        classify_error(plan.kind, &out),
        Some(ErrorKind::MergeConflict),
        "{out}"
    );
    assert_eq!(operation(&t), RepoOperation::Rebasing);
    assert_still_conflicted(&t, "g");
}

#[tokio::test]
async fn commit_during_merge_with_unmerged_is_conflicts_remain() {
    let t = conflicted("a\n", "o\n", "t\n");
    let plan = plan_commit("merge", false).unwrap();
    let out = run_failing(&t, &plan).await;
    assert_eq!(
        classify_error(OpKind::Commit, &out),
        Some(ErrorKind::ConflictsRemain),
        "{out}"
    );
}

// ---- external mergetool --------------------------------------------------------------

fn config(t: &TestRepo, pairs: &[(&str, &str)]) {
    for (k, v) in pairs {
        t.git(&["config", k, v]);
    }
}

fn tool_config(t: &TestRepo) -> MergetoolConfig {
    mergetool_config(&open(t.path()).unwrap()).unwrap()
}

#[test]
fn mergetool_config_table() {
    let t = test_repo();
    assert_eq!(
        tool_config(&t),
        MergetoolConfig {
            tool: None,
            gui: false
        }
    );
    config(&t, &[("merge.tool", "meld")]);
    assert_eq!(
        tool_config(&t),
        MergetoolConfig {
            tool: Some("meld".into()),
            gui: false
        }
    );
    config(&t, &[("merge.guitool", "opendiff")]);
    assert_eq!(
        tool_config(&t),
        MergetoolConfig {
            tool: Some("opendiff".into()),
            gui: true
        }
    );
    assert_eq!(
        serde_json::to_value(tool_config(&t)).unwrap(),
        serde_json::json!({ "tool": "opendiff", "gui": true })
    );
}

#[test]
fn mergetool_is_streamed_but_not_network() {
    assert!(OpKind::Mergetool.is_streamed());
    assert!(!OpKind::Mergetool.is_network());
    assert!(OpKind::Fetch.is_streamed() && OpKind::Pull.is_streamed());
    assert!(!OpKind::Resolve.is_streamed());
    assert_eq!(MERGETOOL_INACTIVITY, Duration::from_secs(24 * 60 * 60));
}

// On Windows every mergetool plan is refused (see the test below).
#[cfg(not(windows))]
#[test]
fn mergetool_refuses_missing_and_terminal_tools() {
    let t = conflicted("base\n", "ours\n", "theirs\n");
    let plan = || plan_mergetool(&open(t.path()).unwrap(), "f", None);
    assert_eq!(rejected(plan()), ErrorKind::MergetoolUnavailable);
    for tool in ["vimdiff", "vimdiff3", "nvimdiff", "nvimdiff1", "emerge"] {
        config(&t, &[("merge.tool", tool)]);
        assert_eq!(rejected(plan()), ErrorKind::MergetoolUnavailable, "{tool}");
    }
    // A GUI vim is fine.
    config(&t, &[("merge.tool", "gvimdiff")]);
    let p = plan().unwrap();
    assert_eq!(p.kind, OpKind::Mergetool);
    assert!(p.risky.is_none());
    assert_eq!(
        args(&p),
        [vec![
            "--literal-pathspecs",
            "-c",
            "mergetool.writeToTemp=true",
            "-c",
            "mergetool.keepBackup=false",
            "mergetool",
            "--no-prompt",
            "--",
            "f"
        ]]
    );
    config(&t, &[("merge.guitool", "meld")]);
    assert_eq!(
        args(&plan().unwrap()),
        [vec![
            "--literal-pathspecs",
            "-c",
            "mergetool.writeToTemp=true",
            "-c",
            "mergetool.keepBackup=false",
            "mergetool",
            "--no-prompt",
            "--gui",
            "--",
            "f"
        ]]
    );
    // The configured GUI tool is the one checked.
    config(&t, &[("merge.guitool", "vimdiff")]);
    assert_eq!(rejected(plan()), ErrorKind::MergetoolUnavailable);
}

// On Windows every mergetool plan is refused (see the test below).
#[cfg(not(windows))]
#[test]
fn mergetool_refuses_conflicts_git_would_ask_about() {
    let t = all_kinds();
    config(&t, &[("merge.tool", "meld")]);
    let repo = open(t.path()).unwrap();
    for path in ["uu", "aa"] {
        assert!(plan_mergetool(&repo, path, None).is_ok(), "{path}");
    }
    // Delete/modify and rename conflicts make git mergetool ask on stdin.
    for path in ["du", "ud", "r1", "r2", "r"] {
        assert_eq!(
            rejected(plan_mergetool(&repo, path, None)),
            ErrorKind::ConflictUnsupported,
            "{path}"
        );
    }
    assert_eq!(
        rejected(plan_mergetool(&repo, "nope", None)),
        ErrorKind::NotConflicted
    );
    assert_eq!(
        rejected(plan_mergetool(&repo, "../x", None)),
        ErrorKind::InvalidPath
    );
}

// Cancel can't stop a mergetool on Windows yet (no job object), so it is not offered there.
#[cfg(windows)]
#[test]
fn mergetool_is_refused_on_windows() {
    let t = conflicted("base\n", "ours\n", "theirs\n");
    config(&t, &[("merge.tool", "meld")]);
    assert_eq!(
        rejected(plan_mergetool(&open(t.path()).unwrap(), "f", None)),
        ErrorKind::MergetoolUnavailable
    );
}

// On Windows every mergetool plan is refused.
#[cfg(not(windows))]
#[test]
fn mergetool_with_a_picked_tool_needs_no_config() {
    let t = conflicted("base\n", "ours\n", "theirs\n");
    let repo = open(t.path()).unwrap();
    let p = plan_mergetool(&repo, "f", Some("meld")).unwrap();
    assert_eq!(
        args(&p),
        [vec![
            "--literal-pathspecs",
            "-c",
            "mergetool.writeToTemp=true",
            "-c",
            "mergetool.keepBackup=false",
            "mergetool",
            "--no-prompt",
            "--tool=meld",
            "--",
            "f"
        ]]
    );
    // The pick wins over a configured guitool (no --gui).
    config(&t, &[("merge.guitool", "opendiff")]);
    assert!(!args(&plan_mergetool(&repo, "f", Some("meld")).unwrap())[0].contains(&"--gui"));
    for tool in ["vimdiff", "emerge", "", "--tool=meld", "meld --x", "MELD"] {
        assert_eq!(
            rejected(plan_mergetool(&repo, "f", Some(tool))),
            ErrorKind::MergetoolUnavailable,
            "{tool:?}"
        );
    }
    assert_eq!(
        rejected(plan_mergetool(&repo, "../x", Some("meld"))),
        ErrorKind::InvalidPath
    );
}

/// Runs a mergetool plan the way the app does: streamed, with the 24-hour quiet limit.
#[cfg(unix)]
async fn run_mergetool(t: &TestRepo, plan: &OpPlan) -> ggit_core::cli::CommandOutput {
    let opts = StreamOpts {
        inactivity: MERGETOOL_INACTIVITY,
        ..StreamOpts::default()
    };
    cli()
        .run_streaming(Some(t.path()), &plan.invocations[0], opts, |_| {})
        .await
        .unwrap()
}

/// `f` conflicted, with `merge.tool=fake` running `cmd` (exit code trusted).
#[cfg(unix)]
fn fake_tool_conflict(cmd: &str) -> TestRepo {
    let t = conflicted("base\n", "ours\n", "theirs\n");
    config(
        &t,
        &[
            ("merge.tool", "fake"),
            ("mergetool.fake.cmd", cmd),
            ("mergetool.fake.trustExitCode", "true"),
        ],
    );
    t
}

// The fake tool is a shell command line.
#[cfg(unix)]
#[tokio::test]
async fn mergetool_resolves_and_stages_what_the_tool_saved() {
    let t = fake_tool_conflict(r#"printf 'merged\n' > "$MERGED""#);
    // Pinned (it is git's default) so the developer's global config can't change it.
    config(&t, &[("mergetool.keepBackup", "true")]);
    let marked = worktree(&t, "f").unwrap();
    let plan = plan_mergetool(&open(t.path()).unwrap(), "f", None).unwrap();
    let out = run_mergetool(&t, &plan).await;
    assert_eq!(out.exit_code, 0, "{}", failure_text(&out));
    assert_resolved(&t, "f");
    assert_eq!(worktree(&t, "f"), Some(b"merged\n".to_vec()));
    assert_eq!(staged(&t, "f"), b"merged\n");
    // `mergetool.keepBackup=true` is respected (not overridden), and the scratch copies
    // went to $TMPDIR (`writeToTemp`), not beside the file.
    assert_eq!(raw_git(&t, &["ls-files", "--others"]), b"f.orig\n");
    assert_eq!(worktree(&t, "f.orig"), Some(marked));
    assert!(args(&plan)[0].iter().all(|a| !a.contains("keepBackup")));
}

// The fake tool is a shell command line.
#[cfg(unix)]
#[tokio::test]
async fn mergetool_leaves_no_orig_when_keep_backup_is_unset() {
    // The global config is empty (see `cli`), so `keepBackup` is unset here.
    let t = fake_tool_conflict(r#"printf 'merged\n' > "$MERGED""#);
    let plan = plan_mergetool(&open(t.path()).unwrap(), "f", None).unwrap();
    assert!(args(&plan)[0]
        .windows(2)
        .any(|w| w == ["-c", "mergetool.keepBackup=false"]));
    let out = run_mergetool(&t, &plan).await;
    assert_eq!(out.exit_code, 0, "{}", failure_text(&out));
    assert_resolved(&t, "f");
    assert_eq!(staged(&t, "f"), b"merged\n");
    assert_eq!(raw_git(&t, &["ls-files", "--others"]), b"");
}

// An explicit keepBackup (either way) is the user's: no override.
#[cfg(unix)]
#[test]
fn mergetool_does_not_override_an_explicit_keep_backup() {
    for v in ["true", "false"] {
        let t = fake_tool_conflict("true");
        config(&t, &[("mergetool.keepBackup", v)]);
        let plan = plan_mergetool(&open(t.path()).unwrap(), "f", None).unwrap();
        assert!(
            args(&plan)[0].iter().all(|a| !a.contains("keepBackup")),
            "{v}: {:?}",
            args(&plan)
        );
    }
}

// A valueless `keepBackup` is git's implicit true: set, so no override.
#[cfg(unix)]
#[test]
fn mergetool_counts_a_valueless_keep_backup_as_set() {
    use std::io::Write;
    let t = fake_tool_conflict("true");
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(t.path().join(".git/config"))
        .unwrap();
    f.write_all(b"[mergetool]\n\tkeepBackup\n").unwrap();
    drop(f);
    let plan = plan_mergetool(&open(t.path()).unwrap(), "f", None).unwrap();
    assert!(
        args(&plan)[0].iter().all(|a| !a.contains("keepBackup")),
        "{:?}",
        args(&plan)
    );
}

// The fake tool is a shell command line.
#[cfg(unix)]
#[tokio::test]
async fn mergetool_that_exits_non_zero_is_mergetool_failed() {
    let t = fake_tool_conflict(r#"printf 'half done\n' > "$MERGED"; false"#);
    let marked = worktree(&t, "f").unwrap();
    let plan = plan_mergetool(&open(t.path()).unwrap(), "f", None).unwrap();
    let out = run_mergetool(&t, &plan).await;
    assert_ne!(out.exit_code, 0);
    assert_eq!(
        classify_error(OpKind::Mergetool, &failure_text(&out)),
        Some(ErrorKind::MergetoolFailed),
        "{}",
        failure_text(&out)
    );
    assert_still_conflicted(&t, "f");
    // git puts the conflicted file back as it was.
    assert_eq!(worktree(&t, "f"), Some(marked));
}

// ---- classification ------------------------------------------------------------------

#[test]
fn classification_table() {
    let cases: &[(OpKind, &str, Option<ErrorKind>)] = &[
        (
            OpKind::Merge,
            "f: needs merge\nYou must edit all merge conflicts and then\nmark them as resolved using git add\n",
            Some(ErrorKind::ConflictsRemain),
        ),
        (
            OpKind::Merge,
            "Auto-merging g\nCONFLICT (content): Merge conflict in g\nerror: could not apply 1234567... feat g\n",
            Some(ErrorKind::MergeConflict),
        ),
        (
            OpKind::Commit,
            "error: Committing is not possible because you have unmerged files.\nhint: Fix them up in the work tree, and then use 'git add/rm <file>'\nfatal: Exiting because of an unresolved conflict.\nU\tf\n",
            Some(ErrorKind::ConflictsRemain),
        ),
        (
            OpKind::Commit,
            "fatal: You are in the middle of a merge -- cannot amend.\n",
            Some(ErrorKind::OperationInProgress),
        ),
        (
            OpKind::Commit,
            "hook says: Committing is not possible because you have unmerged files\n",
            None,
        ),
        (
            OpKind::Resolve,
            "error: path 'd.txt' does not have their version\n",
            Some(ErrorKind::ConflictChanged),
        ),
        (
            OpKind::Resolve,
            "error: path 'd.txt' does not have our version\n",
            Some(ErrorKind::ConflictChanged),
        ),
        (
            OpKind::Resolve,
            "error: patch failed: f:1\nerror: f: patch does not apply\n",
            Some(ErrorKind::ConflictChanged),
        ),
        (OpKind::Resolve, "fatal: something else\n", None),
        (
            OpKind::Mergetool,
            "No files need merging\n",
            Some(ErrorKind::NotConflicted),
        ),
        (
            OpKind::Mergetool,
            "merge of dir/f.txt failed\n",
            Some(ErrorKind::MergetoolFailed),
        ),
        (
            OpKind::Mergetool,
            "tool says: merge of f failed\n",
            None,
        ),
        (OpKind::Resolve, "merge of f failed\n", None),
    ];
    for (kind, output, expected) in cases {
        assert_eq!(
            classify_error(*kind, output),
            *expected,
            "{kind:?}: {output}"
        );
    }
}

#[test]
fn side_and_choice_wire_names() {
    let wire = |v: serde_json::Value| v;
    assert_eq!(
        serde_json::from_value::<Side>(wire(serde_json::json!("theirs"))).unwrap(),
        Side::Theirs
    );
    assert_eq!(
        serde_json::from_value::<Vec<HunkChoice>>(serde_json::json!(["ours", "theirs", "both"]))
            .unwrap(),
        [HunkChoice::Ours, HunkChoice::Theirs, HunkChoice::Both]
    );
}
