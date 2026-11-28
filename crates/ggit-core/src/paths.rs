//! Validation of UI-supplied repo-relative paths.

use crate::repo::RepoError;
use std::path::{Component, Path, PathBuf};

fn invalid(rel: &str, why: &str) -> RepoError {
    RepoError::InvalidPath(format!("{rel:?}: {why}"))
}

/// Resolves a UI-supplied repo-relative path to an absolute working-tree path.
///
/// Lexical rules: non-empty, relative, no NUL, and every component is `Normal`
/// (so `..`, `.`, absolute paths and Windows prefixes are rejected). Every *parent*
/// component must then exist as a real directory (checked with `symlink_metadata`):
/// a symlinked or non-directory parent is rejected, so the result can never reach
/// outside `root` through a link. The final component is not inspected and may be a
/// symlink or missing. All rejections are `RepoError::InvalidPath`.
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
