//! How far each local branch is from its upstream: a separate, memoized read, because
//! counting walks history and can take seconds on branches far apart.

use super::refs::local_branches;
use super::{Repo, RepoError};
use crate::refs::count_exclusive;
use gix::ObjectId;
use serde::Serialize;
use std::collections::HashMap;
use ts_rs::TS;

/// Above this many local branches with upstreams, only HEAD's branch is counted.
const BRANCH_LIMIT: usize = 200;
/// Most `(tip, upstream)` pairs a [`DivergenceCache`] keeps; a full cache starts over.
pub const DIVERGENCE_CACHE_CAP: usize = 4096;

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BranchDivergence {
    /// Local branch name.
    pub name: String,
    /// Short name of the upstream remote-tracking branch, e.g. `origin/main`.
    pub upstream: Option<String>,
    /// Commits on this branch not on its upstream, capped at 10,000 (a capped value
    /// means "at least 10,000"). `None` when there is no upstream, the upstream ref is
    /// missing, walking history failed, or the repository has more than 200 local
    /// branches with upstreams and this is not HEAD's branch.
    pub ahead: Option<u32>,
    /// Commits on the upstream not on this branch; same cap and `None` rules as `ahead`.
    pub behind: Option<u32>,
}

/// Ahead/behind counts by `(tip, upstream)`: the counts of a pair never change, so a
/// session keeps one cache for its lifetime.
#[derive(Default, Debug)]
pub struct DivergenceCache {
    map: HashMap<(ObjectId, ObjectId), (u32, u32)>,
    walks: u64,
}

impl DivergenceCache {
    /// History walks this cache has started (two per counted pair); a test seam.
    pub fn walks(&self) -> u64 {
        self.walks
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn clear(&mut self) {
        self.map.clear();
    }

    /// The counts for `(tip, upstream)`, walking only on a miss. A walk error is not
    /// cached (the object may appear later) and gives `None`.
    fn counts(
        &mut self,
        repo: &gix::Repository,
        tip: ObjectId,
        upstream: ObjectId,
    ) -> Option<(u32, u32)> {
        if let Some(hit) = self.map.get(&(tip, upstream)) {
            return Some(*hit);
        }
        self.walks += 2;
        let counts = (
            count_exclusive(repo, tip, [upstream]).ok()?,
            count_exclusive(repo, upstream, [tip]).ok()?,
        );
        if self.map.len() >= DIVERGENCE_CACHE_CAP {
            self.map.clear();
        }
        self.map.insert((tip, upstream), counts);
        Some(counts)
    }
}

impl Repo {
    /// Every readable local branch, sorted by name, with its ahead/behind counts.
    pub fn branch_divergence(
        &self,
        cache: &mut DivergenceCache,
    ) -> Result<Vec<BranchDivergence>, RepoError> {
        let repo = self.gix();
        let git = |e: &dyn std::fmt::Display| RepoError::Git(e.to_string());
        let head_name = repo
            .head_name()
            .map_err(|e| git(&e))?
            .map(|n| n.as_bstr().to_string());
        let platform = repo.references().map_err(|e| git(&e))?;
        let branches = local_branches(&repo, &platform)?;
        let limited = branches.iter().filter(|b| b.upstream_id.is_some()).count() > BRANCH_LIMIT;
        let mut out: Vec<BranchDivergence> = branches
            .into_iter()
            .map(|b| {
                let is_head = head_name.as_deref() == Some(b.full_name.as_str());
                let counts = match b.upstream_id {
                    Some(up) if !limited || is_head => cache.counts(&repo, b.target, up),
                    _ => None,
                };
                BranchDivergence {
                    name: b.name,
                    upstream: b.upstream,
                    ahead: counts.map(|c| c.0),
                    behind: counts.map(|c| c.1),
                }
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }
}
