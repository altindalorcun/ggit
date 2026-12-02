//! Commit detail and per-file diffs (reads via gitoxide, line diff via `similar`).
//!
//! All line numbers are 1-based. Highlight ranges are **char (Unicode scalar)
//! indices**, `[start, end)`, into `DiffLine::text`.

pub mod intraline;
pub(crate) mod worktree;

pub use worktree::{worktree_diff, DiffSide};

use crate::repo::{Repo, RepoError};
use gix::bstr::ByteSlice;
use serde::Serialize;
use similar::{Algorithm, ChangeTag, TextDiff};
use ts_rs::TS;

/// Maximum diff lines (context included) returned for one file.
pub const MAX_DIFF_LINES: usize = 5_000;
/// A file is binary when a NUL occurs in the first this-many bytes of either side.
const BINARY_SNIFF: usize = 8_000;
const CONTEXT: usize = 3;
/// Blobs larger than this (either side) are not diffed (`too_large`).
pub const MAX_DIFF_BYTES: u64 = 8 * 1024 * 1024;
/// Myers deadline; on timeout `similar` returns a coarser but valid diff.
pub const DIFF_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Typechange,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChangedFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
    /// A side exceeds 8 MiB: not diffed, counts are 0.
    pub too_large: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CommitDetail {
    pub id: String,
    pub parents: Vec<String>,
    pub message: String,
    pub author_name: String,
    pub author_email: String,
    #[ts(type = "number")]
    pub author_time: i64,
    pub committer_name: String,
    pub committer_email: String,
    #[ts(type = "number")]
    pub committer_time: i64,
    pub files: Vec<ChangedFile>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum LineKind {
    Context,
    Add,
    Del,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiffLine {
    pub kind: LineKind,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
    /// Line text without the trailing `\n` / `\r\n`.
    pub text: String,
    /// Changed ranges within `text` as `[start, end)` char (Unicode scalar) indices.
    pub highlights: Vec<[u32; 2]>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Hunk {
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FileDiff {
    pub path: String,
    pub binary: bool,
    /// A side exceeds 8 MiB: not diffed, `hunks` is empty.
    pub too_large: bool,
    pub truncated: bool,
    /// A gitlink (submodule): not diffed, no hunks.
    pub submodule: bool,
    /// A side is non-empty and does not end in `\n` (git's "\ No newline at end of file").
    pub no_newline_at_eof: NoNewlineAtEof,
    pub hunks: Vec<Hunk>,
}

#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NoNewlineAtEof {
    pub old: bool,
    pub new: bool,
}

impl FileDiff {
    fn empty(path: String) -> FileDiff {
        FileDiff {
            path,
            binary: false,
            too_large: false,
            truncated: false,
            submodule: false,
            no_newline_at_eof: NoNewlineAtEof::default(),
            hunks: Vec::new(),
        }
    }

    /// The one "old bytes + new bytes -> diff" routine shared by commit and
    /// working-copy diffs. Both sides are already within [`MAX_DIFF_BYTES`].
    fn from_bytes(path: String, old: &[u8], new: &[u8]) -> FileDiff {
        let mut diff = FileDiff::empty(path);
        if is_binary(old) || is_binary(new) {
            diff.binary = true;
            return diff;
        }
        let no_eol = |b: &[u8]| b.last().is_some_and(|&c| c != b'\n');
        diff.no_newline_at_eof = NoNewlineAtEof {
            old: no_eol(old),
            new: no_eol(new),
        };
        (diff.hunks, diff.truncated) = build_hunks(old, new);
        diff
    }
}

fn git_err(e: &dyn std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// One side-resolved change between a commit and its first parent.
struct Change {
    path: String,
    old_path: Option<String>,
    status: FileStatus,
    old: Option<(gix::ObjectId, gix::object::tree::EntryMode)>,
    new: Option<(gix::ObjectId, gix::object::tree::EntryMode)>,
}

impl Change {
    fn is_gitlink(&self) -> bool {
        [self.old, self.new]
            .iter()
            .flatten()
            .any(|(_, m)| m.is_commit())
    }
}

fn resolve_commit<'r>(repo: &'r gix::Repository, id: &str) -> Result<gix::Commit<'r>, RepoError> {
    let spec = repo.rev_parse_single(id).map_err(|e| git_err(&e))?;
    spec.object()
        .map_err(|e| git_err(&e))?
        .peel_to_commit()
        .map_err(|e| git_err(&e))
}

fn changes_of(repo: &gix::Repository, commit: &gix::Commit<'_>) -> Result<Vec<Change>, RepoError> {
    let new_tree = commit.tree().map_err(|e| git_err(&e))?;
    let old_tree = match commit.parent_ids().next() {
        Some(p) => Some(
            repo.find_commit(p)
                .map_err(|e| git_err(&e))?
                .tree()
                .map_err(|e| git_err(&e))?,
        ),
        None => None,
    };
    let opts = gix::diff::Options::default().with_rewrites(Some(gix::diff::Rewrites::default()));
    let raw = repo
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), opts)
        .map_err(|e| git_err(&e))?;

    use gix::object::tree::diff::ChangeDetached as C;
    let mut out = Vec::new();
    for ch in raw {
        match ch {
            C::Addition {
                location,
                entry_mode,
                id,
                ..
            } if !entry_mode.is_tree() => out.push(Change {
                path: location.to_str_lossy().into_owned(),
                old_path: None,
                status: FileStatus::Added,
                old: None,
                new: Some((id, entry_mode)),
            }),
            C::Deletion {
                location,
                entry_mode,
                id,
                ..
            } if !entry_mode.is_tree() => out.push(Change {
                path: location.to_str_lossy().into_owned(),
                old_path: None,
                status: FileStatus::Deleted,
                old: Some((id, entry_mode)),
                new: None,
            }),
            C::Modification {
                location,
                previous_entry_mode,
                previous_id,
                entry_mode,
                id,
            } if !entry_mode.is_tree() && !previous_entry_mode.is_tree() => {
                let same_kind = previous_entry_mode.kind() == entry_mode.kind()
                    || (previous_entry_mode.is_blob() && entry_mode.is_blob());
                out.push(Change {
                    path: location.to_str_lossy().into_owned(),
                    old_path: None,
                    status: if same_kind {
                        FileStatus::Modified
                    } else {
                        FileStatus::Typechange
                    },
                    old: Some((previous_id, previous_entry_mode)),
                    new: Some((id, entry_mode)),
                });
            }
            C::Rewrite {
                source_location,
                location,
                source_entry_mode,
                source_id,
                entry_mode,
                id,
                ..
            } if !entry_mode.is_tree() => out.push(Change {
                path: location.to_str_lossy().into_owned(),
                old_path: Some(source_location.to_str_lossy().into_owned()),
                status: FileStatus::Renamed,
                old: Some((source_id, source_entry_mode)),
                new: Some((id, entry_mode)),
            }),
            // Directory entries, and a file<->directory flip's tree half.
            _ => {}
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// Blob bytes of one side; an absent side or a gitlink reads as empty.
fn read_blob(
    repo: &gix::Repository,
    side: Option<(gix::ObjectId, gix::object::tree::EntryMode)>,
) -> Result<Vec<u8>, RepoError> {
    match side {
        Some((id, mode)) if !mode.is_commit() => {
            Ok(repo.find_object(id).map_err(|e| git_err(&e))?.detach().data)
        }
        _ => Ok(Vec::new()),
    }
}

/// Old and new blob bytes of a change.
type Sides = (Vec<u8>, Vec<u8>);

/// Both sides' bytes, or `None` when either exceeds [`MAX_DIFF_BYTES`]
/// (checked from the object header, without loading the blob).
fn load_sides(repo: &gix::Repository, ch: &Change) -> Result<Option<Sides>, RepoError> {
    for (id, mode) in [ch.old, ch.new].into_iter().flatten() {
        if !mode.is_commit()
            && repo.find_header(id).map_err(|e| git_err(&e))?.size() > MAX_DIFF_BYTES
        {
            return Ok(None);
        }
    }
    Ok(Some((read_blob(repo, ch.old)?, read_blob(repo, ch.new)?)))
}

pub(crate) fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(BINARY_SNIFF)].contains(&0)
}

/// A line without its trailing `\n` / `\r\n`.
fn strip_eol(line: &[u8]) -> &[u8] {
    let l = line.strip_suffix(b"\n").unwrap_or(line);
    l.strip_suffix(b"\r").unwrap_or(l)
}

/// `(start, header text)` of one side of a hunk header, from a 0-based start and length.
pub(crate) fn range_header(start0: usize, len: usize) -> (u32, String) {
    // Git prints the line *before* the range for empty ranges, and omits ",1".
    let start = if len == 0 { start0 } else { start0 + 1 } as u32;
    let s = if len == 1 {
        start.to_string()
    } else {
        format!("{start},{len}")
    };
    (start, s)
}

/// Splits on `\n` only (like git), keeping the terminators.
fn split_lines(s: &[u8]) -> Vec<&[u8]> {
    s.split_inclusive(|&c| c == b'\n').collect()
}

fn diff_config() -> similar::TextDiffConfig {
    let mut c = TextDiff::configure();
    c.algorithm(Algorithm::Myers).timeout(DIFF_TIMEOUT);
    c
}

fn count_lines(old: &[u8], new: &[u8]) -> (u32, u32) {
    let (a, b) = (split_lines(old), split_lines(new));
    let diff = diff_config().diff_slices(&a, &b);
    let (mut add, mut del) = (0u32, 0u32);
    for c in diff.iter_all_changes() {
        match c.tag() {
            ChangeTag::Insert => add += 1,
            ChangeTag::Delete => del += 1,
            ChangeTag::Equal => {}
        }
    }
    (add, del)
}

/// Pairs the i-th deleted with the i-th added line of every contiguous change block.
fn apply_intraline(lines: &mut [DiffLine]) {
    let mut i = 0;
    while i < lines.len() {
        if lines[i].kind != LineKind::Del {
            i += 1;
            continue;
        }
        let del_start = i;
        while i < lines.len() && lines[i].kind == LineKind::Del {
            i += 1;
        }
        let add_start = i;
        while i < lines.len() && lines[i].kind == LineKind::Add {
            i += 1;
        }
        let pairs = (add_start - del_start).min(i - add_start);
        for k in 0..pairs {
            let (o, n) =
                intraline::highlight(&lines[del_start + k].text, &lines[add_start + k].text);
            lines[del_start + k].highlights = o;
            lines[add_start + k].highlights = n;
        }
    }
}

/// One line of a [`RawHunk`]: its kind, 1-based line numbers and exact bytes,
/// including the `\n` terminator when the line has one.
pub(crate) struct RawLine<'a> {
    pub kind: LineKind,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
    pub bytes: &'a [u8],
}

/// A hunk over raw bytes. Display hunks ([`Hunk`]) and patches (`ops::patch`) are both
/// derived from these, so a hunk index means the same lines in both.
pub(crate) struct RawHunk<'a> {
    /// 0-based start and length of the hunk on each side.
    pub old_start0: usize,
    pub old_len: usize,
    pub new_start0: usize,
    pub new_len: usize,
    pub lines: Vec<RawLine<'a>>,
}

impl RawHunk<'_> {
    pub(crate) fn header(&self) -> String {
        let (_, old_h) = range_header(self.old_start0, self.old_len);
        let (_, new_h) = range_header(self.new_start0, self.new_len);
        format!("@@ -{old_h} +{new_h} @@")
    }
}

/// Every hunk of the LF-split, byte-exact line diff of `old` -> `new`
/// (Myers, [`CONTEXT`] lines of context). Lines compare as raw bytes, so distinct
/// invalid UTF-8 never collapses into equal replacement characters.
pub(crate) fn raw_hunks<'a>(old: &'a [u8], new: &'a [u8]) -> Vec<RawHunk<'a>> {
    let (a, b) = (split_lines(old), split_lines(new));
    let diff = diff_config().diff_slices(&a, &b);
    let mut hunks = Vec::new();
    for group in diff.grouped_ops(CONTEXT) {
        let (Some(first), Some(last)) = (group.first(), group.last()) else {
            continue;
        };
        let old_start0 = first.old_range().start;
        let new_start0 = first.new_range().start;
        let mut lines = Vec::new();
        for op in &group {
            for c in diff.iter_changes(op) {
                let (kind, bytes) = match (c.tag(), c.old_index(), c.new_index()) {
                    (ChangeTag::Equal, Some(o), _) => (LineKind::Context, a[o]),
                    (ChangeTag::Delete, Some(o), _) => (LineKind::Del, a[o]),
                    (ChangeTag::Insert, _, Some(n)) => (LineKind::Add, b[n]),
                    // similar always sets the index of the side a change belongs to.
                    _ => continue,
                };
                lines.push(RawLine {
                    kind,
                    old_no: c.old_index().map(|i| i as u32 + 1),
                    new_no: c.new_index().map(|i| i as u32 + 1),
                    bytes,
                });
            }
        }
        hunks.push(RawHunk {
            old_start0,
            old_len: last.old_range().end - old_start0,
            new_start0,
            new_len: last.new_range().end - new_start0,
            lines,
        });
    }
    hunks
}

/// How many leading hunks of `hunks` [`build_hunks`] shows in full (it truncates after
/// [`MAX_DIFF_LINES`] lines). Only these may be turned into patches.
pub(crate) fn complete_hunks(hunks: &[RawHunk<'_>]) -> usize {
    let mut budget = MAX_DIFF_LINES;
    hunks
        .iter()
        .take_while(|h| {
            let fits = h.lines.len() <= budget;
            budget = budget.saturating_sub(h.lines.len());
            fits
        })
        .count()
}

fn build_hunks(old: &[u8], new: &[u8]) -> (Vec<Hunk>, bool) {
    let mut hunks = Vec::new();
    let mut budget = MAX_DIFF_LINES;
    let mut truncated = false;
    for raw in raw_hunks(old, new) {
        if budget == 0 {
            truncated = true;
            break;
        }
        let header = raw.header();
        let mut lines: Vec<DiffLine> = raw
            .lines
            .iter()
            .take(budget)
            .map(|l| DiffLine {
                kind: l.kind,
                old_no: l.old_no,
                new_no: l.new_no,
                text: String::from_utf8_lossy(strip_eol(l.bytes)).into_owned(),
                highlights: Vec::new(),
            })
            .collect();
        if lines.len() < raw.lines.len() {
            truncated = true;
        }
        budget -= lines.len();
        apply_intraline(&mut lines);
        let (old_start, _) = range_header(raw.old_start0, raw.old_len);
        let (new_start, _) = range_header(raw.new_start0, raw.new_len);
        hunks.push(Hunk {
            header,
            old_start,
            old_lines: raw.old_len as u32,
            new_start,
            new_lines: raw.new_len as u32,
            lines,
        });
    }
    (hunks, truncated)
}

/// A stash's changes: its diff against the first parent, plus the files of its third
/// (untracked-files) parent when present, as additions. A path in both keeps the first.
fn stash_changes(
    repo: &gix::Repository,
    commit: &gix::Commit<'_>,
) -> Result<Vec<Change>, RepoError> {
    let mut out = changes_of(repo, commit)?;
    if let Some(untracked) = commit.parent_ids().nth(2) {
        let untracked = repo.find_commit(untracked).map_err(|e| git_err(&e))?;
        let seen: std::collections::HashSet<String> = out.iter().map(|c| c.path.clone()).collect();
        out.extend(
            changes_of(repo, &untracked)?
                .into_iter()
                .filter(|c| !seen.contains(&c.path)),
        );
        out.sort_by(|a, b| a.path.cmp(&b.path));
    }
    Ok(out)
}

/// Files a stash holds: as many as [`stash_detail`] lists.
pub(crate) fn stash_file_count(
    repo: &gix::Repository,
    id: gix::ObjectId,
) -> Result<u32, RepoError> {
    let commit = repo.find_commit(id).map_err(|e| git_err(&e))?;
    u32::try_from(stash_changes(repo, &commit)?.len()).map_err(|e| git_err(&e))
}

/// Details of `id` (any rev resolving to a commit) and its changed files,
/// diffed against the first parent (the empty tree for a root commit).
pub fn commit_detail(repo: &Repo, id: &str) -> Result<CommitDetail, RepoError> {
    let g = repo.gix();
    let commit = resolve_commit(&g, id)?;
    let changes = changes_of(&g, &commit)?;
    detail_of(&g, &commit, &changes)
}

/// Like [`commit_detail`] for a stash commit: the untracked files it saved (`-u`) are
/// listed as added files.
pub fn stash_detail(repo: &Repo, id: &str) -> Result<CommitDetail, RepoError> {
    let g = repo.gix();
    let commit = resolve_commit(&g, id)?;
    let changes = stash_changes(&g, &commit)?;
    detail_of(&g, &commit, &changes)
}

fn detail_of(
    g: &gix::Repository,
    commit: &gix::Commit<'_>,
    changes: &[Change],
) -> Result<CommitDetail, RepoError> {
    let mut files = Vec::with_capacity(changes.len());
    for ch in changes {
        let (mut additions, mut deletions, mut binary, mut too_large) = (0, 0, false, false);
        if !ch.is_gitlink() {
            match load_sides(g, ch)? {
                None => too_large = true,
                Some((old, new)) => {
                    binary = is_binary(&old) || is_binary(&new);
                    if !binary {
                        (additions, deletions) = count_lines(&old, &new);
                    }
                }
            }
        }
        files.push(ChangedFile {
            path: ch.path.clone(),
            old_path: ch.old_path.clone(),
            status: ch.status,
            additions,
            deletions,
            binary,
            too_large,
        });
    }

    let author = commit.author().map_err(|e| git_err(&e))?;
    let committer = commit.committer().map_err(|e| git_err(&e))?;
    let message = commit
        .message_raw_sloppy()
        .to_str_lossy()
        .trim_end()
        .to_string();
    Ok(CommitDetail {
        id: commit.id().to_string(),
        parents: commit.parent_ids().map(|p| p.to_string()).collect(),
        message,
        author_name: author.name.to_str_lossy().into_owned(),
        author_email: author.email.to_str_lossy().into_owned(),
        author_time: author.seconds(),
        committer_name: committer.name.to_str_lossy().into_owned(),
        committer_email: committer.email.to_str_lossy().into_owned(),
        committer_time: committer.seconds(),
        files,
    })
}

/// Diff of one file (`path` = its path in `id`, or the new path of a rename)
/// against the first parent, with 3 lines of context.
pub fn file_diff(repo: &Repo, id: &str, path: &str) -> Result<FileDiff, RepoError> {
    let g = repo.gix();
    let commit = resolve_commit(&g, id)?;
    diff_of(&g, changes_of(&g, &commit)?, id, path)
}

/// Like [`file_diff`] for a file [`stash_detail`] lists, untracked ones included.
pub fn stash_file_diff(repo: &Repo, id: &str, path: &str) -> Result<FileDiff, RepoError> {
    let g = repo.gix();
    let commit = resolve_commit(&g, id)?;
    diff_of(&g, stash_changes(&g, &commit)?, id, path)
}

fn diff_of(
    g: &gix::Repository,
    changes: Vec<Change>,
    id: &str,
    path: &str,
) -> Result<FileDiff, RepoError> {
    let ch = changes
        .into_iter()
        .find(|c| c.path == path)
        .ok_or_else(|| RepoError::Git(format!("{path} is not changed in {id}")))?;
    if ch.is_gitlink() {
        return Ok(FileDiff {
            submodule: true,
            ..FileDiff::empty(ch.path)
        });
    }
    let Some((old, new)) = load_sides(g, &ch)? else {
        return Ok(FileDiff {
            too_large: true,
            ..FileDiff::empty(ch.path)
        });
    };
    Ok(FileDiff::from_bytes(ch.path, &old, &new))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeout_constant_and_lf_only_splitting() {
        assert_eq!(DIFF_TIMEOUT, std::time::Duration::from_millis(1500));
        assert_eq!(
            split_lines(b"a\rb\nc"),
            vec![b"a\rb\n".as_slice(), b"c".as_slice()]
        );
    }
}
