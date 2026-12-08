//! Error kinds crossing IPC, and the git runner's error type.

use serde::{Serialize, Serializer};
use ts_rs::TS;

/// Every error kind that crosses IPC as `{ kind, message }`, from ggit-core and the
/// app shell alike. Later tasks add variants here; the TS side (`IpcErrorKind`) is
/// this generated union plus `"unknown"`.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, Hash, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ErrorKind {
    // RepoError
    NotARepository,
    Git,
    /// The operation needs a working tree but the repository is bare.
    Bare,
    /// A working-copy diff was requested for a path absent on both of its sides.
    PathNotChanged,
    /// A UI-supplied repo-relative path was rejected (escapes the repo, symlinked parent, ...).
    InvalidPath,
    /// The path has unmerged index stages; it has no single staged/unstaged diff.
    Conflicted,
    /// A commit message is empty after trimming whitespace (`--cleanup=whitespace`).
    EmptyMessage,
    /// The requested hunk cannot be turned into a patch: it no longer exists, or the
    /// file is binary, too large, a submodule, a type change or truncated in the diff.
    HunkUnavailable,
    /// The path is an intent-to-add entry (`git add -N`); discarding it would empty it.
    IntentToAdd,
    // Write operations, classified from git's output (`ops::classify_error`)
    /// git has no user name/email to commit with.
    IdentityMissing,
    /// `git commit` found nothing staged.
    NothingToCommit,
    /// `git apply` rejected a hunk patch (the file changed since the plan was built).
    PatchFailed,
    /// A branch or tag name failed validation; the message carries the stable reason code.
    InvalidRefName,
    /// Creating a branch or tag whose name is already taken.
    RefExists,
    /// A branch, tag, remote or start point does not exist.
    RefNotFound,
    /// A checkout would overwrite local changes.
    CheckoutConflict,
    /// The branch is checked out in this or another worktree.
    BranchCheckedOut,
    /// A merge stopped on conflicts.
    MergeConflict,
    /// `git stash` found no local changes to save.
    NothingToStash,
    /// Applying or popping a stash left conflicts in the working tree (the stash is kept).
    StashConflict,
    /// Applying or popping a stash was refused because it would overwrite local changes:
    /// nothing was applied, and the stash is kept.
    StashBlocked,
    /// Another operation (merge, rebase, cherry-pick, ...) is already in progress.
    OperationInProgress,
    /// A merge abort or continue was requested but no merge is in progress.
    NotMerging,
    // Remotes (Phase 4); classified from git's output by the network builders
    /// The user cancelled a running operation (`GitError::Cancelled`).
    Cancelled,
    /// The remote rejected the credentials, or the credential prompt was dismissed.
    AuthFailed,
    /// The remote host could not be resolved or reached.
    HostUnreachable,
    /// The remote repository does not exist, or the user may not see it.
    RepoNotFound,
    /// A push was rejected as non-fast-forward; pull first.
    PushRejected,
    /// A pull found diverged history and no `pull.rebase`/`pull.ff` choice.
    PullDiverged,
    /// A force-with-lease push found the remote-tracking ref moved since the preview.
    StaleLease,
    /// A clone destination exists and is not an empty directory.
    DestinationNotEmpty,
    /// A remote URL was rejected before git ran (leading `-`, `ext::`, ...).
    InvalidUrl,
    /// The repository has no remote to fetch from or push to.
    NoRemote,
    /// The branch has no upstream to pull from or push to.
    NoUpstream,
    /// A rebase abort was requested but no rebase is in progress.
    NotRebasing,
    /// `git init` was asked for a directory that already is a repository.
    AlreadyRepository,
    // Conflicts (Phase 5)
    /// A conflict read or resolution named a path with no unmerged index stages.
    NotConflicted,
    /// Continuing (or committing) was refused: some paths are still conflicted.
    ConflictsRemain,
    /// Continuing a rebase was refused: tracked files have unstaged changes.
    UnstagedChanges,
    /// The conflicted file changed since the UI read it (or no longer matches the
    /// choices sent); read it again.
    ConflictChanged,
    /// The conflicted path has no such resolution here: a gitlink gets none, and a file
    /// without a text view gets whole-file actions only.
    ConflictUnsupported,
    /// No external mergetool can be started: none is configured, or the configured one
    /// needs a terminal.
    MergetoolUnavailable,
    /// The external mergetool exited without resolving the file (it stays conflicted).
    MergetoolFailed,
    // First run (Phase 6)
    /// A name or email for the global identity was refused before git ran; the message
    /// carries `name:<problem>` or `email:<problem>`.
    InvalidIdentity,
    // External editor (Phase 6)
    /// The editor command line could not be split into a program and arguments (the
    /// message carries the problem code).
    InvalidEditorCommand,
    /// The editor program could not be found or started.
    EditorFailed,
    /// The OS could not open or reveal a file with its default app or file manager (or ggit
    /// refused to hand a possibly executable file to the system opener).
    OpenFailed,
    // GitError
    /// The git executable is missing (not on PATH).
    GitNotFound,
    Spawn,
    Failed,
    Io,
    Timeout,
    // App shell
    NotOpen,
    Internal,
    /// `run_plan` got a plan id the backend never issued, already ran, or issued more
    /// than five minutes ago; build the plan again.
    PlanExpired,
    /// A write needs git, but no usable git executable was found (or the probe is still
    /// running after a short wait).
    GitUnavailable,
    /// Another network operation (fetch, pull, push) is running in this repository.
    Busy,
}

/// Serializes an error as the IPC shape `{ kind, message }`.
pub fn serialize_error<S: Serializer>(
    serializer: S,
    kind: ErrorKind,
    message: &str,
) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    struct Wire<'a> {
        kind: ErrorKind,
        message: &'a str,
    }
    Wire { kind, message }.serialize(serializer)
}

#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("git executable not found on PATH")]
    NotFound,
    #[error("failed to spawn git: {0}")]
    Spawn(String),
    #[error("git exited with code {exit_code}: {stderr}")]
    Failed { exit_code: i32, stderr: String },
    #[error("io error: {0}")]
    Io(String),
    #[error("git timed out after {after_ms} ms")]
    Timeout { after_ms: u64 },
    /// The caller cancelled a streaming invocation; its process group was killed.
    #[error("cancelled")]
    Cancelled,
}

impl GitError {
    pub fn kind(&self) -> ErrorKind {
        match self {
            GitError::NotFound => ErrorKind::GitNotFound,
            GitError::Spawn(_) => ErrorKind::Spawn,
            GitError::Failed { .. } => ErrorKind::Failed,
            GitError::Io(_) => ErrorKind::Io,
            GitError::Timeout { .. } => ErrorKind::Timeout,
            GitError::Cancelled => ErrorKind::Cancelled,
        }
    }
}

/// Serializes as `{ kind, message }`.
impl Serialize for GitError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serialize_error(serializer, self.kind(), &self.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_kind_and_message() {
        let v = serde_json::to_value(GitError::Failed {
            exit_code: 128,
            stderr: "boom".into(),
        })
        .unwrap();
        assert_eq!(v["kind"], "failed");
        assert!(v["message"].as_str().unwrap().contains("boom"));
    }

    #[test]
    fn every_git_error_maps_to_an_error_kind() {
        let cases = [
            (GitError::NotFound, ErrorKind::GitNotFound, "gitNotFound"),
            (
                GitError::Failed {
                    exit_code: 1,
                    stderr: "x".into(),
                },
                ErrorKind::Failed,
                "failed",
            ),
            (GitError::Spawn("x".into()), ErrorKind::Spawn, "spawn"),
            (GitError::Io("x".into()), ErrorKind::Io, "io"),
            (
                GitError::Timeout { after_ms: 1 },
                ErrorKind::Timeout,
                "timeout",
            ),
            (GitError::Cancelled, ErrorKind::Cancelled, "cancelled"),
        ];
        for (err, kind, wire) in cases {
            assert_eq!(err.kind(), kind);
            assert_eq!(serde_json::to_value(kind).unwrap(), wire);
            assert_eq!(serde_json::to_value(&err).unwrap()["kind"], wire);
        }
    }
}
