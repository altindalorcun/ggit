//! Stage, unstage and discard: whole files and single hunks.

use super::patch::{build_patch, FileHeader};
use super::{invocation, OpKind, OpPlan, RiskyConsequence, ARGV_PATH_BUDGET};
use crate::cli::GitInvocation;
use crate::diff::worktree::{self, BlobMode, Conversion, Side, Sides};
use crate::diff::{complete_hunks, is_binary, raw_hunks, DiffSide, LineKind};
use crate::paths::resolve_worktree_path;
use crate::repo::{Repo, RepoError};
use std::path::Path;

/// Global option making every pathspec literal: a file named `*.txt`, `[ab].c` or
/// `:(top)x` must only ever match itself, never other files.
const LITERAL_PATHSPECS: &str = "--literal-pathspecs";

fn git_err(e: &dyn std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// Checks that the repository has a working tree and that every path is a safe
/// repo-relative path; returns them deduplicated, in input order.
pub(super) fn validated(repo: &Repo, paths: &[impl AsRef<str>]) -> Result<Vec<String>, RepoError> {
    if repo.gix().is_bare() {
        return Err(RepoError::Bare(repo.id()));
    }
    if paths.is_empty() {
        return Err(RepoError::InvalidPath("no paths given".into()));
    }
    let root = repo.id();
    let mut seen = std::collections::HashSet::with_capacity(paths.len());
    let mut out = Vec::with_capacity(paths.len());
    for p in paths {
        let p = p.as_ref();
        resolve_worktree_path(Path::new(&root), p)?;
        if seen.insert(p) {
            out.push(p.to_string());
        }
    }
    Ok(out)
}

/// `git --literal-pathspecs <sub...> -- <paths...>`, split into consecutive invocations
/// whose path arguments fit `ARGV_PATH_BUDGET`. Order is preserved; a path that alone
/// exceeds the budget gets an invocation of its own.
pub(super) fn path_commands(sub: &[&str], paths: &[String]) -> Vec<GitInvocation> {
    let make = |chunk: &[String]| {
        let mut args = vec![LITERAL_PATHSPECS.to_string()];
        args.extend(sub.iter().map(|s| s.to_string()));
        args.push("--".into());
        args.extend(chunk.iter().cloned());
        GitInvocation { args, stdin: None }
    };
    let mut out = Vec::new();
    let (mut start, mut used) = (0, 0);
    for (i, p) in paths.iter().enumerate() {
        let cost = p.len() + 1;
        if i > start && used + cost > ARGV_PATH_BUDGET {
            out.push(make(&paths[start..i]));
            (start, used) = (i, 0);
        }
        used += cost;
    }
    if start < paths.len() {
        out.push(make(&paths[start..]));
    }
    out
}

/// `git add -- <paths>`: stages new, modified and deleted files alike.
pub fn plan_stage(repo: &Repo, paths: &[impl AsRef<str>]) -> Result<OpPlan, RepoError> {
    let paths = validated(repo, paths)?;
    Ok(OpPlan {
        kind: OpKind::Paths,
        invocations: path_commands(&["add"], &paths),
        risky: None,
    })
}

/// `git restore --staged -- <paths>`; with an unborn HEAD (no commit to restore from),
/// `git rm --cached -r -f --quiet -- <paths>`. Both leave the working tree alone;
/// `-f` lets `rm --cached` drop staged content that differs from the file, which is
/// exactly what `restore --staged` does in a repository with commits.
pub fn plan_unstage(repo: &Repo, paths: &[impl AsRef<str>]) -> Result<OpPlan, RepoError> {
    let paths = validated(repo, paths)?;
    let unborn = repo.gix().head().map_err(|e| git_err(&e))?.is_unborn();
    let sub: &[&str] = if unborn {
        &["rm", "--cached", "-r", "-f", "--quiet"]
    } else {
        &["restore", "--staged"]
    };
    Ok(OpPlan {
        kind: OpKind::Paths,
        invocations: path_commands(sub, &paths),
        risky: None,
    })
}

/// Discards the working-tree changes of files (a Risky Action):
/// - a path in the index: `git restore --worktree -- <paths>` (back to the staged
///   version, so a staged new file stays staged);
/// - an untracked file: `git clean -f -q -- <paths>` (never `-d` or `-x`).
///
/// Directories are rejected (`invalidPath`; a directory pathspec would discard every
/// file under it), as are conflicted paths (`conflicted`), paths absent from both the
/// index and the working tree (`pathNotChanged`) and intent-to-add entries (restoring
/// one would empty the file, `intentToAdd`). `risky` lists the reverted and the
/// deleted files.
pub fn plan_discard(repo: &Repo, paths: &[impl AsRef<str>]) -> Result<OpPlan, RepoError> {
    use gix::index::entry::{Flags, Stage};
    let paths = validated(repo, paths)?;
    let g = repo.gix();
    let index = g.index_or_empty().map_err(|e| git_err(&e))?;
    let root = repo.id();
    let (mut tracked, mut untracked) = (Vec::new(), Vec::new());
    for p in &paths {
        if worktree::has_conflict_stages(&index, p) {
            return Err(RepoError::Conflicted(p.clone()));
        }
        let full = resolve_worktree_path(Path::new(&root), p)?;
        let on_disk = match std::fs::symlink_metadata(&full) {
            Ok(m) if m.is_dir() => {
                return Err(RepoError::InvalidPath(format!("{p:?}: is a directory")));
            }
            Ok(_) => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(git_err(&e)),
        };
        match index.entry_by_path_and_stage(p.as_str().into(), Stage::Unconflicted) {
            Some(e) if e.flags.contains(Flags::INTENT_TO_ADD) => {
                return Err(RepoError::IntentToAdd(p.clone()));
            }
            Some(_) => tracked.push(p.clone()),
            None if on_disk => untracked.push(p.clone()),
            None => return Err(RepoError::PathNotChanged(p.clone())),
        }
    }
    let mut invocations = path_commands(&["restore", "--worktree"], &tracked);
    invocations.extend(path_commands(&["clean", "-f", "-q"], &untracked));
    Ok(OpPlan {
        kind: OpKind::Paths,
        invocations,
        risky: Some(RiskyConsequence::DiscardChanges {
            revert: tracked,
            delete: untracked,
        }),
    })
}

/// What a hunk patch is applied to.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Target {
    /// The index (`--cached`): the working-tree side must be in git form.
    Index,
    /// The working-tree file: git must write it back byte for byte (see
    /// `worktree::check_round_trip`), or the discard would touch other lines.
    Worktree,
}

/// The patch for hunk `hunk_index` of `path`'s `side` diff, and its number of
/// added + deleted lines. Hunk indices are those of `diff::worktree_diff` for the same
/// state; only hunks that diff shows in full are available.
fn hunk_patch(
    repo: &Repo,
    path: &str,
    side: DiffSide,
    hunk_index: usize,
    target: Target,
) -> Result<(Vec<u8>, u32), RepoError> {
    let unavailable = |why: &str| RepoError::HunkUnavailable(format!("{path}: {why}"));
    let Sides {
        old,
        new,
        conversion,
    } = worktree::sides(repo, path, side)?;
    if let Conversion::Unavailable(why) = &conversion {
        return Err(unavailable(why));
    }
    if target == Target::Worktree {
        // The patch is in git form; `git apply` must write the file back unchanged
        // outside the hunk. A deleted file (no new side) is simply recreated.
        if let Side::Bytes(git_form, mode) = &new {
            if *mode != BlobMode::Symlink {
                let raw = match &conversion {
                    Conversion::Converted { raw } => raw,
                    _ => git_form,
                };
                worktree::check_round_trip(repo, path, raw, git_form).map_err(|why| {
                    unavailable(&format!("{why}; discard the whole file instead"))
                })?;
            }
        }
    }
    let content = |s: Side| -> Result<Option<(Vec<u8>, BlobMode)>, RepoError> {
        match s {
            Side::Absent => Ok(None),
            Side::Bytes(b, m) => Ok(Some((b, m))),
            Side::Gitlink => Err(unavailable("submodules have no hunks")),
            Side::TooLarge => Err(unavailable("file is too large to diff")),
        }
    };
    let (old, new) = (content(old)?, content(new)?);
    let header = match (&old, &new) {
        (None, Some((_, m))) => FileHeader::NewFile(*m),
        (Some((_, m)), None) => FileHeader::Deleted(*m),
        (Some((_, om)), Some((_, nm))) => {
            if (*om == BlobMode::Symlink) != (*nm == BlobMode::Symlink) {
                return Err(unavailable("file type changed"));
            }
            FileHeader::Modified
        }
        (None, None) => return Err(unavailable("no content on either side")),
    };
    let empty = Vec::new();
    let old_bytes = old.as_ref().map_or(&empty, |(b, _)| b);
    let new_bytes = new.as_ref().map_or(&empty, |(b, _)| b);
    if is_binary(old_bytes) || is_binary(new_bytes) {
        return Err(unavailable("binary file"));
    }
    let hunks = raw_hunks(old_bytes, new_bytes);
    if hunk_index >= complete_hunks(&hunks) {
        return Err(unavailable(&format!(
            "no hunk {hunk_index} in the current diff"
        )));
    }
    let hunk = &hunks[hunk_index];
    let changed = hunk
        .lines
        .iter()
        .filter(|l| l.kind != LineKind::Context)
        .count() as u32;
    Ok((build_patch(path, header, hunk), changed))
}

/// Stages one hunk of the `Unstaged` diff (index -> working tree) or of an `Untracked`
/// file (a new-file patch): `git apply --cached --whitespace=nowarn -`.
pub fn plan_stage_hunk(
    repo: &Repo,
    path: &str,
    side: DiffSide,
    hunk_index: usize,
) -> Result<OpPlan, RepoError> {
    if side == DiffSide::Staged {
        resolve_worktree_path(Path::new(&repo.id()), path)?;
        return Err(RepoError::HunkUnavailable(format!(
            "{path}: a staged hunk can only be unstaged"
        )));
    }
    let (patch, _) = hunk_patch(repo, path, side, hunk_index, Target::Index)?;
    Ok(OpPlan::single(
        OpKind::Apply,
        invocation(
            &["apply", "--cached", "--whitespace=nowarn", "-"],
            Some(patch),
        ),
    ))
}

/// Unstages one hunk of the `Staged` diff (HEAD -> index):
/// `git apply --cached --reverse --whitespace=nowarn -`.
pub fn plan_unstage_hunk(repo: &Repo, path: &str, hunk_index: usize) -> Result<OpPlan, RepoError> {
    let (patch, _) = hunk_patch(repo, path, DiffSide::Staged, hunk_index, Target::Index)?;
    Ok(OpPlan::single(
        OpKind::Apply,
        invocation(
            &["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"],
            Some(patch),
        ),
    ))
}

/// Discards one hunk of the `Unstaged` diff from the working tree (a Risky Action):
/// `git apply --reverse --whitespace=nowarn -`. Unavailable (`hunkUnavailable`) unless
/// the file round-trips through git's conversions (a consistent CRLF checkout under
/// autocrlf does; an LF file under autocrlf, an unexpanded `$Id$` or any external
/// filter driver does not); an intent-to-add file is `intentToAdd`.
pub fn plan_discard_hunk(repo: &Repo, path: &str, hunk_index: usize) -> Result<OpPlan, RepoError> {
    use gix::index::entry::{Flags, Stage};
    resolve_worktree_path(Path::new(&repo.id()), path)?;
    let index = repo.gix().index_or_empty().map_err(|e| git_err(&e))?;
    if index
        .entry_by_path_and_stage(path.into(), Stage::Unconflicted)
        .is_some_and(|e| e.flags.contains(Flags::INTENT_TO_ADD))
    {
        return Err(RepoError::IntentToAdd(path.to_string()));
    }
    let (patch, lines) = hunk_patch(repo, path, DiffSide::Unstaged, hunk_index, Target::Worktree)?;
    Ok(OpPlan {
        kind: OpKind::Apply,
        invocations: vec![invocation(
            &["apply", "--reverse", "--whitespace=nowarn", "-"],
            Some(patch),
        )],
        risky: Some(RiskyConsequence::DiscardHunk {
            path: path.to_string(),
            lines,
        }),
    })
}
