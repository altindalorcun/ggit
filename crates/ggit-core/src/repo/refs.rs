//! Snapshot of a repository's references, read with gitoxide.

use super::{head_state, HeadState, RepoError};
use gix::bstr::ByteSlice;
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use ts_rs::TS;

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RefsSnapshot {
    /// HEAD as of this snapshot, so the UI never derives it from a stale summary.
    pub head: HeadState,
    pub local: Vec<LocalBranch>,
    pub remotes: Vec<RemoteGroup>,
    pub tags: Vec<TagRef>,
    pub stashes: Vec<StashEntry>,
    /// The operation (merge, rebase, ...) in progress, from the git dir's state files.
    pub operation: RepoOperation,
    /// Distinct paths with unmerged index stages.
    pub conflicted_count: u32,
}

/// What the repository is in the middle of.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum RepoOperation {
    None,
    Merging,
    Rebasing,
    CherryPicking,
    Reverting,
    Bisecting,
    ApplyingMailbox,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LocalBranch {
    pub name: String,
    pub target: String,
    /// Short name of the upstream remote-tracking branch, e.g. `origin/main`.
    pub upstream: Option<String>,
    pub is_head: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RemoteGroup {
    pub remote: String,
    /// Its remote-tracking branches; empty for a configured remote not fetched yet.
    pub branches: Vec<RemoteBranch>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RemoteBranch {
    /// Branch name without the remote prefix.
    pub name: String,
    pub full_name: String,
    pub target: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TagRef {
    pub name: String,
    /// Peeled commit id.
    pub target: String,
    pub annotated: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StashEntry {
    pub index: u32,
    pub message: String,
    pub target: String,
}

fn git_err(e: impl std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// Refs that cannot be read or peeled (dangling targets, broken symrefs) are
/// skipped so one broken ref does not hide all others.
pub(super) fn read(repo: &gix::Repository) -> Result<RefsSnapshot, RepoError> {
    let head_name = repo
        .head_name()
        .map_err(git_err)?
        .map(|n| n.as_bstr().to_string());
    let platform = repo.references().map_err(git_err)?;

    let mut local: Vec<LocalBranch> = local_branches(repo, &platform)?
        .into_iter()
        .map(|b| LocalBranch {
            is_head: head_name.as_deref() == Some(b.full_name.as_str()),
            name: b.name,
            target: b.target.to_string(),
            upstream: b.upstream,
        })
        .collect();
    local.sort_by(|a, b| a.name.cmp(&b.name));

    let remote_names = remote_names_longest_first(repo);
    let mut groups: BTreeMap<String, Vec<RemoteBranch>> = BTreeMap::new();
    for r in platform.remote_branches().map_err(git_err)? {
        let Ok(mut r) = r else { continue };
        let short = r.name().shorten().to_string();
        let configured = split_remote_branch(&remote_names, &short);
        let Some((remote, name)) = configured else {
            continue;
        };
        if name == "HEAD" {
            continue;
        }
        let Ok(target) = r.peel_to_id() else { continue };
        let target = target.to_string();
        groups
            .entry(remote.to_string())
            .or_default()
            .push(RemoteBranch {
                name: name.to_string(),
                full_name: short.clone(),
                target,
            });
    }
    // A configured remote is listed even before its first fetch (push and remove need it).
    for name in &remote_names {
        groups.entry(name.clone()).or_default();
    }
    let remotes = groups
        .into_iter()
        .map(|(remote, mut branches)| {
            branches.sort_by(|a, b| a.name.cmp(&b.name));
            RemoteGroup { remote, branches }
        })
        .collect();

    let mut tags = Vec::new();
    for r in platform.tags().map_err(git_err)? {
        let Ok(mut r) = r else { continue };
        let name = r.name().shorten().to_string();
        let annotated = r.target().try_id().is_some_and(|id| {
            repo.find_object(id)
                .is_ok_and(|o| o.kind == gix::object::Kind::Tag)
        });
        let Ok(target) = r.peel_to_id() else { continue };
        let target = target.to_string();
        tags.push(TagRef {
            name,
            target,
            annotated,
        });
    }
    tags.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(RefsSnapshot {
        head: head_state(repo)?,
        local,
        remotes,
        tags,
        stashes: stashes(repo)?,
        operation: operation(repo),
        conflicted_count: conflicted_count(repo)?,
    })
}

/// A readable local branch and its configured upstream.
pub(super) struct BranchTip {
    pub full_name: String,
    pub name: String,
    pub target: gix::ObjectId,
    /// Short name of the upstream, e.g. `origin/main`.
    pub upstream: Option<String>,
    /// What the upstream ref peels to; `None` when it is missing or unreadable.
    pub upstream_id: Option<gix::ObjectId>,
}

/// Local branches that peel, with their upstreams; reads refs only, never history.
pub(super) fn local_branches(
    repo: &gix::Repository,
    platform: &gix::reference::iter::Platform<'_>,
) -> Result<Vec<BranchTip>, RepoError> {
    let mut out = Vec::new();
    for r in platform.local_branches().map_err(git_err)? {
        let Ok(mut r) = r else { continue };
        let full_name = r.name().as_bstr().to_string();
        let name = r.name().shorten().to_string();
        let Ok(target) = r.peel_to_id() else { continue };
        let target = target.detach();
        let tracking = repo
            .branch_remote_tracking_ref_name(r.name(), gix::remote::Direction::Fetch)
            .and_then(Result::ok);
        let upstream = tracking.as_ref().map(|n| n.shorten().to_string());
        let upstream_id = tracking
            .and_then(|n| repo.try_find_reference(n.as_ref()).ok().flatten())
            .and_then(|mut u| u.peel_to_id().ok())
            .map(gix::Id::detach);
        out.push(BranchTip {
            full_name,
            name,
            target,
            upstream,
            upstream_id,
        });
    }
    Ok(out)
}

/// Configured remote names, longest first, so `team/alpha` wins over `team`.
pub(crate) fn remote_names_longest_first(repo: &gix::Repository) -> Vec<String> {
    let mut names: Vec<String> = repo
        .remote_names()
        .into_iter()
        .map(|n| n.to_string())
        .collect();
    names.sort_by_key(|n| std::cmp::Reverse(n.len()));
    names
}

/// Splits a short remote-tracking name (`origin/feature/x`) into the remote and the
/// branch name: the longest configured remote prefix, else the text before the first `/`.
pub(crate) fn split_remote_branch<'a>(
    remote_names: &'a [String],
    short: &'a str,
) -> Option<(&'a str, &'a str)> {
    remote_names
        .iter()
        .find_map(|r| {
            short
                .strip_prefix(r.as_str())
                .and_then(|rest| rest.strip_prefix('/'))
                .map(|name| (r.as_str(), name))
        })
        .or_else(|| short.split_once('/'))
}

pub(crate) fn operation(repo: &gix::Repository) -> RepoOperation {
    use gix::state::InProgress as P;
    match repo.state() {
        None => RepoOperation::None,
        Some(P::ApplyMailbox | P::ApplyMailboxRebase) => RepoOperation::ApplyingMailbox,
        Some(P::Merge) => RepoOperation::Merging,
        Some(P::Rebase | P::RebaseInteractive) => RepoOperation::Rebasing,
        Some(P::CherryPick | P::CherryPickSequence) => RepoOperation::CherryPicking,
        Some(P::Revert | P::RevertSequence) => RepoOperation::Reverting,
        Some(P::Bisect) => RepoOperation::Bisecting,
    }
}

pub(crate) fn conflicted_count(repo: &gix::Repository) -> Result<u32, RepoError> {
    if repo.is_bare() {
        return Ok(0);
    }
    let index = repo.index_or_empty().map_err(git_err)?;
    let paths: HashSet<&gix::bstr::BStr> = index
        .entries()
        .iter()
        .filter(|e| e.flags.stage() != gix::index::entry::Stage::Unconflicted)
        .map(|e| e.path(&index))
        .collect();
    u32::try_from(paths.len()).map_err(git_err)
}

/// The stash reflog, newest first: `(index, message, stash commit id)`.
pub(crate) fn stash_log(
    repo: &gix::Repository,
) -> Result<Vec<(u32, String, gix::ObjectId)>, RepoError> {
    let Some(stash) = repo.try_find_reference("refs/stash").map_err(git_err)? else {
        return Ok(Vec::new());
    };
    let mut log = stash.log_iter();
    let Some(iter) = log.rev().map_err(git_err)? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for (i, line) in iter.enumerate() {
        let line = line.map_err(git_err)?;
        out.push((
            u32::try_from(i).map_err(git_err)?,
            line.message.to_str_lossy().into_owned(),
            line.new_oid,
        ));
    }
    Ok(out)
}

fn stashes(repo: &gix::Repository) -> Result<Vec<StashEntry>, RepoError> {
    Ok(stash_log(repo)?
        .into_iter()
        .map(|(index, message, id)| StashEntry {
            index,
            message,
            target: id.to_string(),
        })
        .collect())
}
