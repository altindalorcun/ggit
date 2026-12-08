//! Repository access (reads via gitoxide).

mod divergence;
mod refs;

pub use divergence::{BranchDivergence, DivergenceCache, DIVERGENCE_CACHE_CAP};
pub(crate) use refs::{operation, remote_names_longest_first, split_remote_branch, stash_log};
pub use refs::{
    LocalBranch, RefsSnapshot, RemoteBranch, RemoteGroup, RepoOperation, StashEntry, TagRef,
};

use crate::error::{serialize_error, ErrorKind};
use serde::{Serialize, Serializer};
use std::path::{Path, PathBuf};
use ts_rs::TS;

/// Canonical absolute path of the working tree root (git dir for bare repos).
pub type RepoId = String;

#[derive(Debug, Clone, thiserror::Error)]
pub enum RepoError {
    #[error("not a git repository: {0}")]
    NotARepository(String),
    #[error("git error: {0}")]
    Git(String),
    #[error("repository is bare: {0}")]
    Bare(String),
    #[error("{0} has no change on this side")]
    PathNotChanged(String),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("{0} is conflicted")]
    Conflicted(String),
    #[error("commit message is empty")]
    EmptyMessage,
    #[error("hunk unavailable: {0}")]
    HunkUnavailable(String),
    #[error("{0} is intent-to-add (git add -N); stage or unstage it first")]
    IntentToAdd(String),
    /// `reason` is a stable code (`empty`, `leadingDash`, ...) the UI translates.
    #[error("invalid ref name: {reason}")]
    InvalidRefName { reason: String },
    #[error("{0} already exists")]
    RefExists(String),
    #[error("{0} not found")]
    RefNotFound(String),
    #[error("branch {0} is checked out")]
    BranchCheckedOut(String),
    /// The operation (`merging`, `rebasing`, ...) that must finish first.
    #[error("another operation is in progress: {0}")]
    OperationInProgress(String),
    #[error("there are no local changes to stash")]
    NothingToStash,
    #[error("no merge is in progress")]
    NotMerging,
    #[error("no rebase is in progress")]
    NotRebasing,
    /// The branch (short name) that has no upstream; `HEAD` when none is checked out.
    #[error("{0} has no upstream branch")]
    NoUpstream(String),
    /// No remote is configured, or several are and none was chosen.
    #[error("{0}")]
    NoRemote(String),
    /// `reason` is a stable code (`empty`, `leadingDash`, `extTransport`,
    /// `controlCharacter`). The URL itself is never repeated: it may hold a password.
    #[error("invalid remote URL: {reason}")]
    InvalidUrl { reason: String },
    #[error("{0}")]
    DestinationNotEmpty(String),
    /// `reason` is `<field>:<problem>` (`name:empty`, `email:whitespace`, ...), stable
    /// codes the UI translates.
    #[error("invalid identity: {reason}")]
    InvalidIdentity { reason: String },
    #[error("{0} is already a Git repository")]
    AlreadyRepository(String),
    #[error("{0} is not conflicted")]
    NotConflicted(String),
    #[error("some files are still conflicted")]
    ConflictsRemain,
    #[error("tracked files have unstaged changes; stage or discard them first")]
    UnstagedChanges,
    /// The path whose working-tree file changed since it was read.
    #[error("{0} changed since it was read")]
    ConflictChanged(String),
    /// The path that cannot be resolved this way, and why.
    #[error("{0}")]
    ConflictUnsupported(String),
    /// Why no external mergetool can be started.
    #[error("{0}")]
    MergetoolUnavailable(String),
    /// A stable problem code (`unclosedQuote`, ...) the UI translates.
    #[error("invalid editor command: {0}")]
    InvalidEditorCommand(String),
    /// The editor program and why it could not be started.
    #[error("{0}")]
    EditorFailed(String),
    /// Why the file could not be opened or shown by the system.
    #[error("{0}")]
    OpenFailed(String),
}

impl RepoError {
    pub fn kind(&self) -> ErrorKind {
        match self {
            RepoError::NotARepository(_) => ErrorKind::NotARepository,
            RepoError::Git(_) => ErrorKind::Git,
            RepoError::Bare(_) => ErrorKind::Bare,
            RepoError::PathNotChanged(_) => ErrorKind::PathNotChanged,
            RepoError::InvalidPath(_) => ErrorKind::InvalidPath,
            RepoError::Conflicted(_) => ErrorKind::Conflicted,
            RepoError::EmptyMessage => ErrorKind::EmptyMessage,
            RepoError::HunkUnavailable(_) => ErrorKind::HunkUnavailable,
            RepoError::IntentToAdd(_) => ErrorKind::IntentToAdd,
            RepoError::InvalidRefName { .. } => ErrorKind::InvalidRefName,
            RepoError::RefExists(_) => ErrorKind::RefExists,
            RepoError::RefNotFound(_) => ErrorKind::RefNotFound,
            RepoError::BranchCheckedOut(_) => ErrorKind::BranchCheckedOut,
            RepoError::OperationInProgress(_) => ErrorKind::OperationInProgress,
            RepoError::NothingToStash => ErrorKind::NothingToStash,
            RepoError::NotMerging => ErrorKind::NotMerging,
            RepoError::NotRebasing => ErrorKind::NotRebasing,
            RepoError::NoUpstream(_) => ErrorKind::NoUpstream,
            RepoError::NoRemote(_) => ErrorKind::NoRemote,
            RepoError::InvalidUrl { .. } => ErrorKind::InvalidUrl,
            RepoError::DestinationNotEmpty(_) => ErrorKind::DestinationNotEmpty,
            RepoError::InvalidIdentity { .. } => ErrorKind::InvalidIdentity,
            RepoError::AlreadyRepository(_) => ErrorKind::AlreadyRepository,
            RepoError::NotConflicted(_) => ErrorKind::NotConflicted,
            RepoError::ConflictsRemain => ErrorKind::ConflictsRemain,
            RepoError::UnstagedChanges => ErrorKind::UnstagedChanges,
            RepoError::ConflictChanged(_) => ErrorKind::ConflictChanged,
            RepoError::ConflictUnsupported(_) => ErrorKind::ConflictUnsupported,
            RepoError::MergetoolUnavailable(_) => ErrorKind::MergetoolUnavailable,
            RepoError::InvalidEditorCommand(_) => ErrorKind::InvalidEditorCommand,
            RepoError::EditorFailed(_) => ErrorKind::EditorFailed,
            RepoError::OpenFailed(_) => ErrorKind::OpenFailed,
        }
    }
}

/// Serializes as `{ kind, message }`.
impl Serialize for RepoError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serialize_error(serializer, self.kind(), &self.to_string())
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export)]
pub enum HeadState {
    Branch {
        name: String,
        target: Option<String>,
    },
    Detached {
        target: String,
    },
    Unborn {
        name: String,
    },
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepoSummary {
    pub id: RepoId,
    pub name: String,
    pub path: String,
    pub is_bare: bool,
    pub head: HeadState,
}

pub struct Repo {
    inner: gix::ThreadSafeRepository,
    root: PathBuf,
}

/// Opens the repository containing `path`, discovering upward.
pub fn open(path: &Path) -> Result<Repo, RepoError> {
    let inner = gix::ThreadSafeRepository::discover(path).map_err(|e| {
        if e.is_not_found() {
            RepoError::NotARepository(path.display().to_string())
        } else {
            RepoError::Git(e.to_string())
        }
    })?;
    let local = inner.to_thread_local();
    let root = local
        .workdir()
        .unwrap_or_else(|| local.git_dir())
        .to_path_buf();
    let root = std::fs::canonicalize(&root).map_err(|e| RepoError::Git(e.to_string()))?;
    Ok(Repo { inner, root })
}

impl Repo {
    pub fn id(&self) -> RepoId {
        self.root.to_string_lossy().into_owned()
    }

    /// Thread-local gix handle for read operations.
    pub fn gix(&self) -> gix::Repository {
        self.inner.to_thread_local()
    }

    pub fn summary(&self) -> Result<RepoSummary, RepoError> {
        let repo = self.gix();
        let name = self
            .root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| self.id());
        Ok(RepoSummary {
            id: self.id(),
            name,
            path: self.id(),
            is_bare: repo.is_bare(),
            head: head_state(&repo)?,
        })
    }

    pub fn refs(&self) -> Result<RefsSnapshot, RepoError> {
        refs::read(&self.gix())
    }
}

pub(crate) fn head_state(repo: &gix::Repository) -> Result<HeadState, RepoError> {
    let git = |e: &dyn std::fmt::Display| RepoError::Git(e.to_string());
    let mut head = repo.head().map_err(|e| git(&e))?;
    let name = head.referent_name().map(|n| n.shorten().to_string());
    if head.is_unborn() {
        return Ok(HeadState::Unborn {
            name: name.unwrap_or_default(),
        });
    }
    let target = head
        .try_peel_to_id()
        .map_err(|e| git(&e))?
        .map(|id| id.to_string());
    Ok(match (name, target) {
        (Some(name), target) => HeadState::Branch { name, target },
        (None, Some(target)) => HeadState::Detached { target },
        (None, None) => return Err(RepoError::Git("HEAD has no target".into())),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_error_serializes_kind_and_message() {
        let v = serde_json::to_value(RepoError::NotARepository("/x".into())).unwrap();
        assert_eq!(v["kind"], "notARepository");
        assert!(v["message"].as_str().unwrap().contains("/x"));
    }

    #[test]
    fn repo_git_error_is_git_on_the_wire() {
        let e = RepoError::Git("bad object".into());
        assert_eq!(e.kind(), ErrorKind::Git);
        let v = serde_json::to_value(e).unwrap();
        assert_eq!(v["kind"], "git");
        assert!(v["message"].as_str().unwrap().contains("bad object"));
    }
}
