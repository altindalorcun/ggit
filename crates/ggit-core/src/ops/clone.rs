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

/// Where a clone goes, for the caller's cleanup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloneDest {
    pub path: PathBuf,
    /// The directory did not exist before the clone, so the caller may remove it after
    /// a cancelled or failed clone. `false` for an existing empty directory, whose
    /// contents only may be removed.
    pub created_by_us: bool,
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
    let created_by_us = match std::fs::symlink_metadata(dest) {
        Ok(meta) => {
            let empty_dir = meta.is_dir()
                && std::fs::read_dir(dest)
                    .map_err(|e| RepoError::InvalidPath(format!("{}: {e}", dest.display())))?
                    .next()
                    .is_none();
            if !empty_dir {
                return Err(RepoError::DestinationNotEmpty(format!(
                    "{} exists and is not an empty directory",
                    dest.display()
                )));
            }
            false
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if parent_must_exist && !dest.parent().is_some_and(Path::is_dir) {
                return Err(RepoError::InvalidPath(format!(
                    "{}: the parent folder does not exist",
                    dest.display()
                )));
            }
            true
        }
        Err(e) => return Err(RepoError::InvalidPath(format!("{}: {e}", dest.display()))),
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
