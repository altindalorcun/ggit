//! Staged, unstaged and untracked file diffs (reads via gitoxide and `std::fs`).

use super::{git_err, FileDiff, MAX_DIFF_BYTES};
use crate::paths::resolve_worktree_path;
use crate::repo::{Repo, RepoError};
use serde::Deserialize;
use std::path::Path;
use ts_rs::TS;

/// Which pair of sides a working-copy diff compares.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum DiffSide {
    /// HEAD (or the empty tree when HEAD is unborn or lacks the path) -> index.
    Staged,
    /// Index -> working-tree file.
    Unstaged,
    /// Nothing -> working-tree file.
    Untracked,
}

/// The git mode of a blob side, as written in patch headers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BlobMode {
    Regular,
    Executable,
    Symlink,
}

impl BlobMode {
    pub(crate) fn octal(self) -> &'static str {
        match self {
            BlobMode::Regular => "100644",
            BlobMode::Executable => "100755",
            BlobMode::Symlink => "120000",
        }
    }
}

/// One side's content: a size-checked blob with its mode, a gitlink, or nothing.
pub(crate) enum Side {
    Absent,
    Gitlink,
    TooLarge,
    Bytes(Vec<u8>, BlobMode),
}

fn blob_side(
    g: &gix::Repository,
    id: gix::ObjectId,
    mode: Option<BlobMode>,
) -> Result<Side, RepoError> {
    let Some(mode) = mode else {
        return Ok(Side::Gitlink);
    };
    if g.find_header(id).map_err(|e| git_err(&e))?.size() > MAX_DIFF_BYTES {
        return Ok(Side::TooLarge);
    }
    Ok(Side::Bytes(
        g.find_object(id).map_err(|e| git_err(&e))?.detach().data,
        mode,
    ))
}

/// Whether `index` holds unmerged (stage 1-3) entries for `path`.
pub(crate) fn has_conflict_stages(index: &gix::index::State, path: &str) -> bool {
    use gix::index::entry::Stage;
    [Stage::Base, Stage::Ours, Stage::Theirs]
        .into_iter()
        .any(|st| index.entry_by_path_and_stage(path.into(), st).is_some())
}

fn is_conflicted(g: &gix::Repository, path: &str) -> Result<bool, RepoError> {
    let index = g.index_or_empty().map_err(|e| git_err(&e))?;
    Ok(has_conflict_stages(&index, path))
}

fn head_side(g: &gix::Repository, path: &str) -> Result<Side, RepoError> {
    if g.head().map_err(|e| git_err(&e))?.is_unborn() {
        return Ok(Side::Absent);
    }
    let tree = g
        .head_commit()
        .map_err(|e| git_err(&e))?
        .tree()
        .map_err(|e| git_err(&e))?;
    match tree
        .lookup_entry_by_path(Path::new(path))
        .map_err(|e| git_err(&e))?
    {
        Some(e) if !e.mode().is_tree() => {
            let m = e.mode();
            let mode = if m.is_commit() {
                None
            } else if m.is_link() {
                Some(BlobMode::Symlink)
            } else if m.is_executable() {
                Some(BlobMode::Executable)
            } else {
                Some(BlobMode::Regular)
            };
            blob_side(g, e.object_id(), mode)
        }
        _ => Ok(Side::Absent),
    }
}

fn index_side(g: &gix::Repository, path: &str) -> Result<Side, RepoError> {
    use gix::index::entry::Mode;
    let index = g.index_or_empty().map_err(|e| git_err(&e))?;
    match index.entry_by_path(path.into()) {
        Some(e) => {
            let mode = match e.mode {
                Mode::COMMIT => None,
                Mode::SYMLINK => Some(BlobMode::Symlink),
                Mode::FILE_EXECUTABLE => Some(BlobMode::Executable),
                _ => Some(BlobMode::Regular),
            };
            blob_side(g, e.id, mode)
        }
        None => Ok(Side::Absent),
    }
}

/// Whether git records the executable bit (`core.fileMode`, default on).
fn trusts_exec_bit(g: &gix::Repository) -> bool {
    cfg!(unix) && g.config_snapshot().boolean("core.fileMode").unwrap_or(true)
}

/// The working-tree file at `path`: a symlink reads as its target text (like git),
/// a missing file as `Absent`. Size is checked from metadata before reading.
fn worktree_side(root: &Path, path: &str, exec_bit: bool) -> Result<Side, RepoError> {
    let full = resolve_worktree_path(root, path)?;
    let meta = match std::fs::symlink_metadata(&full) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Side::Absent),
        Err(e) => return Err(git_err(&e)),
    };
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(&full).map_err(|e| git_err(&e))?;
        #[cfg(unix)]
        let bytes = std::os::unix::ffi::OsStrExt::as_bytes(target.as_os_str()).to_vec();
        #[cfg(not(unix))]
        let bytes = target.to_string_lossy().into_owned().into_bytes();
        return Ok(Side::Bytes(bytes, BlobMode::Symlink));
    }
    if meta.is_dir() {
        // A nested repository (untracked submodule) counts as a gitlink.
        if full.join(".git").exists() {
            return Ok(Side::Gitlink);
        }
        return Err(RepoError::Git(format!("{path} is a directory")));
    }
    if !meta.is_file() {
        return Err(RepoError::Git(format!("{path} is not a regular file")));
    }
    if meta.len() > MAX_DIFF_BYTES {
        return Ok(Side::TooLarge);
    }
    #[cfg(unix)]
    let executable =
        exec_bit && std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o111 != 0;
    #[cfg(not(unix))]
    let executable = {
        let _ = exec_bit; // the executable bit is not recorded on this platform
        false
    };
    let mode = if executable {
        BlobMode::Executable
    } else {
        BlobMode::Regular
    };
    Ok(Side::Bytes(
        std::fs::read(&full).map_err(|e| git_err(&e))?,
        mode,
    ))
}

/// The old and new side of `path` for `side`, after the same validation as
/// [`worktree_diff`] (bare repo, invalid path, conflict, path absent on its sides).
pub(crate) fn sides(repo: &Repo, path: &str, side: DiffSide) -> Result<(Side, Side), RepoError> {
    let g = repo.gix();
    if g.is_bare() {
        return Err(RepoError::Bare(repo.id()));
    }
    let root = repo.id();
    let root = Path::new(&root);
    resolve_worktree_path(root, path)?;
    if side != DiffSide::Untracked && is_conflicted(&g, path)? {
        return Err(RepoError::Conflicted(path.to_string()));
    }
    let exec_bit = trusts_exec_bit(&g);
    let (old, new) = match side {
        DiffSide::Staged => (head_side(&g, path)?, index_side(&g, path)?),
        DiffSide::Unstaged => {
            let old = index_side(&g, path)?;
            // A gitlink in the index is never read from the working tree.
            let new = if matches!(old, Side::Gitlink) {
                Side::Absent
            } else {
                worktree_side(root, path, exec_bit)?
            };
            (old, new)
        }
        DiffSide::Untracked => (Side::Absent, worktree_side(root, path, exec_bit)?),
    };
    // An unstaged diff needs an index entry, an untracked one a file.
    let missing = match side {
        DiffSide::Staged => matches!((&old, &new), (Side::Absent, Side::Absent)),
        DiffSide::Unstaged => matches!(old, Side::Absent),
        DiffSide::Untracked => matches!(new, Side::Absent),
    };
    if missing {
        return Err(RepoError::PathNotChanged(path.to_string()));
    }
    Ok((old, new))
}

/// Diff of one file's working-copy state, with the same shape and limits as a commit
/// file diff (8 MiB, 1.5 s, 5,000 lines, binary sniff, intra-line highlights).
///
/// `path` is repo-relative. Content is compared as **raw bytes**: no filters,
/// autocrlf or textconv are applied, so the sides match what `git apply` sees in the
/// index. A symlink in the working tree diffs as its target path; a gitlink
/// (submodule) yields `submodule: true` and no hunks. A file deleted in the working
/// tree diffs as all lines deleted. A path with no content on either side fails with
/// `RepoError::PathNotChanged`, one with unmerged index stages with
/// `RepoError::Conflicted`, and one that is not a plain repo-relative path (or has a
/// symlinked parent directory) with `RepoError::InvalidPath`.
pub fn worktree_diff(repo: &Repo, path: &str, side: DiffSide) -> Result<FileDiff, RepoError> {
    let (old, new) = sides(repo, path, side)?;
    let path = path.to_string();
    match (old, new) {
        (Side::Gitlink, _) | (_, Side::Gitlink) => Ok(FileDiff {
            submodule: true,
            ..FileDiff::empty(path)
        }),
        (Side::TooLarge, _) | (_, Side::TooLarge) => Ok(FileDiff {
            too_large: true,
            ..FileDiff::empty(path)
        }),
        (o, n) => {
            let bytes = |s: Side| match s {
                Side::Bytes(b, _) => b,
                _ => Vec::new(),
            };
            Ok(FileDiff::from_bytes(path, &bytes(o), &bytes(n)))
        }
    }
}
