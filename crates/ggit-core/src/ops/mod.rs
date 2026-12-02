//! Write operations as previewable plans (ADR-0002: every write goes through the git CLI).
//!
//! A builder validates its input and returns an [`OpPlan`]: the exact git invocations
//! (argument vectors, optional stdin) the operation will run, plus the data a
//! Risky Action dialog needs. Nothing touches the repository until [`execute`] runs
//! the plan, so the UI can preview the commands first.

mod branch;
mod commit;
mod index;
mod merge;
mod patch;
mod stash;
mod tag;

pub use branch::{
    plan_checkout, plan_create_branch, plan_delete_branch, plan_rename_branch, CheckoutTarget,
};
pub use merge::{plan_merge, plan_merge_abort};
pub use stash::{plan_stash_apply, plan_stash_drop, plan_stash_pop, plan_stash_push};
pub use tag::{plan_create_tag, plan_delete_tag};

pub use commit::plan_commit;
pub use index::{
    plan_discard, plan_discard_hunk, plan_stage, plan_stage_hunk, plan_unstage, plan_unstage_hunk,
};

/// Max total bytes of path arguments (each path's UTF-8 length + 1) in one git
/// invocation. Long path lists are split across invocations so a single command line
/// stays well under the OS limits (`ARG_MAX` on Unix, ~32K characters on Windows).
pub const ARGV_PATH_BUDGET: usize = 24 * 1024;

use crate::cli::{CommandOutput, GitCli, GitInvocation};
use crate::error::{ErrorKind, GitError};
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
    /// `merge` (hooks run, so it gets the long timeout).
    Merge,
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
                args: inv.args.clone(),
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

fn failure_text(out: &CommandOutput) -> String {
    match (out.stderr.trim().is_empty(), out.stdout.trim().is_empty()) {
        (_, true) => out.stderr.clone(),
        (true, false) => out.stdout.clone(),
        (false, false) => format!("{}\n{}", out.stderr.trim_end(), out.stdout),
    }
}

/// `needle` occurs in `output`; with a leading `^`, at the start of one of its lines.
/// An anchored needle may hold one `*`: the line starts with the text before it and
/// contains the text after it further on (`^fatal: '*' is already used by`).
fn matches_needle(output: &str, needle: &str) -> bool {
    match needle.strip_prefix('^') {
        Some(anchored) => match anchored.split_once('*') {
            Some((start, rest)) => output.lines().any(|l| {
                l.strip_prefix(start)
                    .is_some_and(|tail| tail.contains(rest))
            }),
            None => output.lines().any(|l| l.starts_with(anchored)),
        },
        None => output.contains(needle),
    }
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
    ];
    const APPLY: &[(&[&str], ErrorKind)] = &[(
        &[
            "patch does not apply",
            "patch failed:",
            "does not exist in index",
            "does not match index",
            "already exists in index",
            "already exists in working directory",
            "No valid patches in input",
            "corrupt patch",
            "is beyond a symbolic link",
        ],
        ErrorKind::PatchFailed,
    )];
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
    const MERGE: &[(&[&str], ErrorKind)] =
        &[OVERWRITTEN, (&["^CONFLICT ("], ErrorKind::MergeConflict)];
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
    let table: &[(&[&str], ErrorKind)] = match kind {
        OpKind::Commit => COMMIT,
        OpKind::Apply => APPLY,
        OpKind::Paths => &[],
        OpKind::Checkout => CHECKOUT,
        OpKind::Branch => BRANCH,
        OpKind::Tag => TAG,
        OpKind::Merge => MERGE,
        OpKind::Stash => STASH,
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
