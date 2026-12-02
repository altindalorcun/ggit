//! Working-tree status (reads via gitoxide).

use crate::repo::{HeadState, Repo, RepoError};
use gix::index::entry::Mode;
use gix::status::index_worktree::Item;
use gix::status::plumbing::index_as_worktree::{Change, EntryStatus};
use serde::Serialize;
use ts_rs::TS;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum StatusKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Typechange,
    Untracked,
    Conflicted,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StatusEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub kind: StatusKind,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkingStatus {
    pub head: HeadState,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<StatusEntry>,
    pub unstaged: Vec<StatusEntry>,
    pub untracked: Vec<StatusEntry>,
    pub conflicted: Vec<StatusEntry>,
    /// Entries git would refresh in the index (stat changed, content unchanged); the app
    /// may run `git update-index --refresh` when this is set. gix only exposes whether any
    /// such entries exist, not how many.
    pub needs_index_refresh: bool,
    pub is_clean: bool,
}

/// Computes the working-tree status: tree-to-index (staged), index-to-worktree
/// (unstaged), untracked files (one per file) and conflicts, plus ahead/behind
/// against the upstream. Matches `git status --porcelain=v2 --untracked-files=all`.
pub fn status(repo: &Repo) -> Result<WorkingStatus, RepoError> {
    let mut st = status_without_upstream(repo)?;
    (st.upstream, st.ahead, st.behind) = upstream_counts(&repo.gix(), &st.head)?;
    Ok(st)
}

/// [`status`] without the upstream and its counts (which walk history).
pub(crate) fn status_without_upstream(repo: &Repo) -> Result<WorkingStatus, RepoError> {
    let git = |e: &dyn std::fmt::Display| RepoError::Git(e.to_string());
    let gix = repo.gix();
    if gix.is_bare() {
        return Err(RepoError::Bare(repo.id()));
    }
    let head = crate::repo::head_state(&gix)?;

    let platform = gix
        .status(gix::progress::Discard)
        .map_err(|e| git(&e))?
        .untracked_files(gix::status::UntrackedFiles::Files)
        // Worktree-side renames are not detected, like git's porcelain.
        .index_worktree_rewrites(None)
        .index_worktree_submodules(gix::status::Submodule::AsConfigured { check_dirty: true });
    let mut iter = platform.into_iter(None).map_err(|e| git(&e))?;

    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();
    let mut conflicted = Vec::new();
    for item in iter.by_ref() {
        match item.map_err(|e| git(&e))? {
            gix::status::Item::TreeIndex(change) => {
                staged.push(tree_index_entry(change));
            }
            gix::status::Item::IndexWorktree(item) => match item {
                Item::Modification {
                    rela_path, status, ..
                } => {
                    let kind = match status {
                        EntryStatus::Conflict { .. } => StatusKind::Conflicted,
                        EntryStatus::Change(Change::Removed) => StatusKind::Deleted,
                        EntryStatus::Change(Change::Type { .. }) => StatusKind::Typechange,
                        EntryStatus::Change(_) => StatusKind::Modified,
                        EntryStatus::IntentToAdd => StatusKind::Added,
                        EntryStatus::NeedsUpdate(_) => continue,
                    };
                    let entry = StatusEntry {
                        path: rela_path.to_string(),
                        old_path: None,
                        kind,
                    };
                    if kind == StatusKind::Conflicted {
                        conflicted.push(entry);
                    } else {
                        unstaged.push(entry);
                    }
                }
                Item::DirectoryContents { entry, .. } => {
                    if entry.status == gix::dir::entry::Status::Untracked {
                        let mut path = entry.rela_path.to_string();
                        if entry.disk_kind == Some(gix::dir::entry::Kind::Repository) {
                            path.push('/');
                        }
                        untracked.push(StatusEntry {
                            path,
                            old_path: None,
                            kind: StatusKind::Untracked,
                        });
                    }
                }
                // Rewrite tracking is disabled above.
                Item::Rewrite { .. } => {}
            },
        }
    }

    // The iterator absorbs stat-only updates (`NeedsUpdate`) and remembers them.
    let needs_index_refresh = iter.outcome_mut().is_some_and(|o| o.has_changes());

    // A conflicted path is reported only as conflicted.
    if !conflicted.is_empty() {
        let paths: std::collections::HashSet<&str> =
            conflicted.iter().map(|c| c.path.as_str()).collect();
        staged.retain(|e| !paths.contains(e.path.as_str()));
        unstaged.retain(|e| !paths.contains(e.path.as_str()));
    }
    for list in [&mut staged, &mut unstaged, &mut untracked, &mut conflicted] {
        list.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
        list.dedup_by(|a, b| a.path == b.path && a.kind == b.kind);
    }

    let is_clean =
        staged.is_empty() && unstaged.is_empty() && untracked.is_empty() && conflicted.is_empty();
    Ok(WorkingStatus {
        head,
        upstream: None,
        ahead: 0,
        behind: 0,
        staged,
        unstaged,
        untracked,
        conflicted,
        needs_index_refresh,
        is_clean,
    })
}

/// 0 = regular file, 1 = symlink, 2 = submodule.
fn type_class(mode: Mode) -> u8 {
    if mode.is_submodule() {
        2
    } else if mode == Mode::SYMLINK {
        1
    } else {
        0
    }
}

fn tree_index_entry(change: gix::diff::index::Change) -> StatusEntry {
    use gix::diff::index::Change as C;
    let (path, old_path, kind) = match change {
        C::Addition { location, .. } => (location.to_string(), None, StatusKind::Added),
        C::Deletion { location, .. } => (location.to_string(), None, StatusKind::Deleted),
        C::Modification {
            location,
            previous_entry_mode,
            entry_mode,
            ..
        } => {
            let kind = if type_class(previous_entry_mode) != type_class(entry_mode) {
                StatusKind::Typechange
            } else {
                StatusKind::Modified
            };
            (location.to_string(), None, kind)
        }
        C::Rewrite {
            source_location,
            location,
            copy,
            ..
        } => {
            if copy {
                (location.to_string(), None, StatusKind::Added)
            } else {
                (
                    location.to_string(),
                    Some(source_location.to_string()),
                    StatusKind::Renamed,
                )
            }
        }
    };
    StatusEntry {
        path,
        old_path,
        kind,
    }
}

/// Upstream short name plus (ahead, behind) of HEAD against it; `(None, 0, 0)` when
/// HEAD is not a branch with a configured, existing upstream.
fn upstream_counts(
    repo: &gix::Repository,
    head: &HeadState,
) -> Result<(Option<String>, u32, u32), RepoError> {
    let git = |e: &dyn std::fmt::Display| RepoError::Git(e.to_string());
    let HeadState::Branch {
        name,
        target: Some(target),
    } = head
    else {
        return Ok((None, 0, 0));
    };
    let full = format!("refs/heads/{name}");
    let Ok(full_name) = <&gix::refs::FullNameRef>::try_from(full.as_str()) else {
        return Ok((None, 0, 0));
    };
    let Some(Ok(tracking)) =
        repo.branch_remote_tracking_ref_name(full_name, gix::remote::Direction::Fetch)
    else {
        return Ok((None, 0, 0));
    };
    let short = tracking.as_ref().shorten().to_string();
    let Some(mut reference) = repo
        .try_find_reference(tracking.as_ref())
        .map_err(|e| git(&e))?
    else {
        // Upstream configured but gone: git still names it, with no counts.
        return Ok((Some(short), 0, 0));
    };
    let up = reference.peel_to_id().map_err(|e| git(&e))?.detach();
    let head_id = gix::ObjectId::from_hex(target.as_bytes()).map_err(|e| git(&e))?;
    let count = |tip: gix::ObjectId, hidden: gix::ObjectId| -> Result<u32, RepoError> {
        let mut n = 0u32;
        for info in repo
            .rev_walk([tip])
            .with_hidden([hidden])
            .all()
            .map_err(|e| git(&e))?
        {
            info.map_err(|e| git(&e))?;
            n += 1;
        }
        Ok(n)
    };
    Ok((Some(short), count(head_id, up)?, count(up, head_id)?))
}
