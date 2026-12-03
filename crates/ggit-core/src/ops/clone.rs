//! Clone and init: plans not bound to an open repository, plus the remote URL check.

use super::{invocation, OpKind, OpPlan};
use crate::cli::{network_args, GitInvocation};
use crate::repo::RepoError;
use std::path::{Component, Path, PathBuf};

/// Checks a user-supplied remote URL before it reaches git. Rejects an empty URL, a
/// leading `-` (it would parse as an option), the `ext::` transport in any case (it
/// runs a command), and ASCII control characters. Everything else is git's to judge:
/// `https://`, `http://`, `ssh://`, `git://`, `file://`, scp-like `user@host:path`
/// and local paths. The error never repeats the URL, which may hold a password.
pub fn check_url(url: &str) -> Result<(), RepoError> {
    let reason = if url.is_empty() {
        "empty"
    } else if url.starts_with('-') {
        "leadingDash"
    } else if url
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("ext::"))
    {
        "extTransport"
    } else if url.chars().any(|c| c.is_ascii_control()) {
        "controlCharacter"
    } else {
        return Ok(());
    };
    Err(RepoError::InvalidUrl {
        reason: reason.to_string(),
    })
}

/// Where a clone goes, and what the caller may clean up after a cancelled or failed
/// clone.
///
/// The destination can change between planning and running (a plan lives up to five
/// minutes), so the caller runs [`CloneDest::recheck`] right before spawning git, and
/// does not run the clone if it fails. Cleanup is allowed only when `created_by_us` is
/// true **and** `recheck` passed for this very run: then the directory is git's
/// creation and may be removed. Never clean up after a `destinationNotEmpty` failure
/// (from `recheck` or from git's "destination path already exists"): the directory is
/// someone else's. With `created_by_us` false, nothing is removed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloneDest {
    pub path: PathBuf,
    /// `path` did not exist when the plan was built.
    pub created_by_us: bool,
}

impl CloneDest {
    /// The destination is still as it was planned: absent when `created_by_us`, else
    /// an empty directory. Anything else is `destinationNotEmpty`; nothing is touched.
    pub fn recheck(&self) -> Result<(), RepoError> {
        let still = match dest_state(&self.path)? {
            DestState::Absent => self.created_by_us,
            DestState::EmptyDir => !self.created_by_us,
        };
        if still {
            Ok(())
        } else {
            Err(RepoError::DestinationNotEmpty(format!(
                "{} changed since the preview",
                self.path.display()
            )))
        }
    }
}

/// A clone destination git may use.
enum DestState {
    Absent,
    EmptyDir,
}

/// What is at `dest` now: absent or an empty directory, else `destinationNotEmpty`
/// (a file, a symlink, a non-empty directory). Unreadable is `invalidPath`.
fn dest_state(dest: &Path) -> Result<DestState, RepoError> {
    let unreadable = |e: std::io::Error| RepoError::InvalidPath(format!("{}: {e}", dest.display()));
    match std::fs::symlink_metadata(dest) {
        Ok(meta) => {
            let empty_dir = meta.is_dir()
                && std::fs::read_dir(dest)
                    .map_err(unreadable)?
                    .next()
                    .is_none();
            if empty_dir {
                Ok(DestState::EmptyDir)
            } else {
                Err(RepoError::DestinationNotEmpty(format!(
                    "{} exists and is not an empty directory",
                    dest.display()
                )))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(DestState::Absent),
        Err(e) => Err(unreadable(e)),
    }
}

/// `path` as an argument: absolute (clone and init run outside any repository, so a
/// relative path would depend on ggit's working directory) and UTF-8.
fn path_arg(path: &Path) -> Result<&str, RepoError> {
    let invalid = |why: &str| RepoError::InvalidPath(format!("{}: {why}", path.display()));
    if !path.is_absolute() {
        return Err(invalid("not an absolute path"));
    }
    path.to_str().ok_or_else(|| invalid("not valid UTF-8"))
}

fn is_git_dir_name(c: Component<'_>) -> bool {
    matches!(c, Component::Normal(name) if name.to_str().is_some_and(|n| n.eq_ignore_ascii_case(".git")))
}

/// `path` lies in (or is) a directory named `.git`, as typed or once the deepest
/// existing ancestor's symlinks are resolved.
fn inside_git_dir(path: &Path) -> bool {
    if path.components().any(is_git_dir_name) {
        return true;
    }
    path.ancestors()
        .find_map(|a| std::fs::canonicalize(a).ok())
        .is_some_and(|real| real.components().any(is_git_dir_name))
}

/// `git clone --progress -- <url> <dest>`.
///
/// `url` must pass [`check_url`]; `dest` must be absolute and either absent or an
/// empty directory, and not inside any repository's `.git` directory
/// (`destinationNotEmpty`). With `parent_must_exist`, an absent `dest` needs an
/// existing parent directory (`invalidPath`); otherwise git creates the missing
/// directories.
pub fn plan_clone(
    url: &str,
    dest: &Path,
    parent_must_exist: bool,
) -> Result<(OpPlan, CloneDest), RepoError> {
    check_url(url)?;
    let dest_arg = path_arg(dest)?;
    if inside_git_dir(dest) {
        return Err(RepoError::DestinationNotEmpty(format!(
            "{} is inside a repository's .git directory",
            dest.display()
        )));
    }
    let created_by_us = match dest_state(dest)? {
        DestState::EmptyDir => false,
        DestState::Absent => {
            if parent_must_exist && !dest.parent().is_some_and(Path::is_dir) {
                return Err(RepoError::InvalidPath(format!(
                    "{}: the parent folder does not exist",
                    dest.display()
                )));
            }
            true
        }
    };
    let plan = OpPlan::single(
        OpKind::Clone,
        GitInvocation {
            args: network_args(["clone", "--progress", "--", url, dest_arg]),
            stdin: None,
        },
    );
    Ok((
        plan,
        CloneDest {
            path: dest.to_path_buf(),
            created_by_us,
        },
    ))
}

/// `git init -- <dir>`; git picks the initial branch (`init.defaultBranch`) and
/// creates `dir` when it is missing. `dir` must be absolute; a directory that already
/// is a repository (a working tree with `.git`, or a bare repository) is
/// `alreadyRepository`.
pub fn plan_init(dir: &Path) -> Result<OpPlan, RepoError> {
    let dir_arg = path_arg(dir)?;
    let is_repo = dir.join(".git").symlink_metadata().is_ok() || gix::discover::is_git(dir).is_ok();
    if is_repo {
        return Err(RepoError::AlreadyRepository(dir.display().to_string()));
    }
    Ok(OpPlan::single(
        OpKind::Init,
        invocation(&["init", "--", dir_arg], None),
    ))
}
