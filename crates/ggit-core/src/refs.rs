//! Ref-name validation and reachability counts shared by branch, tag and stash operations.

use crate::repo::{Repo, RepoError};
use gix::ObjectId;
use std::collections::HashSet;

/// Counts stop here; a capped value means "at least this many".
pub const COUNT_CAP: u32 = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefKind {
    Branch,
    Tag,
}

fn invalid(reason: &str) -> RepoError {
    RepoError::InvalidRefName {
        reason: reason.to_string(),
    }
}

/// Validates a user-supplied branch or tag name. Rejections carry a stable reason code:
/// `empty`, `leadingDash`, `reserved`, `invalidSequence`, `invalidCharacter`,
/// `trailingSlashOrDot`, `lockSuffix`.
pub fn check_ref_name(kind: RefKind, name: &str) -> Result<(), RepoError> {
    use gix::validate::reference::name::Error as E;
    if name.is_empty() {
        return Err(invalid("empty"));
    }
    if name.starts_with('-') {
        return Err(invalid("leadingDash"));
    }
    if name == "HEAD" {
        return Err(invalid("reserved"));
    }
    if name.ends_with('/') {
        return Err(invalid("trailingSlashOrDot"));
    }
    if name.chars().any(|c| c.is_ascii_control()) {
        return Err(invalid("invalidCharacter"));
    }
    let prefix = match kind {
        RefKind::Branch => "refs/heads/",
        RefKind::Tag => "refs/tags/",
    };
    let full = format!("{prefix}{name}");
    match gix::validate::reference::name_partial(full.as_bytes().into()) {
        Ok(_) => Ok(()),
        Err(e) => Err(invalid(match e {
            E::Empty => "empty",
            E::Reserved { .. } | E::SomeLowercase => "reserved",
            E::LockFileSuffix => "lockSuffix",
            E::EndsWithDot | E::EndsWithSlash => "trailingSlashOrDot",
            E::InvalidByte { .. } | E::Asterisk => "invalidCharacter",
            _ => "invalidSequence",
        })),
    }
}

fn git_err(e: impl std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// Number of commits reachable from `tip` but not from any `hidden` id, capped at
/// [`COUNT_CAP`].
pub(crate) fn count_exclusive(
    repo: &gix::Repository,
    tip: ObjectId,
    hidden: impl IntoIterator<Item = ObjectId>,
) -> Result<u32, RepoError> {
    let walk = repo
        .rev_walk([tip])
        .with_hidden(hidden)
        .all()
        .map_err(git_err)?;
    let mut n = 0u32;
    for info in walk {
        info.map_err(git_err)?;
        n += 1;
        if n >= COUNT_CAP {
            break;
        }
    }
    Ok(n)
}

/// Counts commits reachable from `tip` that no other ref reaches: local branches,
/// remote-tracking branches and tags (except `exclude_ref`, a full ref name such as the
/// branch being measured), plus HEAD unless HEAD is the tip being measured. Capped at
/// 10,000.
pub fn unique_commit_count(
    repo: &Repo,
    tip: ObjectId,
    exclude_ref: Option<&str>,
) -> Result<u32, RepoError> {
    unique_commit_count_keeping(repo, tip, exclude_ref, None)
}

/// Like [`unique_commit_count`], but commits reachable from `keep` (a commit HEAD is
/// about to move to) are not counted either.
pub(crate) fn unique_commit_count_keeping(
    repo: &Repo,
    tip: ObjectId,
    exclude_ref: Option<&str>,
    keep: Option<ObjectId>,
) -> Result<u32, RepoError> {
    let repo = repo.gix();
    let mut hidden: HashSet<ObjectId> = HashSet::new();
    hidden.extend(keep);
    let platform = repo.references().map_err(git_err)?;
    let iters = [
        platform.local_branches().map_err(git_err)?,
        platform.remote_branches().map_err(git_err)?,
        platform.tags().map_err(git_err)?,
    ];
    for iter in iters {
        for r in iter {
            let Ok(mut r) = r else { continue };
            if exclude_ref.is_some_and(|ex| r.name().as_bstr() == ex) {
                continue;
            }
            if let Ok(id) = r.peel_to_id() {
                hidden.insert(id.detach());
            }
        }
    }
    // HEAD protects commits, except when it is the branch being measured (a symref to
    // `exclude_ref`) or is the tip being measured with no branch given. A detached HEAD
    // on a branch's tip still protects it. An unborn HEAD has no id and hides nothing.
    let head_is_excluded = match (repo.head_name().ok().flatten(), exclude_ref) {
        (Some(name), Some(ex)) => name.as_bstr() == ex,
        _ => false,
    };
    if !head_is_excluded {
        if let Ok(head) = repo.head_id() {
            if exclude_ref.is_some() || head.detach() != tip {
                hidden.insert(head.detach());
            }
        }
    }
    count_exclusive(&repo, tip, hidden)
}
