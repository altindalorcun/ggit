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

/// How the new side of [`Sides`] relates to the working-tree file it was read from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Conversion {
    /// No working-tree file is involved, or git stores the file's bytes unchanged.
    Identity,
    /// The new side holds git's form of the file (line endings, `ident`, encoding),
    /// which differs from `raw`, the bytes on disk.
    Converted { raw: Vec<u8> },
    /// The git form could not be computed (an external filter driver, a failed
    /// conversion); the new side holds the raw file bytes.
    Unavailable(String),
}

/// The two sides of a working-copy diff; a working-tree side is in git form when
/// possible (see `conversion`).
pub(crate) struct Sides {
    pub old: Side,
    pub new: Side,
    pub conversion: Conversion,
}

/// The external filter driver (one with a `clean`, `smudge` or `process` command)
/// that `path`'s `filter` attribute selects, if any. Nothing is run.
fn filter_driver(
    g: &gix::Repository,
    index: &gix::index::State,
    path: &str,
) -> Result<Option<gix::filter::plumbing::Driver>, String> {
    use gix::attrs::StateRef;
    use gix::worktree::stack::state::attributes::Source;
    let s = |e: &dyn std::fmt::Display| e.to_string();
    let drivers: Vec<_> = gix::filter::Pipeline::options(g)
        .map_err(|e| s(&e))?
        .drivers
        .into_iter()
        .filter(|d| d.clean.is_some() || d.smudge.is_some() || d.process.is_some())
        .collect();
    if drivers.is_empty() {
        return Ok(None);
    }
    let mut stack = g
        .attributes_only(index, Source::WorktreeThenIdMapping)
        .map_err(|e| s(&e))?;
    let mut attrs = stack.selected_attribute_matches(["filter"]);
    stack
        .at_path(path, None)
        .map_err(|e| s(&e))?
        .matching_attributes(&mut attrs);
    for m in attrs.iter_selected() {
        if let StateRef::Value(name) = m.assignment.state {
            if let Some(d) = drivers.iter().find(|d| d.name == name.as_bstr()) {
                return Ok(Some(d.clone()));
            }
        }
    }
    Ok(None)
}

/// What `git add` would store for the working-tree `raw` bytes of `path`: line-ending
/// (`core.autocrlf`, `text`/`eol`), `ident` and `working-tree-encoding` conversion
/// through gix's filter pipeline. External `filter.<name>.clean`/`process` drivers are
/// never run here; a path that needs one is an error.
pub(crate) fn to_git_form(g: &gix::Repository, path: &str, raw: &[u8]) -> Result<Vec<u8>, String> {
    use gix::filter::plumbing::pipeline::convert::ToGitOutcome;
    let s = |e: &dyn std::fmt::Display| e.to_string();
    let (mut pipeline, index) = g.filter_pipeline(None).map_err(|e| s(&e))?;
    if let Some(d) = filter_driver(g, &index, path)? {
        if d.clean.is_some() || d.process.is_some() {
            return Err(format!("{path} uses the external filter driver {}", d.name));
        }
    }
    let converted = match pipeline
        .convert_to_git(raw, Path::new(path), &index)
        .map_err(|e| s(&e))?
    {
        ToGitOutcome::Unchanged(_) => Ok(raw.to_vec()),
        ToGitOutcome::Buffer(b) => Ok(b.to_vec()),
        ToGitOutcome::Process(_) => Err(format!("{path} needs an external filter driver")),
    };
    converted
}

/// Checks that git would write `git_form` back to the working tree as exactly `raw`
/// (`convert_to_worktree(git_form) == raw`). `git apply` on the working tree reads a
/// file through the to-git conversion and writes it back through the to-worktree one,
/// so without this round trip a one-hunk discard would rewrite other lines too (an
/// LF file under `autocrlf=true`, an unexpanded `$Id$`, mixed line endings). A path
/// with any external filter driver (`clean`, `smudge` or `process`) fails; drivers are
/// never run.
pub(crate) fn check_round_trip(
    repo: &Repo,
    path: &str,
    raw: &[u8],
    git_form: &[u8],
) -> Result<(), String> {
    use gix::filter::plumbing::pipeline::convert::{to_worktree, ToWorktreeOutcome};
    let g = repo.gix();
    let s = |e: &dyn std::fmt::Display| e.to_string();
    let (mut pipeline, index) = g.filter_pipeline(None).map_err(|e| s(&e))?;
    if let Some(d) = filter_driver(&g, &index, path)? {
        return Err(format!("{path} uses the external filter driver {}", d.name));
    }
    let options = to_worktree::Options {
        unknown_encoding: to_worktree::UnknownEncoding::Fail,
        ..Default::default()
    };
    let rela = gix::bstr::BStr::new(path.as_bytes());
    let written = match pipeline
        .convert_to_worktree(git_form, rela, options)
        .map_err(|e| s(&e))?
    {
        ToWorktreeOutcome::Unchanged(b) | ToWorktreeOutcome::Buffer(b) => b.to_vec(),
        ToWorktreeOutcome::Process(_) => {
            return Err(format!("{path} needs an external filter driver"));
        }
    };
    if written == raw {
        Ok(())
    } else {
        Err(format!(
            "git would rewrite other lines of {path} (line endings or keyword expansion)"
        ))
    }
}

/// Replaces a regular working-tree file's bytes with their git form.
fn convert_worktree_side(g: &gix::Repository, path: &str, side: Side) -> (Side, Conversion) {
    match side {
        // Symlinks are stored as their target text, never filtered.
        Side::Bytes(raw, mode) if mode != BlobMode::Symlink => match to_git_form(g, path, &raw) {
            Ok(converted) if converted == raw => (Side::Bytes(raw, mode), Conversion::Identity),
            Ok(converted) => (Side::Bytes(converted, mode), Conversion::Converted { raw }),
            Err(why) => (Side::Bytes(raw, mode), Conversion::Unavailable(why)),
        },
        other => (other, Conversion::Identity),
    }
}

/// The old and new side of `path` for `side`, after the same validation as
/// [`worktree_diff`] (bare repo, invalid path, conflict, path absent on its sides).
pub(crate) fn sides(repo: &Repo, path: &str, side: DiffSide) -> Result<Sides, RepoError> {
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
    let (new, conversion) = match side {
        DiffSide::Staged => (new, Conversion::Identity),
        DiffSide::Unstaged | DiffSide::Untracked => convert_worktree_side(&g, path, new),
    };
    Ok(Sides {
        old,
        new,
        conversion,
    })
}

/// Diff of one file's working-copy state, with the same shape and limits as a commit
/// file diff (8 MiB, 1.5 s, 5,000 lines, binary sniff, intra-line highlights).
///
/// `path` is repo-relative. Content is compared as git stores it: index and HEAD
/// blobs as they are, and a working-tree file converted to its git form (autocrlf,
/// `text`/`eol`, `ident`, `working-tree-encoding`), like `git diff`. When that is not
/// possible (an external filter driver, which is never run here, or a failed
/// conversion) the raw file bytes are diffed. No textconv is applied. A symlink in the working tree diffs as its target path; a gitlink
/// (submodule) yields `submodule: true` and no hunks. A file deleted in the working
/// tree diffs as all lines deleted. A path with no content on either side fails with
/// `RepoError::PathNotChanged`, one with unmerged index stages with
/// `RepoError::Conflicted`, and one that is not a plain repo-relative path (or has a
/// symlinked parent directory) with `RepoError::InvalidPath`.
pub fn worktree_diff(repo: &Repo, path: &str, side: DiffSide) -> Result<FileDiff, RepoError> {
    // A conversion failure falls back to the raw bytes, still a faithful view of the file.
    let Sides { old, new, .. } = sides(repo, path, side)?;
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
