//! Validation of UI-supplied repo-relative paths.

use crate::repo::RepoError;
use std::path::{Component, Path, PathBuf};

fn invalid(rel: &str, why: &str) -> RepoError {
    RepoError::InvalidPath(format!("{rel:?}: {why}"))
}

/// Whether a component names the git directory, including the spellings Windows
/// resolves to it: any ASCII case, and trailing dots or spaces (`.git.`, `.git `).
fn is_dot_git(name: &std::ffi::OsStr) -> bool {
    let name = name.to_string_lossy();
    let trimmed = name.trim_end_matches(['.', ' ']);
    trimmed.eq_ignore_ascii_case(".git") && name.len() >= 4
}

/// Resolves a UI-supplied repo-relative path to an absolute working-tree path.
///
/// Lexical rules: non-empty, relative, no NUL, and every component is `Normal`
/// (so `..`, `.`, absolute paths and Windows prefixes are rejected). Every *parent*
/// component that exists must then be a real directory (checked with
/// `symlink_metadata`): a symlinked or non-directory parent is rejected, so the result
/// can never reach outside `root` through a link. A missing parent ends the check (see
/// the caveats below). The final component is not inspected and may be a
/// symlink or missing. Any component equal to `.git` (ASCII case-insensitive, also
/// with trailing dots or spaces, at any depth) is rejected. All rejections are
/// `RepoError::InvalidPath`.
///
/// Preconditions and caveats:
/// - `root` must be the canonical working-tree root (e.g. `repo.id()` or the canonical
///   path from `repo::open`); it is not itself checked for symlinks.
/// - The check and the later use are not atomic (TOCTOU): a parent could be swapped for
///   a symlink in between. That is acceptable for a local app, but writers must not
///   create paths through components this function did not check.
/// - If a parent does not exist, the walk stops there and the remaining components are
///   not checked (they cannot be symlinks yet; the lexical rules still apply to them).
pub fn resolve_worktree_path(root: &Path, rel: &str) -> Result<PathBuf, RepoError> {
    if rel.is_empty() {
        return Err(invalid(rel, "empty"));
    }
    if rel.contains('\0') {
        return Err(invalid(rel, "contains NUL"));
    }
    let comps: Vec<Component> = Path::new(rel).components().collect();
    if !comps.iter().all(|c| matches!(c, Component::Normal(_))) {
        return Err(invalid(rel, "must be a plain relative path"));
    }
    if comps.iter().any(|c| is_dot_git(c.as_os_str())) {
        return Err(invalid(rel, "refers to the .git directory"));
    }
    let mut cur = root.to_path_buf();
    for (i, c) in comps.iter().enumerate() {
        cur.push(c);
        if i + 1 == comps.len() {
            break;
        }
        match std::fs::symlink_metadata(&cur) {
            Ok(m) if m.is_dir() => {}
            Ok(m) if m.file_type().is_symlink() => return Err(invalid(rel, "parent is a symlink")),
            Ok(_) => return Err(invalid(rel, "parent is not a directory")),
            // A missing parent means the path simply does not exist.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(invalid(rel, &e.to_string())),
        }
    }
    Ok(root.join(rel))
}
