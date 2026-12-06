//! Conflict read model: a conflicted path's index stages, its kind and the marker
//! regions of its working-tree file, and the labels of the operation that stopped on
//! the conflict. Reads only (gitoxide and `std::fs`); nothing here runs git.

mod markers;

pub(crate) use markers::parse_markers;

use crate::diff::worktree::{check_round_trip, to_git_form};
use crate::diff::MAX_DIFF_BYTES;
use crate::paths::resolve_worktree_path;
use crate::repo::{operation, Repo, RepoError, RepoOperation};
use gix::bstr::ByteSlice;
use serde::Serialize;
use std::io::Read;
use std::path::Path;
use ts_rs::TS;

/// Which sides have the path, from the index stages present (git status' `UU`, `AA`, ...).
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ConflictKind {
    /// Stages 1, 2 and 3 (`UU`).
    BothModified,
    /// Stages 2 and 3 (`AA`).
    BothAdded,
    /// Stages 1 and 3 (`DU`).
    DeletedByUs,
    /// Stages 1 and 2 (`UD`).
    DeletedByThem,
    /// Stage 2 only (`AU`).
    AddedByUs,
    /// Stage 3 only (`UA`).
    AddedByThem,
    /// Stage 1 only (`DD`).
    BothDeleted,
}

/// One index stage of a conflicted path.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StageInfo {
    pub oid: String,
    /// git's octal mode value, e.g. `0o100644` (a number in TS).
    pub mode: u32,
}

/// The line endings of a whole file.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum Eol {
    Lf,
    Crlf,
    /// Both `\n` and `\r\n` line endings.
    Mixed,
    /// No line break in the file.
    None,
}

/// A run of a conflicted file. Every text keeps each line's own ending (`\r\n`, `\n`,
/// or none at the end of the file): the `Common` texts plus one side of each
/// `Conflict` rebuild that side's file byte for byte.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export)]
pub enum Region {
    Common {
        text: String,
    },
    Conflict {
        ours: String,
        /// The common ancestor's text (diff3/zdiff3 conflict style only).
        base: Option<String>,
        theirs: String,
        /// The rest of the `<<<<<<<` line, e.g. `HEAD`.
        ours_label: String,
        /// The rest of the `>>>>>>>` line, e.g. `feat`.
        theirs_label: String,
    },
}

/// Why a conflicted file gets no text view (whole-file actions only).
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TextUnavailable {
    /// The working-tree file is missing.
    Absent,
    /// The file contains a NUL byte.
    Binary,
    /// The file is over 8 MiB.
    TooLarge,
    /// The file is not valid UTF-8.
    NotUtf8,
    /// A stage or the working-tree file is a symlink.
    Symlink,
    /// A stage is a gitlink.
    Submodule,
    /// git would not write the file back byte for byte (an external filter driver,
    /// mixed line endings under conversion, ...).
    Conversion,
    /// The file has no conflict markers (resolved by hand, or a modify/delete conflict).
    NoMarkers,
    /// The markers are unclosed, nested or out of order.
    Malformed,
}

/// A conflicted file's working-tree text.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export)]
pub enum ConflictText {
    Regions {
        eol: Eol,
        regions: Vec<Region>,
        /// The path's `conflict-marker-size` (7 unless its attributes set another).
        marker_size: u32,
        /// The file ends inside a conflict and the ours stage has no final newline: git
        /// added one to ours' text between the markers, so a result that ends with ours'
        /// text drops one trailing line break (and then equals that stage byte for byte).
        ours_no_final_newline: bool,
        /// The same for theirs.
        theirs_no_final_newline: bool,
    },
    Unavailable {
        reason: TextUnavailable,
    },
}

/// A path with unmerged index stages.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ConflictFile {
    pub path: String,
    pub kind: ConflictKind,
    pub base: Option<StageInfo>,
    pub ours: Option<StageInfo>,
    pub theirs: Option<StageInfo>,
    /// Git blob id of the raw working-tree bytes (None: absent). The UI echoes it back as `expected`.
    pub worktree_oid: Option<String>,
    pub text: ConflictText,
    /// Lines of the working-tree file that are conflict markers of the path's marker size
    /// (`<<<<<<<`, `|||||||`, `=======`, `>>>>>>>`), in a conflict block or stray; 0 when
    /// the text was not inspected (absent, binary, over 8 MiB, not UTF-8, a symlink or a
    /// submodule).
    pub marker_count: u32,
}

/// A side of the operation, for the conflict header.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SideLabel {
    /// A branch short name, or a short commit id.
    pub name: String,
    /// The commit's subject.
    pub summary: Option<String>,
}

/// The operation that stopped on conflicts, and its two sides.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct OperationState {
    pub operation: RepoOperation,
    pub ours: Option<SideLabel>,
    pub theirs: Option<SideLabel>,
    /// MERGE_MSG while merging, comment lines removed, trimmed; else None.
    pub merge_message: Option<String>,
}

/// `conflict-marker-size` when the path sets none (or an invalid one).
const DEFAULT_MARKER_SIZE: usize = 7;

fn git_err(e: impl std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// The working-tree side of a conflicted path.
enum Worktree {
    /// Missing (or a directory, which holds no file text).
    Absent,
    Symlink,
    TooLarge,
    Bytes(Vec<u8>),
}

/// The git blob id of `len` bytes read from `data`.
fn blob_id(g: &gix::Repository, len: u64, data: &mut dyn Read) -> Result<String, RepoError> {
    let mut hasher = gix::hash::hasher(g.object_hash());
    hasher.update(&gix::objs::encode::loose_header(
        gix::object::Kind::Blob,
        len,
    ));
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = data.read(&mut buf).map_err(git_err)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        hasher.update(&buf[..n]);
    }
    if total != len {
        return Err(RepoError::Git("file changed while it was read".into()));
    }
    Ok(hasher.try_finalize().map_err(git_err)?.to_string())
}

/// The git blob id of `bytes`.
pub(crate) fn bytes_oid(g: &gix::Repository, bytes: &[u8]) -> Result<String, RepoError> {
    blob_id(g, bytes.len() as u64, &mut &bytes[..])
}

/// Reads the working-tree file at `full`: its kind, and its blob id when it is a file or
/// a symlink (a symlink hashes as its target, like git stores it).
fn read_worktree(
    g: &gix::Repository,
    full: &Path,
    path: &str,
) -> Result<(Worktree, Option<String>), RepoError> {
    let meta = match std::fs::symlink_metadata(full) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Worktree::Absent, None)),
        Err(e) => return Err(git_err(e)),
    };
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(full).map_err(git_err)?;
        #[cfg(unix)]
        let bytes = std::os::unix::ffi::OsStrExt::as_bytes(target.as_os_str()).to_vec();
        #[cfg(not(unix))]
        let bytes = target.to_string_lossy().into_owned().into_bytes();
        let oid = blob_id(g, bytes.len() as u64, &mut bytes.as_slice())?;
        return Ok((Worktree::Symlink, Some(oid)));
    }
    if meta.is_dir() {
        return Ok((Worktree::Absent, None));
    }
    if !meta.is_file() {
        return Err(RepoError::Git(format!("{path} is not a regular file")));
    }
    if meta.len() > MAX_DIFF_BYTES {
        let mut file = std::fs::File::open(full).map_err(git_err)?;
        let oid = blob_id(g, meta.len(), &mut file)?;
        return Ok((Worktree::TooLarge, Some(oid)));
    }
    let bytes = std::fs::read(full).map_err(git_err)?;
    let oid = blob_id(g, bytes.len() as u64, &mut bytes.as_slice())?;
    Ok((Worktree::Bytes(bytes), Some(oid)))
}

/// The `conflict-marker-size` attribute of `path` (default 7).
fn marker_size(
    g: &gix::Repository,
    index: &gix::index::State,
    path: &str,
) -> Result<usize, RepoError> {
    use gix::attrs::StateRef;
    use gix::worktree::stack::state::attributes::Source;
    let mut stack = g
        .attributes_only(index, Source::WorktreeThenIdMapping)
        .map_err(git_err)?;
    let mut attrs = stack.selected_attribute_matches(["conflict-marker-size"]);
    stack
        .at_path(path, None)
        .map_err(git_err)?
        .matching_attributes(&mut attrs);
    let size = attrs
        .iter_selected()
        .find_map(|m| match m.assignment.state {
            StateRef::Value(v) => v.as_bstr().to_str().ok()?.trim().parse::<usize>().ok(),
            _ => None,
        });
    Ok(size.filter(|n| *n > 0).unwrap_or(DEFAULT_MARKER_SIZE))
}

/// Whether the stage `stage` (when present) has no final newline.
fn lacks_final_newline(
    g: &gix::Repository,
    stage: Option<(gix::ObjectId, gix::index::entry::Mode)>,
) -> Result<bool, RepoError> {
    let Some((id, _)) = stage else {
        return Ok(false);
    };
    let blob = g.find_object(id).map_err(git_err)?;
    Ok(!blob.data.ends_with(b"\n"))
}

/// The text view of a regular working-tree file's `raw` bytes (at most 8 MiB), and its
/// count of marker lines (0 when the bytes are not text). `stages` are the base, ours and
/// theirs stages.
fn file_text(
    repo: &Repo,
    g: &gix::Repository,
    index: &gix::index::State,
    path: &str,
    raw: &[u8],
    stages: &[Option<(gix::ObjectId, gix::index::entry::Mode)>; 3],
) -> Result<(ConflictText, u32), RepoError> {
    let unavailable = |reason, count| Ok((ConflictText::Unavailable { reason }, count));
    if raw.contains(&0) {
        return unavailable(TextUnavailable::Binary, 0);
    }
    let Ok(text) = std::str::from_utf8(raw) else {
        return unavailable(TextUnavailable::NotUtf8, 0);
    };
    let size = marker_size(g, index, path)?;
    let count = u32::try_from(markers::count_markers(text, size)).unwrap_or(u32::MAX);
    let round_trips = to_git_form(g, path, raw)
        .and_then(|git_form| check_round_trip(repo, path, raw, &git_form))
        .is_ok();
    if !round_trips {
        return unavailable(TextUnavailable::Conversion, count);
    }
    if !markers::has_start_marker(text, size) {
        return unavailable(TextUnavailable::NoMarkers, count);
    }
    let Some(regions) = parse_markers(text, size) else {
        return unavailable(TextUnavailable::Malformed, count);
    };
    let ends_in_conflict = matches!(regions.last(), Some(Region::Conflict { .. }));
    let (ours_no_final_newline, theirs_no_final_newline) = if ends_in_conflict {
        (
            lacks_final_newline(g, stages[1])?,
            lacks_final_newline(g, stages[2])?,
        )
    } else {
        (false, false)
    };
    let text = ConflictText::Regions {
        eol: markers::detect_eol(raw),
        regions,
        marker_size: u32::try_from(size).unwrap_or(u32::MAX),
        ours_no_final_newline,
        theirs_no_final_newline,
    };
    Ok((text, count))
}

/// The conflict at `path` (repo-relative): its stages, kind, working-tree blob id and
/// text. Fails with `NotConflicted` when the index has no stage 1-3 entry for it,
/// `InvalidPath` for a path that is not a plain repo-relative one, and `Bare` in a
/// bare repository.
pub fn conflict_file(repo: &Repo, path: &str) -> Result<ConflictFile, RepoError> {
    use gix::index::entry::{Mode, Stage};
    let g = repo.gix();
    if g.is_bare() {
        return Err(RepoError::Bare(repo.id()));
    }
    let root = repo.id();
    let full = resolve_worktree_path(Path::new(&root), path)?;
    let index = g.index_or_empty().map_err(git_err)?;
    let stage = |st| {
        index
            .entry_by_path_and_stage(path.into(), st)
            .map(|e| (e.id, e.mode))
    };
    let stages = [stage(Stage::Base), stage(Stage::Ours), stage(Stage::Theirs)];
    let kind = match stages.each_ref().map(Option::is_some) {
        [true, true, true] => ConflictKind::BothModified,
        [false, true, true] => ConflictKind::BothAdded,
        [true, false, true] => ConflictKind::DeletedByUs,
        [true, true, false] => ConflictKind::DeletedByThem,
        [false, true, false] => ConflictKind::AddedByUs,
        [false, false, true] => ConflictKind::AddedByThem,
        [true, false, false] => ConflictKind::BothDeleted,
        [false, false, false] => return Err(RepoError::NotConflicted(path.to_string())),
    };
    let has_mode = |mode: Mode| stages.iter().flatten().any(|(_, m)| *m == mode);
    let (worktree, worktree_oid) = read_worktree(&g, &full, path)?;
    let unavailable = |reason| (ConflictText::Unavailable { reason }, 0);
    let (text, marker_count) = if has_mode(Mode::COMMIT) {
        unavailable(TextUnavailable::Submodule)
    } else if has_mode(Mode::SYMLINK) || matches!(worktree, Worktree::Symlink) {
        unavailable(TextUnavailable::Symlink)
    } else {
        match worktree {
            Worktree::Absent => unavailable(TextUnavailable::Absent),
            Worktree::TooLarge => unavailable(TextUnavailable::TooLarge),
            Worktree::Symlink => unavailable(TextUnavailable::Symlink),
            Worktree::Bytes(raw) => file_text(repo, &g, &index, path, &raw, &stages)?,
        }
    };
    let info = |s: Option<(gix::ObjectId, Mode)>| {
        s.map(|(id, mode)| StageInfo {
            oid: id.to_string(),
            mode: mode.bits(),
        })
    };
    let [base, ours, theirs] = stages;
    Ok(ConflictFile {
        path: path.to_string(),
        kind,
        base: info(base),
        ours: info(ours),
        theirs: info(theirs),
        worktree_oid,
        text,
        marker_count,
    })
}

/// The commit id in the git dir's pseudo-ref file `name` (`MERGE_HEAD`, ...): its first
/// line, so an octopus merge yields its first head. `None` when absent or unreadable.
fn pseudo_ref(g: &gix::Repository, name: &str) -> Option<gix::ObjectId> {
    let text = std::fs::read_to_string(g.git_dir().join(name)).ok()?;
    let first = text.lines().next()?.trim();
    gix::ObjectId::from_hex(first.as_bytes()).ok()
}

fn short_id(g: &gix::Repository, id: gix::ObjectId) -> String {
    gix::prelude::ObjectIdExt::attach(id, g)
        .shorten_or_id()
        .to_string()
}

/// The subject of commit `id` (git's `%s`), if it can be read.
fn subject(g: &gix::Repository, id: gix::ObjectId) -> Option<String> {
    let commit = g.find_commit(id).ok()?;
    let message = commit.message().ok()?;
    Some(message.summary().to_string())
}

/// HEAD's branch short name (or its short id when detached) and its commit's subject;
/// `None` when HEAD is unborn.
fn head_label(g: &gix::Repository) -> Result<Option<SideLabel>, RepoError> {
    let mut head = g.head().map_err(git_err)?;
    let Some(id) = head.try_peel_to_id().map_err(git_err)?.map(gix::Id::detach) else {
        return Ok(None);
    };
    let name = match head.referent_name() {
        Some(name) => name.shorten().to_string(),
        None => short_id(g, id),
    };
    Ok(Some(SideLabel {
        name,
        summary: subject(g, id),
    }))
}

/// A branch at `id`: a local branch first, then a remote-tracking one (alphabetically
/// first of each), else `id`'s short form.
fn branch_name_at(g: &gix::Repository, id: gix::ObjectId) -> Result<String, RepoError> {
    let platform = g.references().map_err(git_err)?;
    let pointing = |iter: gix::reference::iter::Iter<'_, '_>| -> Option<String> {
        let mut names: Vec<String> = iter
            .filter_map(Result::ok)
            .filter_map(|mut r| {
                let name = r.name().shorten().to_string();
                let target = r.peel_to_id().ok()?.detach();
                (target == id && !name.ends_with("/HEAD")).then_some(name)
            })
            .collect();
        names.sort();
        names.into_iter().next()
    };
    if let Some(name) = pointing(platform.local_branches().map_err(git_err)?) {
        return Ok(name);
    }
    if let Some(name) = pointing(platform.remote_branches().map_err(git_err)?) {
        return Ok(name);
    }
    Ok(short_id(g, id))
}

/// `MERGE_MSG` without the lines starting with the comment string (`core.commentChar`;
/// `#` when unset or `auto`), trimmed; `None` when missing or empty.
fn merge_message(g: &gix::Repository) -> Option<String> {
    let raw = std::fs::read(g.git_dir().join("MERGE_MSG")).ok()?;
    let raw = String::from_utf8_lossy(&raw);
    let config = g.config_snapshot();
    let comment = config
        .string("core.commentChar")
        .map(|c| c.to_str_lossy().into_owned())
        .filter(|c| !c.is_empty() && c != "auto")
        .unwrap_or_else(|| "#".to_string());
    let kept: Vec<&str> = raw
        .split_inclusive('\n')
        .filter(|line| !line.starts_with(comment.as_str()))
        .collect();
    let message = kept.concat().trim().to_string();
    (!message.is_empty()).then_some(message)
}

/// The operation in progress and the labels of its sides. Ours is HEAD (its branch, or
/// its short id when detached, as during a rebase). Theirs is the commit being merged
/// (`MERGE_HEAD`, named after a local then a remote-tracking branch at it), replayed
/// (`REBASE_HEAD`), cherry-picked (`CHERRY_PICK_HEAD`) or reverted (`REVERT_HEAD`);
/// `None` with no operation (a stash conflict), where the UI uses the marker label.
pub fn operation_state(repo: &Repo) -> Result<OperationState, RepoError> {
    let g = repo.gix();
    let operation = operation(&g);
    let theirs_ref = match operation {
        RepoOperation::Merging => Some("MERGE_HEAD"),
        RepoOperation::Rebasing => Some("REBASE_HEAD"),
        RepoOperation::CherryPicking => Some("CHERRY_PICK_HEAD"),
        RepoOperation::Reverting => Some("REVERT_HEAD"),
        _ => None,
    };
    let theirs = match theirs_ref.and_then(|name| pseudo_ref(&g, name)) {
        Some(id) => Some(SideLabel {
            name: if operation == RepoOperation::Merging {
                branch_name_at(&g, id)?
            } else {
                short_id(&g, id)
            },
            summary: subject(&g, id),
        }),
        None => None,
    };
    Ok(OperationState {
        operation,
        ours: head_label(&g)?,
        theirs,
        merge_message: if operation == RepoOperation::Merging {
            merge_message(&g)
        } else {
            None
        },
    })
}
