//! Snapshot of a repository's references, read with gitoxide.

use super::RepoError;
use gix::bstr::ByteSlice;
use serde::Serialize;
use std::collections::BTreeMap;
use ts_rs::TS;

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct RefsSnapshot {
    pub local: Vec<LocalBranch>,
    pub remotes: Vec<RemoteGroup>,
    pub tags: Vec<TagRef>,
    pub stashes: Vec<StashEntry>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct LocalBranch {
    pub name: String,
    pub target: String,
    /// Short name of the upstream remote-tracking branch, e.g. `origin/main`.
    pub upstream: Option<String>,
    pub is_head: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct RemoteGroup {
    pub remote: String,
    pub branches: Vec<RemoteBranch>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct RemoteBranch {
    /// Branch name without the remote prefix.
    pub name: String,
    pub full_name: String,
    pub target: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct TagRef {
    pub name: String,
    /// Peeled commit id.
    pub target: String,
    pub annotated: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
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

    let mut local = Vec::new();
    for r in platform.local_branches().map_err(git_err)? {
        let Ok(mut r) = r else { continue };
        let full = r.name().as_bstr().to_string();
        let name = r.name().shorten().to_string();
        let Ok(target) = r.peel_to_id() else { continue };
        let target = target.to_string();
        let upstream = repo
            .branch_remote_tracking_ref_name(r.name(), gix::remote::Direction::Fetch)
            .and_then(Result::ok)
            .map(|n| n.shorten().to_string());
        local.push(LocalBranch {
            name,
            target,
            upstream,
            is_head: head_name.as_deref() == Some(full.as_str()),
        });
    }
    local.sort_by(|a, b| a.name.cmp(&b.name));

    let mut groups: BTreeMap<String, Vec<RemoteBranch>> = BTreeMap::new();
    for r in platform.remote_branches().map_err(git_err)? {
        let Ok(mut r) = r else { continue };
        let short = r.name().shorten().to_string();
        let Some((remote, name)) = short.split_once('/') else {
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
        local,
        remotes,
        tags,
        stashes: stashes(repo)?,
    })
}

fn stashes(repo: &gix::Repository) -> Result<Vec<StashEntry>, RepoError> {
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
        out.push(StashEntry {
            index: u32::try_from(i).map_err(git_err)?,
            message: line.message.to_str_lossy().into_owned(),
            target: line.new_oid.to_string(),
        });
    }
    Ok(out)
}
