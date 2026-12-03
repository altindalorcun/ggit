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
    check_full_name(&format!("{prefix}{name}"))
}

/// `full` passes git's ref-name rules; rejections carry [`check_ref_name`]'s codes.
fn check_full_name(full: &str) -> Result<(), RepoError> {
    use gix::validate::reference::name::Error as E;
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

/// Validates a user-supplied remote name the way git does: `refs/remotes/<name>/x`
/// must be a valid ref name. A `/` inside (`team/alpha`) is allowed, at either end it
/// is not. Rejections carry [`check_ref_name`]'s reason codes.
pub fn check_remote_name(name: &str) -> Result<(), RepoError> {
    if name.is_empty() {
        return Err(invalid("empty"));
    }
    if name.starts_with('-') {
        return Err(invalid("leadingDash"));
    }
    if name.starts_with('/') {
        return Err(invalid("invalidSequence"));
    }
    if name.ends_with('/') {
        return Err(invalid("trailingSlashOrDot"));
    }
    if name.chars().any(|c| c.is_ascii_control()) {
        return Err(invalid("invalidCharacter"));
    }
    check_full_name(&format!("refs/remotes/{name}/x"))
}

fn git_err(e: impl std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// An existing branch (or tag) whose name `name` cannot coexist with, because git
/// stores refs as paths: `a` when `name` is `a/b`, or `a/b` when `name` is `a`. Returns
/// its short name; `None` when nothing clashes (`name` itself existing is not a clash).
pub fn ref_path_clash(repo: &Repo, kind: RefKind, name: &str) -> Result<Option<String>, RepoError> {
    ref_path_clash_except(repo, kind, name, None)
}

/// [`ref_path_clash`], not counting the ref named `except` (a rename's old name, which
/// git moves out of the way first).
pub(crate) fn ref_path_clash_except(
    repo: &Repo,
    kind: RefKind,
    name: &str,
    except: Option<&str>,
) -> Result<Option<String>, RepoError> {
    let git = repo.gix();
    let prefix = match kind {
        RefKind::Branch => "refs/heads/",
        RefKind::Tag => "refs/tags/",
    };
    let mut end = 0;
    while let Some(slash) = name[end..].find('/') {
        end += slash;
        let parent = &name[..end];
        if except != Some(parent)
            && git
                .try_find_reference(format!("{prefix}{parent}").as_str())
                .map_err(git_err)?
                .is_some()
        {
            return Ok(Some(parent.to_string()));
        }
        end += 1;
    }
    let below = format!("{prefix}{name}/");
    let platform = git.references().map_err(git_err)?;
    let child = platform
        .prefixed(below.as_bytes())
        .map_err(git_err)?
        .filter_map(Result::ok)
        .map(|r| r.name().as_bstr().to_string()[prefix.len()..].to_string())
        .find(|short| except != Some(short.as_str()));
    Ok(child)
}

#[cfg(any(test, feature = "testing"))]
thread_local! {
    static WALKS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Test seam: history walks [`count_exclusive`] started on this thread.
#[cfg(any(test, feature = "testing"))]
pub fn walks_on_this_thread() -> u64 {
    WALKS.with(std::cell::Cell::get)
}

/// Number of commits reachable from `tip` but not from any `hidden` id, capped at
/// [`COUNT_CAP`]. The cap bounds the result, not the work: gix walks the whole hidden
/// side first, so this can take seconds on a branch far from `hidden`.
pub(crate) fn count_exclusive(
    repo: &gix::Repository,
    tip: ObjectId,
    hidden: impl IntoIterator<Item = ObjectId>,
) -> Result<u32, RepoError> {
    #[cfg(any(test, feature = "testing"))]
    WALKS.with(|w| w.set(w.get() + 1));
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
