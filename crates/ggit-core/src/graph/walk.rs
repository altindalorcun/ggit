//! Walk of every commit reachable from the repository's refs, in the order of
//! `git log --all --date-order` (stash excluded).
//!
//! Mirrors git's algorithm (revision.c `limit_list` + commit.c
//! `sort_in_topological_order` with `REV_SORT_BY_COMMIT_DATE`):
//! 1. Discovery: a max-heap on committer time (FIFO on ties) seeded with the
//!    tips in ref-name order followed by HEAD; popping a commit enqueues its
//!    unseen parents. The pop order is git's "original list" order.
//! 2. Kahn's topological sort with a max-heap on committer time (FIFO on
//!    ties): the initial work set is every commit without children, inserted
//!    in original-list order; a parent is enqueued once all its children have
//!    been emitted.

use crate::repo::{Repo, RepoError};
use gix::bstr::ByteSlice;
use gix::objs::{CommitRef, Find};
use gix::ObjectId;
use serde::Serialize;
use std::cmp::Reverse;
use std::collections::BinaryHeap;
use ts_rs::TS;

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct CommitInfo {
    pub id: String,
    pub parents: Vec<String>,
    pub summary: String,
    pub author_name: String,
    pub author_email: String,
    /// Unix seconds.
    #[ts(type = "number")]
    pub author_time: i64,
}

/// Ref namespaces whose tips are shown in the graph (HEAD is added separately).
const TIP_PREFIXES: [&[u8]; 3] = [b"refs/heads/", b"refs/remotes/", b"refs/tags/"];

fn git_err(e: impl std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// A decoded commit. `parents` is a range into `Walker::parent_ids` during
/// discovery and into `Walker::parent_idx` once resolved.
struct Node {
    id: ObjectId,
    commit_time: i64,
    parents: (u32, u32),
    summary: String,
    author_name: String,
    author_email: String,
    author_time: i64,
}

/// Heap entry ordered by commit time, then by insertion order (earlier first).
type HeapEntry = (i64, Reverse<u32>, u32);

struct Walker<'r> {
    repo: &'r gix::Repository,
    buf: Vec<u8>,
    shallow: Option<gix::shallow::Commits>,
    index: gix::hashtable::HashMap<ObjectId, u32>,
    nodes: Vec<Node>,
    /// Flat parent storage, as node indices once resolved.
    parent_ids: Vec<ObjectId>,
    parent_idx: Vec<u32>,
    /// Discovery heap.
    queue: BinaryHeap<HeapEntry>,
    seq: u32,
}

impl<'r> Walker<'r> {
    fn new(repo: &'r gix::Repository) -> Result<Self, RepoError> {
        Ok(Walker {
            repo,
            buf: Vec::new(),
            shallow: repo.shallow_commits().map_err(git_err)?,
            index: Default::default(),
            nodes: Vec::new(),
            parent_ids: Vec::new(),
            parent_idx: Vec::new(),
            queue: BinaryHeap::new(),
            seq: 0,
        })
    }

    fn is_shallow(&self, id: &ObjectId) -> bool {
        self.shallow
            .as_ref()
            .is_some_and(|s| s.binary_search(id).is_ok())
    }

    /// Decodes `id` if it is an unseen commit and queues it for discovery.
    /// Returns `Ok(false)` if the object is missing or not a commit.
    fn visit(&mut self, id: ObjectId) -> Result<bool, RepoError> {
        if self.index.contains_key(&id) {
            return Ok(true);
        }
        let shallow = self.is_shallow(&id);
        let Some(data) = self
            .repo
            .objects
            .try_find(&id, &mut self.buf)
            .map_err(git_err)?
        else {
            return Ok(false);
        };
        if data.kind != gix::object::Kind::Commit {
            return Ok(false);
        }
        let commit = CommitRef::from_bytes(data.data, self.repo.object_hash())
            .map_err(|e| RepoError::Git(format!("commit {id}: {e}")))?;
        let start = self.parent_ids.len() as u32;
        if !shallow {
            self.parent_ids.extend(commit.parents());
        }
        let end = self.parent_ids.len() as u32;
        let author = commit.author().map_err(git_err)?;
        let committer = commit.committer().map_err(git_err)?;
        let node = Node {
            id,
            commit_time: committer.seconds(),
            parents: (start, end),
            summary: commit.message().summary().to_str_lossy().into_owned(),
            author_name: author.name.to_str_lossy().into_owned(),
            author_email: author.email.to_str_lossy().into_owned(),
            author_time: author.seconds(),
        };
        let idx = self.nodes.len() as u32;
        self.queue.push((node.commit_time, Reverse(self.seq), idx));
        self.seq += 1;
        self.nodes.push(node);
        self.index.insert(id, idx);
        Ok(true)
    }

    /// Discovers every commit reachable from `tips`; returns node indices in
    /// discovery (git "original list") order.
    fn discover(&mut self, tips: &[ObjectId]) -> Result<Vec<u32>, RepoError> {
        for &tip in tips {
            self.visit(tip)?;
        }
        let mut order = Vec::new();
        while let Some((_, _, idx)) = self.queue.pop() {
            order.push(idx);
            let (start, end) = self.nodes[idx as usize].parents;
            for p in start..end {
                self.visit(self.parent_ids[p as usize])?;
            }
        }
        // Resolve parents to indices. Parents that are missing from the object
        // database (or are not commits) were never indexed and are dropped.
        let mut parent_idx = Vec::with_capacity(self.parent_ids.len());
        for node in &mut self.nodes {
            let (start, end) = node.parents;
            let new_start = parent_idx.len() as u32;
            for pid in &self.parent_ids[start as usize..end as usize] {
                if let Some(&i) = self.index.get(pid) {
                    parent_idx.push(i);
                }
            }
            node.parents = (new_start, parent_idx.len() as u32);
        }
        self.parent_idx = parent_idx;
        Ok(order)
    }

    fn parents_of(&self, idx: u32) -> &[u32] {
        let (start, end) = self.nodes[idx as usize].parents;
        &self.parent_idx[start as usize..end as usize]
    }

    /// Kahn's sort by commit date; `order` is the discovery order.
    fn topo_sort(&self, order: &[u32]) -> Vec<u32> {
        let mut indegree = vec![0u32; self.nodes.len()];
        for &p in &self.parent_idx {
            indegree[p as usize] += 1;
        }
        let mut heap: BinaryHeap<HeapEntry> = BinaryHeap::new();
        let mut seq = 0u32;
        let mut push = |heap: &mut BinaryHeap<HeapEntry>, idx: u32| {
            heap.push((self.nodes[idx as usize].commit_time, Reverse(seq), idx));
            seq += 1;
        };
        for &idx in order {
            if indegree[idx as usize] == 0 {
                push(&mut heap, idx);
            }
        }
        let mut out = Vec::with_capacity(self.nodes.len());
        while let Some((_, _, idx)) = heap.pop() {
            for &p in self.parents_of(idx) {
                indegree[p as usize] -= 1;
                if indegree[p as usize] == 0 {
                    push(&mut heap, p);
                }
            }
            out.push(idx);
        }
        out
    }
}

/// Tip commits: local branches, remote-tracking branches and tags in ref-name
/// order (as `git log --all` sees them), then HEAD. Refs that cannot be read
/// or peeled are skipped so one broken ref does not hide the whole graph.
fn tips(repo: &gix::Repository) -> Result<Vec<ObjectId>, RepoError> {
    let platform = repo.references().map_err(git_err)?;
    let mut tips = Vec::new();
    for r in platform.all().map_err(git_err)? {
        let Ok(mut r) = r else { continue };
        let name = r.name().as_bstr();
        if !TIP_PREFIXES.iter().any(|p| name.starts_with(p)) {
            continue;
        }
        if let Ok(id) = r.peel_to_id() {
            tips.push(id.detach());
        }
    }
    if let Ok(id) = repo.head_id() {
        tips.push(id.detach());
    }
    Ok(tips)
}

/// Every commit reachable from local branches, remote-tracking branches,
/// tags and HEAD, in `git log --all --date-order` order.
pub fn walk_all(repo: &Repo) -> Result<Vec<CommitInfo>, RepoError> {
    let repo = repo.gix();
    let tips = tips(&repo)?;
    let mut walker = Walker::new(&repo)?;
    let order = walker.discover(&tips)?;
    let sorted = walker.topo_sort(&order);

    let parent_idx = std::mem::take(&mut walker.parent_idx);
    let ids: Vec<ObjectId> = walker.nodes.iter().map(|n| n.id).collect();
    let mut nodes: Vec<Option<Node>> = walker.nodes.into_iter().map(Some).collect();
    let mut out = Vec::with_capacity(sorted.len());
    for idx in sorted {
        let Some(node) = nodes[idx as usize].take() else {
            continue;
        };
        let (start, end) = node.parents;
        out.push(CommitInfo {
            id: node.id.to_string(),
            parents: parent_idx[start as usize..end as usize]
                .iter()
                .map(|&p| ids[p as usize].to_string())
                .collect(),
            summary: node.summary,
            author_name: node.author_name,
            author_email: node.author_email,
            author_time: node.author_time,
        });
    }
    Ok(out)
}
