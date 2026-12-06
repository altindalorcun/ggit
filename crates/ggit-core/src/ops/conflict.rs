//! Conflict resolution (a whole side, the file as it is, per-conflict choices, edited
//! text) and rebase continue.
//!
//! Every plan is rebuilt from the repository state and the UI's parameters alone, so
//! running it again later yields the same invocations for the same state. Content
//! changes go through `git apply` of a whole-file patch; ggit never writes a
//! working-tree file itself.

use super::index::{path_commands, validated};
use super::patch::replace_file_patch;
use super::{invocation, OpKind, OpPlan};
use crate::cli::GitInvocation;
use crate::conflict::{bytes_oid, conflict_file, ConflictText, Eol, Region};
use crate::diff::worktree::{check_round_trip, to_git_form};
use crate::paths::resolve_worktree_path;
use crate::repo::{operation, Repo, RepoError, RepoOperation};
use crate::status::status_without_upstream;
use serde::Deserialize;
use std::path::Path;
use ts_rs::TS;

/// A whole side of a conflict, as git's `--ours` / `--theirs`.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum Side {
    Ours,
    Theirs,
}

/// What one conflict region of a file resolves to.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum HunkChoice {
    Ours,
    Theirs,
    /// Ours, then theirs.
    Both,
}

/// git's mode of a gitlink (submodule) entry.
const GITLINK_MODE: u32 = 0o160000;

fn git_err(e: impl std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

fn submodule(path: &str) -> RepoError {
    RepoError::ConflictUnsupported(format!(
        "{path}: a submodule conflict cannot be resolved here"
    ))
}

/// Which sides of a conflicted path have a stage.
struct Stages {
    ours: bool,
    theirs: bool,
}

/// Validates `paths` (deduplicated, in input order): each must have unmerged index
/// stages (`notConflicted`) and none may be a gitlink (`conflictUnsupported`).
fn conflicted_paths(
    repo: &Repo,
    paths: &[impl AsRef<str>],
) -> Result<Vec<(String, Stages)>, RepoError> {
    use gix::index::entry::{Mode, Stage};
    let paths = validated(repo, paths)?;
    let index = repo.gix().index_or_empty().map_err(git_err)?;
    let mut out = Vec::with_capacity(paths.len());
    for p in paths {
        let mode = |st| {
            index
                .entry_by_path_and_stage(p.as_str().into(), st)
                .map(|e| e.mode)
        };
        let stages = [mode(Stage::Base), mode(Stage::Ours), mode(Stage::Theirs)];
        if stages.iter().all(Option::is_none) {
            return Err(RepoError::NotConflicted(p));
        }
        if stages.iter().flatten().any(|m| *m == Mode::COMMIT) {
            return Err(submodule(&p));
        }
        let stages = Stages {
            ours: stages[1].is_some(),
            theirs: stages[2].is_some(),
        };
        out.push((p, stages));
    }
    Ok(out)
}

fn resolve_plan(invocations: Vec<GitInvocation>) -> OpPlan {
    OpPlan {
        kind: OpKind::Resolve,
        invocations,
        risky: None,
    }
}

/// Resolves each conflicted path to one whole side:
/// - paths with that side's stage: `git checkout --ours|--theirs -- <paths>`, then
///   `git add -A -- <paths>`;
/// - paths without it (deleted on that side): `git rm --quiet -- <paths>`.
///
/// Each group is chunked by `ARGV_PATH_BUDGET` (with `--literal-pathspecs`); every
/// checkout runs before any add. `notConflicted` for a path without unmerged stages,
/// `conflictUnsupported` for a gitlink.
pub fn plan_take_side(repo: &Repo, paths: &[String], side: Side) -> Result<OpPlan, RepoError> {
    let (mut present, mut absent) = (Vec::new(), Vec::new());
    for (p, stages) in conflicted_paths(repo, paths)? {
        let has = match side {
            Side::Ours => stages.ours,
            Side::Theirs => stages.theirs,
        };
        if has {
            present.push(p);
        } else {
            absent.push(p);
        }
    }
    let flag = match side {
        Side::Ours => "--ours",
        Side::Theirs => "--theirs",
    };
    let mut invocations = path_commands(&["checkout", flag], &present);
    invocations.extend(path_commands(&["add", "-A"], &present));
    invocations.extend(path_commands(&["rm", "--quiet"], &absent));
    Ok(resolve_plan(invocations))
}

/// Marks conflicted paths resolved as their working-tree files are now: paths with a
/// file (a symlink counts) get `git add -A -- <paths>`, missing ones (or a directory in
/// the file's place) `git rm --quiet -- <paths>`. Same checks as [`plan_take_side`].
pub fn plan_mark_resolved(repo: &Repo, paths: &[String]) -> Result<OpPlan, RepoError> {
    let root = repo.id();
    let (mut present, mut absent) = (Vec::new(), Vec::new());
    for (p, _) in conflicted_paths(repo, paths)? {
        let full = resolve_worktree_path(Path::new(&root), &p)?;
        let exists = match std::fs::symlink_metadata(&full) {
            Ok(m) => !m.is_dir(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(git_err(e)),
        };
        if exists {
            present.push(p);
        } else {
            absent.push(p);
        }
    }
    let mut invocations = path_commands(&["add", "-A"], &present);
    invocations.extend(path_commands(&["rm", "--quiet"], &absent));
    Ok(resolve_plan(invocations))
}

/// A conflicted file with a text view, as the UI was shown it.
struct TextTarget {
    /// The working-tree bytes the regions were parsed from.
    raw: Vec<u8>,
    eol: Eol,
    regions: Vec<Region>,
    /// See `ConflictText::Regions`.
    ours_no_final_newline: bool,
    theirs_no_final_newline: bool,
}

/// Re-reads the conflict at `path` for a text plan. `conflictUnsupported` for a
/// gitlink or a file without a text view; `conflictChanged` when the working-tree
/// blob id is not `expected` (the file changed since the UI read it).
fn text_target(repo: &Repo, path: &str, expected: Option<&str>) -> Result<TextTarget, RepoError> {
    let file = conflict_file(repo, path)?;
    let stages = [&file.base, &file.ours, &file.theirs];
    if stages.into_iter().flatten().any(|s| s.mode == GITLINK_MODE) {
        return Err(submodule(path));
    }
    let changed = || RepoError::ConflictChanged(path.to_string());
    if file.worktree_oid.as_deref() != expected {
        return Err(changed());
    }
    let (eol, regions, ours_no_final_newline, theirs_no_final_newline) = match &file.text {
        ConflictText::Regions {
            eol,
            regions,
            ours_no_final_newline,
            theirs_no_final_newline,
            ..
        } => (
            *eol,
            regions.clone(),
            *ours_no_final_newline,
            *theirs_no_final_newline,
        ),
        ConflictText::Unavailable { .. } => {
            return Err(RepoError::ConflictUnsupported(format!(
                "{path} has no text view; take a side or mark it resolved"
            )))
        }
    };
    // The bytes the regions came from; the file must not have changed in between.
    let full = resolve_worktree_path(Path::new(&repo.id()), path)?;
    let raw = std::fs::read(full).map_err(|_| changed())?;
    let g = repo.gix();
    if Some(bytes_oid(&g, &raw)?) != file.worktree_oid {
        return Err(changed());
    }
    Ok(TextTarget {
        raw,
        eol,
        regions,
        ours_no_final_newline,
        theirs_no_final_newline,
    })
}

/// The file's line break: `\r\n` for a CRLF file, else `\n`.
fn line_break(eol: Eol) -> &'static str {
    if eol == Eol::Crlf {
        "\r\n"
    } else {
        "\n"
    }
}

/// The Common texts verbatim and the chosen side of each conflict (`choices` has one
/// entry per conflict). `Both` is ours then theirs, with the file's line break between
/// them when ours is non-empty and lacks a final one.
fn compose(regions: &[Region], choices: &[HunkChoice], eol: Eol) -> String {
    let mut out = String::new();
    let mut choices = choices.iter();
    for region in regions {
        match region {
            Region::Common { text } => out.push_str(text),
            Region::Conflict { ours, theirs, .. } => match choices.next() {
                Some(HunkChoice::Ours) => out.push_str(ours),
                Some(HunkChoice::Theirs) => out.push_str(theirs),
                Some(HunkChoice::Both) => {
                    out.push_str(ours);
                    if !ours.is_empty() && !ours.ends_with('\n') {
                        out.push_str(line_break(eol));
                    }
                    out.push_str(theirs);
                }
                None => {}
            },
        }
    }
    out
}

/// The side whose text ends the composed result when `region` is the file's last
/// region and resolves to `choice`: `None` when that is not a conflict or its chosen
/// text is empty (the result then ends with earlier text, or is empty).
fn ending_side(region: &Region, choice: HunkChoice) -> Option<Side> {
    let Region::Conflict { ours, theirs, .. } = region else {
        return None;
    };
    let ours = (!ours.is_empty()).then_some(Side::Ours);
    let theirs = (!theirs.is_empty()).then_some(Side::Theirs);
    match choice {
        HunkChoice::Ours => ours,
        HunkChoice::Theirs => theirs,
        HunkChoice::Both => theirs.or(ours),
    }
}

/// `text` with every bare `\n` (one not already preceded by `\r`) turned into `\r\n`;
/// an existing `\r\n` stays as it is.
fn to_crlf(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 16);
    let mut prev = None;
    for c in text.chars() {
        if c == '\n' && prev != Some('\r') {
            out.push('\r');
        }
        out.push(c);
        prev = Some(c);
    }
    out
}

/// Removes one trailing `\r\n` or `\n`.
fn strip_line_break(text: &mut String) {
    if text.ends_with("\r\n") {
        text.truncate(text.len() - 2);
    } else if text.ends_with('\n') {
        text.truncate(text.len() - 1);
    }
}

/// The plan replacing the conflicted file's `old_raw` bytes with `new_raw`:
/// `git apply --whitespace=nowarn -` of a whole-file patch in git form, then
/// `git add -A -- <path>`. `conflictUnsupported` when git would not write `new_raw`
/// back byte for byte.
fn replace_plan(
    repo: &Repo,
    path: &str,
    old_raw: &[u8],
    new_raw: &[u8],
) -> Result<OpPlan, RepoError> {
    let g = repo.gix();
    let unsupported = |why: String| RepoError::ConflictUnsupported(format!("{path}: {why}"));
    let old = to_git_form(&g, path, old_raw).map_err(unsupported)?;
    let new = to_git_form(&g, path, new_raw).map_err(unsupported)?;
    check_round_trip(repo, path, new_raw, &new).map_err(unsupported)?;
    let patch = replace_file_patch(path, &old, &new);
    let mut invocations = vec![invocation(
        &["apply", "--whitespace=nowarn", "-"],
        Some(patch),
    )];
    invocations.extend(path_commands(&["add", "-A"], &[path.to_string()]));
    Ok(resolve_plan(invocations))
}

/// Resolves `path` with one choice per conflict region, in file order. The new bytes
/// are the Common texts verbatim plus each chosen side (see [`HunkChoice`]); when the
/// file ends in a conflict and the stage of the side whose (non-empty) text ends the
/// result (theirs for `Both`, or ours when theirs' text is empty) has no final newline,
/// the line break git added inside the markers is dropped, so the result equals that
/// stage byte for byte.
///
/// `conflictChanged` when the file is no longer `expected` (its working-tree blob id)
/// or the region count is not `choices.len()`; `conflictUnsupported` for a gitlink or a
/// file without a text view (whole-file actions only).
pub fn plan_resolve_hunks(
    repo: &Repo,
    path: &str,
    choices: &[HunkChoice],
    expected: Option<&str>,
) -> Result<OpPlan, RepoError> {
    let target = text_target(repo, path, expected)?;
    let conflicts = target
        .regions
        .iter()
        .filter(|r| matches!(r, Region::Conflict { .. }))
        .count();
    if conflicts != choices.len() {
        return Err(RepoError::ConflictChanged(path.to_string()));
    }
    let mut new = compose(&target.regions, choices, target.eol);
    if let (Some(region), Some(&last)) = (target.regions.last(), choices.last()) {
        let strip = match ending_side(region, last) {
            Some(Side::Ours) => target.ours_no_final_newline,
            Some(Side::Theirs) => target.theirs_no_final_newline,
            None => false,
        };
        if strip {
            strip_line_break(&mut new);
        }
    }
    replace_plan(repo, path, &target.raw, new.as_bytes())
}

/// Resolves `path` to `text`: when the file's line endings are CRLF, every bare `\n`
/// becomes `\r\n` (an existing `\r\n` stays); otherwise the text is kept as given.
/// The same checks and invocations as [`plan_resolve_hunks`].
pub fn plan_resolve_text(
    repo: &Repo,
    path: &str,
    text: &str,
    expected: Option<&str>,
) -> Result<OpPlan, RepoError> {
    let target = text_target(repo, path, expected)?;
    let new = if target.eol == Eol::Crlf {
        to_crlf(text)
    } else {
        text.to_string()
    };
    replace_plan(repo, path, &target.raw, new.as_bytes())
}

/// `git rebase --continue` (an `OpKind::Merge` plan: hooks run). Refused before git
/// runs: `notRebasing` with no rebase in progress, `conflictsRemain` while a path is
/// still conflicted, and `unstagedChanges` when a tracked file has unstaged changes
/// (git would report those as unresolved conflicts). No editor opens: every git child
/// gets `GIT_EDITOR=:`.
pub fn plan_rebase_continue(repo: &Repo) -> Result<OpPlan, RepoError> {
    if operation(&repo.gix()) != RepoOperation::Rebasing {
        return Err(RepoError::NotRebasing);
    }
    let st = status_without_upstream(repo)?;
    if !st.conflicted.is_empty() {
        return Err(RepoError::ConflictsRemain);
    }
    if !st.unstaged.is_empty() {
        return Err(RepoError::UnstagedChanges);
    }
    Ok(OpPlan::single(
        OpKind::Merge,
        invocation(&["rebase", "--continue"], None),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn common(text: &str) -> Region {
        Region::Common { text: text.into() }
    }

    fn conflict(ours: &str, theirs: &str) -> Region {
        Region::Conflict {
            ours: ours.into(),
            base: None,
            theirs: theirs.into(),
            ours_label: "HEAD".into(),
            theirs_label: "feat".into(),
        }
    }

    #[test]
    fn compose_takes_common_text_and_the_chosen_sides() {
        let regions = [
            common("a\n"),
            conflict("o1\n", "t1\n"),
            common("b\n"),
            conflict("o2\n", "t2\n"),
        ];
        use HunkChoice::*;
        assert_eq!(
            compose(&regions, &[Ours, Theirs], Eol::Lf),
            "a\no1\nb\nt2\n"
        );
        assert_eq!(
            compose(&regions, &[Both, Both], Eol::Lf),
            "a\no1\nt1\nb\no2\nt2\n"
        );
    }

    #[test]
    fn both_inserts_the_file_line_break_after_an_unterminated_ours() {
        use HunkChoice::*;
        let regions = [conflict("o", "t\r\n")];
        assert_eq!(compose(&regions, &[Both], Eol::Crlf), "o\r\nt\r\n");
        assert_eq!(compose(&regions, &[Both], Eol::Mixed), "o\nt\r\n");
        let empty_ours = [conflict("", "t\n")];
        assert_eq!(compose(&empty_ours, &[Both], Eol::Lf), "t\n");
    }

    #[test]
    fn the_last_non_empty_chosen_text_ends_the_result() {
        use HunkChoice::*;
        let both = conflict("o\n", "t\n");
        assert_eq!(ending_side(&both, Ours), Some(Side::Ours));
        assert_eq!(ending_side(&both, Theirs), Some(Side::Theirs));
        assert_eq!(ending_side(&both, Both), Some(Side::Theirs));
        let theirs_empty = conflict("o\n", "");
        assert_eq!(ending_side(&theirs_empty, Both), Some(Side::Ours));
        assert_eq!(ending_side(&theirs_empty, Theirs), None);
        let ours_empty = conflict("", "t\n");
        assert_eq!(ending_side(&ours_empty, Ours), None);
        assert_eq!(ending_side(&conflict("", ""), Both), None);
        assert_eq!(ending_side(&common("c\n"), Both), None);
    }

    #[test]
    fn to_crlf_converts_only_bare_line_feeds() {
        assert_eq!(to_crlf("a\nb\r\nc\n"), "a\r\nb\r\nc\r\n");
        assert_eq!(to_crlf("\n\r\n\n"), "\r\n\r\n\r\n");
        assert_eq!(to_crlf("x\ry"), "x\ry");
        assert_eq!(to_crlf(""), "");
    }

    #[test]
    fn strip_removes_exactly_one_line_break() {
        for (input, want) in [("a\r\n", "a"), ("a\n\n", "a\n"), ("a", "a"), ("", "")] {
            let mut s = input.to_string();
            strip_line_break(&mut s);
            assert_eq!(s, want, "{input:?}");
        }
    }
}
