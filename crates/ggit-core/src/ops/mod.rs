//! Write operations as previewable plans (ADR-0002: every write goes through the git CLI).
//!
//! A builder validates its input and returns an [`OpPlan`]: the exact git invocations
//! (argument vectors, optional stdin) the operation will run, plus the data a
//! Risky Action dialog needs. Nothing touches the repository until [`execute`] runs
//! the plan, so the UI can preview the commands first.

mod branch;
mod clone;
mod commit;
mod conflict;
mod index;
mod merge;
mod mergetool;
mod patch;
mod remote;
mod stash;
mod tag;

pub use branch::{
    plan_checkout, plan_create_branch, plan_delete_branch, plan_rename_branch, CheckoutTarget,
};
pub use clone::{check_url, plan_clone, plan_init, CloneDest};
pub use merge::{plan_merge, plan_merge_abort};
pub use mergetool::{
    mergetool_config, plan_mergetool, GuiMergetool, MergetoolConfig, GUI_MERGETOOLS,
    MERGETOOL_INACTIVITY,
};
pub use remote::{
    plan_add_remote, plan_fetch_all, plan_pull, plan_push, plan_rebase_abort, plan_remember_pull,
    plan_remove_remote, PullMode,
};
pub use stash::{plan_stash_apply, plan_stash_drop, plan_stash_pop, plan_stash_push};
pub use tag::{plan_create_tag, plan_delete_tag};

pub use commit::plan_commit;
pub use conflict::{
    plan_mark_resolved, plan_rebase_continue, plan_resolve_hunks, plan_resolve_text,
    plan_take_side, HunkChoice, Side,
};
pub use index::{
    plan_discard, plan_discard_hunk, plan_stage, plan_stage_hunk, plan_unstage, plan_unstage_hunk,
};

/// Max total bytes of path arguments (each path's UTF-8 length + 1) in one git
/// invocation. Long path lists are split across invocations so a single command line
/// stays well under the OS limits (`ARG_MAX` on Unix, ~32K characters on Windows).
pub const ARGV_PATH_BUDGET: usize = 24 * 1024;

use crate::cli::{CommandOutput, GitCli, GitInvocation};
use crate::error::{ErrorKind, GitError};
use crate::repo::RepoError;
use serde::Serialize;
use std::path::Path;
use ts_rs::TS;

/// Lines of stdin shown in a [`CommandView`].
const PREVIEW_LINES: usize = 20;
/// Bytes of stdin shown in a [`CommandView`].
const PREVIEW_BYTES: usize = 4096;

/// What a destructive plan loses, for the Risky Action dialog.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export)]
pub enum RiskyConsequence {
    /// Files whose working-tree changes are reverted (`revert`) and untracked files
    /// that are deleted (`delete`).
    DiscardChanges {
        revert: Vec<String>,
        delete: Vec<String>,
    },
    /// One hunk of the working-tree changes of `path`; `lines` counts its added and
    /// deleted lines.
    DiscardHunk { path: String, lines: u32 },
    /// Deleting branch `name`; `unique_commits` commits are on no other ref (0 when it
    /// is fully merged).
    DeleteBranch { name: String, unique_commits: u32 },
    /// Leaving a detached HEAD (`head`, a short id) whose `count` commits no branch,
    /// tag or remote-tracking branch reaches.
    LeaveCommits { count: u32, head: String },
    /// Dropping stash `index` (`message`), which holds changes to `files` files.
    DropStash {
        index: u32,
        message: String,
        files: u32,
    },
    /// Aborting a merge: the `changed` files that differ from HEAD (staged, unstaged
    /// and conflicted; `conflicted` of them still unresolved) go back to their
    /// pre-merge state.
    AbortMerge { changed: u32, conflicted: u32 },
    /// A force-with-lease push replaces `branch` on `remote`; `commits` commits on our
    /// remote-tracking ref of it are not in the local branch and leave the remote branch
    /// (capped like [`crate::refs::unique_commit_count`]). Commits pushed there since the
    /// last fetch are not counted: the lease refuses the push if there are any.
    OverwriteRemote {
        remote: String,
        branch: String,
        commits: u32,
    },
    /// Aborting a rebase: HEAD goes back to the branch as it was before the rebase, and
    /// the `changed` files that differ from HEAD now (`conflicted` of them unresolved)
    /// go back with it.
    AbortRebase { changed: u32, conflicted: u32 },
}

/// One git invocation as the Command Preview shows it.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CommandView {
    /// Arguments after `git`.
    pub args: Vec<String>,
    /// The first 20 lines (at most 4 KiB, lossy UTF-8) of what is piped to stdin.
    pub stdin_preview: Option<String>,
}

/// Which git command family a plan runs; decides which failures [`classify_error`]
/// recognizes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpKind {
    /// `add`, `restore`, `rm --cached`, `clean` on paths.
    Paths,
    /// `apply` of a hunk patch.
    Apply,
    /// `commit`.
    Commit,
    /// `branch` (create without switching, rename, delete).
    Branch,
    /// `switch` (hooks run, so it gets the long timeout).
    Checkout,
    /// `tag`.
    Tag,
    /// `stash`.
    Stash,
    /// `merge`, `merge --abort` and `rebase --abort` (hooks run, so it gets the long
    /// timeout).
    Merge,
    /// `fetch` (network).
    Fetch,
    /// `pull` (network; merges or rebases into the working tree).
    Pull,
    /// `push` (network).
    Push,
    /// Local remote configuration: `remote add`, `remote remove`, `config pull.rebase`.
    Remote,
    /// `clone` (network; not bound to an open repository).
    Clone,
    /// `init` (not bound to an open repository).
    Init,
    /// Conflict resolution: `checkout --ours|--theirs`, `add`, `rm` on conflicted
    /// paths, and `apply` of a whole-file patch to a conflicted file.
    Resolve,
    /// `mergetool` on one conflicted path: streamed (it waits for the user's tool) and
    /// cancellable, but not network.
    Mergetool,
    /// `config --global user.name|user.email` (not bound to an open repository).
    Identity,
}

impl OpKind {
    /// Network plans run through [`GitCli::run_streaming`](crate::cli::GitCli::run_streaming)
    /// (progress, cancel, askpass), not [`execute`].
    pub fn is_network(self) -> bool {
        matches!(
            self,
            OpKind::Fetch | OpKind::Pull | OpKind::Push | OpKind::Clone
        )
    }

    /// Plans that run through [`GitCli::run_streaming`](crate::cli::GitCli::run_streaming)
    /// (cancellable, no wall clock): the network ones and the mergetool.
    pub fn is_streamed(self) -> bool {
        self.is_network() || self == OpKind::Mergetool
    }
}

/// A validated write operation, ready to preview and run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpPlan {
    pub kind: OpKind,
    pub invocations: Vec<GitInvocation>,
    pub risky: Option<RiskyConsequence>,
}

impl OpPlan {
    fn single(kind: OpKind, invocation: GitInvocation) -> OpPlan {
        OpPlan {
            kind,
            invocations: vec![invocation],
            risky: None,
        }
    }

    /// The invocations as the Command Preview shows them.
    pub fn view(&self) -> Vec<CommandView> {
        self.invocations
            .iter()
            .map(|inv| CommandView {
                args: crate::cli::redact_args(&inv.args),
                stdin_preview: inv.stdin.as_deref().map(stdin_preview),
            })
            .collect()
    }
}

fn stdin_preview(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut end: usize = text
        .split_inclusive('\n')
        .take(PREVIEW_LINES)
        .map(str::len)
        .sum();
    if end > PREVIEW_BYTES {
        end = PREVIEW_BYTES;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
    }
    text[..end].to_string()
}

/// `args` as owned strings.
fn invocation(args: &[&str], stdin: Option<Vec<u8>>) -> GitInvocation {
    GitInvocation {
        args: args.iter().map(|a| a.to_string()).collect(),
        stdin,
    }
}

/// Plans `git config --global user.name|user.email` from the trimmed, checked values
/// ([`check_identity`](crate::identity::check_identity)). Each value follows its key,
/// where git's option parsing has stopped, so a leading `-` is safe. The caller runs
/// it from the home directory (the temp directory without one).
pub fn plan_set_identity(name: &str, email: &str) -> Result<OpPlan, RepoError> {
    let (name, email) =
        crate::identity::check_identity(name, email).map_err(|(field, problem)| {
            RepoError::InvalidIdentity {
                reason: format!("{}:{}", field.code(), problem.code()),
            }
        })?;
    Ok(OpPlan {
        kind: OpKind::Identity,
        invocations: vec![
            invocation(&["config", "--global", "user.name", &name], None),
            invocation(&["config", "--global", "user.email", &email], None),
        ],
        risky: None,
    })
}

/// Runs the plan's invocations in order through `cli` (each recorded in the Command
/// Log under `repo_id`) and stops at the first failure. `cwd` must be the working-tree
/// root: `git apply` ignores patched paths outside the directory it runs in, and git
/// never looks for a repository above it ([`GitCli::run_in_repo`]).
///
/// A non-zero exit becomes [`GitError::Failed`] whose `stderr` holds git's stderr
/// followed by its stdout (git prints some refusals, like "nothing to commit", on
/// stdout); pass it with `plan.kind` to [`classify_error`]. Earlier invocations are
/// not rolled back.
pub async fn execute(
    cli: &GitCli,
    cwd: &Path,
    repo_id: Option<&str>,
    plan: &OpPlan,
) -> Result<Vec<CommandOutput>, GitError> {
    let mut outputs = Vec::with_capacity(plan.invocations.len());
    for inv in &plan.invocations {
        let out = cli.run_in_repo(cwd, inv, repo_id).await?;
        if out.exit_code != 0 {
            return Err(GitError::Failed {
                exit_code: out.exit_code,
                stderr: failure_text(&out),
            });
        }
        outputs.push(out);
    }
    Ok(outputs)
}

/// What a failed invocation reports: git's stderr followed by its stdout (git prints
/// some refusals, like "nothing to commit", on stdout). Pass it to [`classify_error`].
pub fn failure_text(out: &CommandOutput) -> String {
    match (out.stderr.trim().is_empty(), out.stdout.trim().is_empty()) {
        (_, true) => out.stderr.clone(),
        (true, false) => out.stdout.clone(),
        (false, false) => format!("{}\n{}", out.stderr.trim_end(), out.stdout),
    }
}

/// Prefixes git puts before its own messages; an anchored needle may also match right
/// after one of them (`fatal: Authentication failed`, `remote: Repository not found`).
const MESSAGE_PREFIXES: [&str; 3] = ["fatal: ", "error: ", "remote: "];

/// `needle` occurs in `output`; with a leading `^`, at the start of one of its lines,
/// or right after one [`MESSAGE_PREFIXES`] entry there. An anchored needle may hold
/// one `*`: the line starts with the text before it and contains the text after it
/// further on (`^fatal: '*' is already used by`).
fn matches_needle(output: &str, needle: &str) -> bool {
    let Some(anchored) = needle.strip_prefix('^') else {
        return output.contains(needle);
    };
    let at_start = |l: &str| match anchored.split_once('*') {
        Some((start, rest)) => l
            .strip_prefix(start)
            .is_some_and(|tail| tail.contains(rest)),
        None => l.starts_with(anchored),
    };
    output.lines().any(|l| {
        at_start(l)
            || MESSAGE_PREFIXES
                .iter()
                .any(|p| l.strip_prefix(p).is_some_and(at_start))
    })
}

/// Maps git's failure output (see [`execute`]) from a plan of `kind` to an error kind
/// the UI can act on, or `None` when it is not one of the known cases. Only failures
/// the plan's own command produces are recognized, so a commit hook that prints
/// "patch failed" stays a plain failure. Matches git's English messages (`GitCli`
/// runs git with `LC_MESSAGES=C`).
pub fn classify_error(kind: OpKind, output: &str) -> Option<ErrorKind> {
    const COMMIT: &[(&[&str], ErrorKind)] = &[
        (
            &["Please tell me who you are", "identity unknown"],
            ErrorKind::IdentityMissing,
        ),
        (
            &["Aborting commit due to empty commit message"],
            ErrorKind::EmptyMessage,
        ),
        (
            &[
                "nothing to commit",
                "no changes added to commit",
                "nothing added to commit",
            ],
            ErrorKind::NothingToCommit,
        ),
        (
            &["^error: Committing is not possible because you have unmerged files"],
            ErrorKind::ConflictsRemain,
        ),
        (
            &["^fatal: You are in the middle of a merge -- cannot amend"],
            ErrorKind::OperationInProgress,
        ),
    ];
    // `git apply` refusing a patch: the file is no longer what the patch was built from.
    const APPLY_REFUSED: &[&str] = &[
        "patch does not apply",
        "patch failed:",
        "does not exist in index",
        "does not match index",
        "already exists in index",
        "already exists in working directory",
        "No valid patches in input",
        "corrupt patch",
        "is beyond a symbolic link",
    ];
    const APPLY: &[(&[&str], ErrorKind)] = &[(APPLY_REFUSED, ErrorKind::PatchFailed)];
    // A side that vanished since the plan was built (`checkout --ours|--theirs`), or a
    // conflicted file that changed under its whole-file patch.
    const RESOLVE: &[(&[&str], ErrorKind)] = &[
        (
            &[
                "^path '*' does not have our version",
                "^path '*' does not have their version",
            ],
            ErrorKind::ConflictChanged,
        ),
        (APPLY_REFUSED, ErrorKind::ConflictChanged),
    ];
    const OVERWRITTEN: (&[&str], ErrorKind) = (
        &[
            "would be overwritten by checkout",
            "would be overwritten by merge",
        ],
        ErrorKind::CheckoutConflict,
    );
    // A leading `^` anchors the needle to the start of a line, so a hook's output that
    // merely mentions the words is not taken for git's own refusal.
    const BRANCH_EXISTS: (&[&str], ErrorKind) = (
        &["^fatal: a branch named '", "^fatal: A branch named '"],
        ErrorKind::RefExists,
    );
    // `git switch <branch>` when another worktree has it (newer and older wording).
    const IN_OTHER_WORKTREE: (&[&str], ErrorKind) = (
        &[
            "^fatal: '*' is already used by worktree at '",
            "^fatal: '*' is already checked out at '",
        ],
        ErrorKind::BranchCheckedOut,
    );
    const CHECKOUT: &[(&[&str], ErrorKind)] = &[OVERWRITTEN, BRANCH_EXISTS, IN_OTHER_WORKTREE];
    const BRANCH: &[(&[&str], ErrorKind)] = &[
        BRANCH_EXISTS,
        (
            &[
                "Cannot delete branch",
                "cannot delete branch",
                "used by worktree at",
                "checked out at",
            ],
            ErrorKind::BranchCheckedOut,
        ),
    ];
    const TAG: &[(&[&str], ErrorKind)] = &[(&["^fatal: tag '"], ErrorKind::RefExists)];
    // `rebase --continue` with conflicts left (git's wording; ggit checks first). One
    // that stops on the next commit prints `CONFLICT (`.
    const MERGE: &[(&[&str], ErrorKind)] = &[
        OVERWRITTEN,
        CONFLICT,
        (
            &["^You must edit all merge conflicts"],
            ErrorKind::ConflictsRemain,
        ),
    ];
    // A `CONFLICT (` line means git applied the stash and left conflicts: checked before
    // the refusal, which git prints only when it applied nothing (and then never prints a
    // `CONFLICT (` line), so neither can stand in for the other.
    const STASH: &[(&[&str], ErrorKind)] = &[
        (&["No local changes to save"], ErrorKind::NothingToStash),
        (&["^CONFLICT ("], ErrorKind::StashConflict),
        (
            &[
                "would be overwritten by merge",
                "would be overwritten by checkout",
            ],
            ErrorKind::StashBlocked,
        ),
    ];
    // Network failures, credentials first: an HTTP failure reads "unable to access"
    // whatever its cause, so a login message next to it must win. Needles git prints
    // mid-line (after `ssh: ...: ` or a host name) are not anchored.
    const NETWORK: [(&[&str], ErrorKind); 3] = [
        (
            &[
                "^Authentication failed",
                "Permission denied (publickey",
                "^could not read Username",
                "^could not read Password",
                "Host key verification failed",
            ],
            ErrorKind::AuthFailed,
        ),
        (
            &[
                "Could not resolve host",
                "Connection refused",
                "Connection timed out",
                "^unable to access",
            ],
            ErrorKind::HostUnreachable,
        ),
        (
            &[
                "^Repository not found",
                "^ERROR: Repository not found",
                "^repository '*' not found",
                "^repository '*' does not exist",
                "^'*' does not appear to be a git repository",
            ],
            ErrorKind::RepoNotFound,
        ),
    ];
    const CONFLICT: (&[&str], ErrorKind) = (&["^CONFLICT ("], ErrorKind::MergeConflict);
    const FETCH: &[(&[&str], ErrorKind)] = &[NETWORK[0], NETWORK[1], NETWORK[2]];
    const PULL: &[(&[&str], ErrorKind)] = &[
        NETWORK[0],
        NETWORK[1],
        NETWORK[2],
        (
            &[
                "^Not possible to fast-forward",
                "^Need to specify how to reconcile divergent branches",
            ],
            ErrorKind::PullDiverged,
        ),
        CONFLICT,
        OVERWRITTEN,
    ];
    // The lease is checked before fast-forwardness: a stale lease is reported as such.
    const PUSH: &[(&[&str], ErrorKind)] = &[
        NETWORK[0],
        NETWORK[1],
        NETWORK[2],
        (&["^ ! [rejected] *(stale info)"], ErrorKind::StaleLease),
        (
            &[
                "^ ! [rejected] *(non-fast-forward)",
                "^ ! [rejected] *(fetch first)",
            ],
            ErrorKind::PushRejected,
        ),
    ];
    const CLONE: &[(&[&str], ErrorKind)] = &[
        NETWORK[0],
        NETWORK[1],
        NETWORK[2],
        (
            &["^destination path '*' already exists and is not an empty directory"],
            ErrorKind::DestinationNotEmpty,
        ),
    ];
    const REMOTE: &[(&[&str], ErrorKind)] = &[
        (&["^remote * already exists"], ErrorKind::RefExists),
        (&["^No such remote"], ErrorKind::RefNotFound),
    ];
    // git prints "No files need merging" (and exits 0) when the path is no longer
    // conflicted; "merge of <path> failed" when the tool exited without resolving it.
    const MERGETOOL: &[(&[&str], ErrorKind)] = &[
        (&["^No files need merging"], ErrorKind::NotConflicted),
        (&["^merge of * failed"], ErrorKind::MergetoolFailed),
    ];
    let table: &[(&[&str], ErrorKind)] = match kind {
        OpKind::Commit => COMMIT,
        OpKind::Apply => APPLY,
        OpKind::Paths => &[],
        OpKind::Checkout => CHECKOUT,
        OpKind::Branch => BRANCH,
        OpKind::Tag => TAG,
        OpKind::Merge => MERGE,
        OpKind::Stash => STASH,
        OpKind::Fetch => FETCH,
        OpKind::Pull => PULL,
        OpKind::Push => PUSH,
        OpKind::Remote => REMOTE,
        OpKind::Clone => CLONE,
        OpKind::Init => &[],
        OpKind::Resolve => RESOLVE,
        OpKind::Mergetool => MERGETOOL,
        OpKind::Identity => &[],
    };
    table
        .iter()
        .find(|(needles, _)| needles.iter().any(|n| matches_needle(output, n)))
        .map(|(_, kind)| *kind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_keeps_whole_lines_then_caps_bytes() {
        assert_eq!(stdin_preview(b"a\nb"), "a\nb");
        let many: String = (0..25).map(|i| format!("{i}\n")).collect();
        assert_eq!(
            stdin_preview(many.as_bytes()).lines().count(),
            PREVIEW_LINES
        );
        let wide = "ç".repeat(3000);
        let p = stdin_preview(wide.as_bytes());
        assert_eq!(p.len(), PREVIEW_BYTES);
        assert_eq!(stdin_preview(b"\xff\n"), "\u{FFFD}\n");
    }

    #[test]
    fn failure_text_prefers_stderr_and_keeps_stdout() {
        let out = |stdout: &str, stderr: &str| CommandOutput {
            exit_code: 1,
            stdout: stdout.into(),
            stderr: stderr.into(),
        };
        assert_eq!(failure_text(&out("", "err\n")), "err\n");
        assert_eq!(
            failure_text(&out("nothing to commit\n", "")),
            "nothing to commit\n"
        );
        assert_eq!(failure_text(&out("out\n", "err\n")), "err\nout\n");
    }
}
