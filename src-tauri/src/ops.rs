//! Working-copy reads and plan-based writes of open sessions. Plain Rust (no Tauri
//! types).
//!
//! Security boundary: the UI never sends git arguments. A `plan_*` call validates its
//! input, builds an [`OpPlan`] in the backend and stores it under a random id; the UI
//! only sees a preview ([`OpPlanView`]) and can run a stored plan once, within
//! [`PLAN_TTL`], by id ([`Sessions::run_plan`]). Network plans run streamed, under the
//! repository's network lock (see [`crate::netops`]); the mergetool runs streamed too,
//! under the write lock alone.

use crate::askpass::AskpassServer;
use crate::netops::NetOp;
use crate::session::{blocking, AppError, InvalidateScope, RepoSession, Sessions};
use ggit_core::cli::{GitCli, GitInvocation};
use ggit_core::conflict::{conflict_file, operation_state, ConflictFile, OperationState};
use ggit_core::diff::{worktree_diff, DiffSide, FileDiff, Hunk, LineKind};
use ggit_core::error::ErrorKind;
use ggit_core::error::GitError;
use ggit_core::ops::{
    self, classify_error, CheckoutTarget, CommandView, HunkChoice, MergetoolConfig, OpKind, OpPlan,
    PullMode, RiskyConsequence, Side,
};
use ggit_core::refs::{check_ref_name, ref_path_clash, RefKind};
use ggit_core::repo::{Repo, RepoError};
use ggit_core::status::{self, WorkingStatus};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use ts_rs::TS;

/// How long an issued plan stays runnable.
pub const PLAN_TTL: Duration = Duration::from_secs(5 * 60);
/// Git timeout of a commit plan: hooks can be slow.
pub const COMMIT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Least time between two `git update-index --refresh` runs of one session.
pub const INDEX_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
/// Longest backoff between index refreshes that keep leaving stat-only changes behind.
pub const INDEX_REFRESH_MAX_INTERVAL: Duration = Duration::from_secs(10 * 60);
/// Git timeout of one index refresh.
pub const INDEX_REFRESH_TIMEOUT: Duration = Duration::from_secs(10);
/// Most plans one session keeps; issuing more evicts the oldest.
pub const MAX_PLANS: usize = 64;

/// What the Command Preview (and the Risky Action dialog) shows before a write.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct OpPlanView {
    /// Pass to `run_plan`; valid once, for five minutes.
    pub plan_id: String,
    pub commands: Vec<CommandView>,
    pub risky: Option<RiskyConsequence>,
}

/// Result of a successful `run_plan`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ExecResult {
    /// Session generation after the write's invalidation (also sent as `repo-changed`).
    #[ts(type = "number")]
    pub generation: u64,
}

/// What a checkout switches to; maps 1:1 onto the core [`CheckoutTarget`].
#[derive(Deserialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export)]
pub enum CheckoutTargetDto {
    /// An existing local branch.
    Local { name: String },
    /// A remote-tracking branch by short name (`origin/feat`).
    Remote { full_name: String },
    /// A commit, as a detached HEAD.
    Detached { oid: String },
}

impl From<CheckoutTargetDto> for CheckoutTarget {
    fn from(t: CheckoutTargetDto) -> Self {
        match t {
            CheckoutTargetDto::Local { name } => CheckoutTarget::Local { name },
            CheckoutTargetDto::Remote { full_name } => CheckoutTarget::Remote { full_name },
            CheckoutTargetDto::Detached { oid } => CheckoutTarget::Detached { oid },
        }
    }
}

/// Which namespace a name is checked for.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RefNameKind {
    Branch,
    Tag,
}

/// Answer of the `check_ref_name` read.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RefNameCheck {
    /// The name is valid for the kind.
    pub ok: bool,
    /// Why not (a stable code such as `leadingDash`).
    pub reason: Option<String>,
    /// A branch (or tag) of that name already exists, or one clashes with it by path
    /// (`reason` is then `pathClash`).
    pub exists: bool,
    /// The existing name it clashes with: `a` for `a/b`, or `a/b` for `a`.
    pub clash: Option<String>,
}

/// A whole-file index or working-tree operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathOp {
    Stage,
    Unstage,
    Discard,
}

/// A single-hunk operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HunkOp {
    /// Stage a hunk of the `Unstaged` or `Untracked` diff.
    Stage(DiffSide),
    /// Unstage a hunk of the `Staged` diff.
    Unstage,
    /// Discard a hunk of the `Unstaged` diff.
    Discard,
}

impl HunkOp {
    fn side(self) -> DiffSide {
        match self {
            HunkOp::Stage(side) => side,
            HunkOp::Unstage => DiffSide::Staged,
            HunkOp::Discard => DiffSide::Unstaged,
        }
    }
}

/// What `run_plan` re-checks before executing a stored plan.
#[derive(Clone, Debug)]
pub(crate) enum Fingerprint {
    None,
    /// An amend rewrites the commit HEAD named when it was planned (`None`: unborn);
    /// HEAD must still name it.
    Head(Option<String>),
    /// The path plan is rebuilt (validation included) and must run the same commands;
    /// e.g. an untracked file replaced by a directory must not reach `git clean`.
    Paths {
        op: PathOp,
        paths: Vec<String>,
    },
    /// The hunk patch is rebuilt from the current files and must equal the stored one
    /// byte for byte.
    Hunk {
        op: HunkOp,
        path: String,
        index: usize,
    },
    /// Every ref (a full name or `"HEAD"`) must still name the expected object id
    /// (`None`: absent or unborn), HEAD must still be on the same branch (or detached;
    /// skipped when `head` is `None`, for plans that do not depend on HEAD),
    /// and rebuilding `action` must give the same commands and risk: git resolves
    /// names at run time, so a new tag or a changed unique-commit count alters the plan
    /// even when every pinned id is unchanged.
    Refs {
        pins: Vec<(String, Option<String>)>,
        head: Option<String>,
        action: RefsAction,
    },
    /// The stash plan is rebuilt and must be the same: the stash at `index` must still
    /// be `id` (another push shifts every index) and no merge, rebase, ... may have
    /// started.
    Stash {
        op: StashOp,
        index: u32,
        id: String,
    },
    /// The abort plan is rebuilt and must be the same: a merge is still in progress and
    /// the files it would reset are as many as the preview said.
    MergeAbort,
    /// Like `MergeAbort`, for a rebase.
    RebaseAbort,
    /// The plan is rebuilt from the current repository (its configuration included) and
    /// must be the same; nothing is pinned.
    Rebuild(RefsAction),
    /// The conflict resolution is rebuilt from the current index and files and must run
    /// the same commands, stdin (a text plan's patch) included.
    Conflict(ConflictAction),
    /// HEAD must still name the commit it named at the preview (`None`: unborn), and
    /// `git rebase --continue` is rebuilt and must be the same: no path is conflicted
    /// and none has unstaged changes.
    RebaseContinue {
        head: Option<String>,
    },
    /// The mergetool plan for `path` is rebuilt (the configured tool and the conflict
    /// re-checked) and must be the same.
    Mergetool {
        path: String,
        /// The tool the user picked in Settings; `None` follows git's configuration.
        tool: Option<String>,
    },
}

/// The parameters of a conflict resolution; [`build_conflict_plan`] builds it.
#[derive(Clone, Debug)]
pub(crate) enum ConflictAction {
    TakeSide {
        paths: Vec<String>,
        side: Side,
    },
    MarkResolved(Vec<String>),
    Hunks {
        path: String,
        choices: Vec<HunkChoice>,
        expected: Option<String>,
    },
    Text {
        path: String,
        text: String,
        expected: Option<String>,
    },
}

impl ConflictAction {
    /// The path of a text plan (per-conflict choices or edited text), whose content the
    /// UI showed; `None` for whole-file plans.
    fn text_path(&self) -> Option<&str> {
        match self {
            ConflictAction::Hunks { path, .. } | ConflictAction::Text { path, .. } => Some(path),
            ConflictAction::TakeSide { .. } | ConflictAction::MarkResolved(_) => None,
        }
    }
}

fn build_conflict_plan(repo: &Repo, action: &ConflictAction) -> Result<OpPlan, RepoError> {
    match action {
        ConflictAction::TakeSide { paths, side } => ops::plan_take_side(repo, paths, *side),
        ConflictAction::MarkResolved(paths) => ops::plan_mark_resolved(repo, paths),
        ConflictAction::Hunks {
            path,
            choices,
            expected,
        } => ops::plan_resolve_hunks(repo, path, choices, expected.as_deref()),
        ConflictAction::Text {
            path,
            text,
            expected,
        } => ops::plan_resolve_text(repo, path, text, expected.as_deref()),
    }
}

/// Builds a conflict resolution and the fingerprint that rebuilds it before it runs.
fn conflict_plan(repo: &Repo, action: ConflictAction) -> Result<(OpPlan, Fingerprint), RepoError> {
    let plan = build_conflict_plan(repo, &action)?;
    Ok((plan, Fingerprint::Conflict(action)))
}

/// The parameters of an Action whose plan depends on refs; [`build_refs_plan`] builds it.
#[derive(Clone, Debug)]
pub(crate) enum RefsAction {
    CreateBranch {
        name: String,
        start: String,
        checkout: bool,
    },
    Checkout(CheckoutTarget),
    RenameBranch {
        old: String,
        new: String,
    },
    DeleteBranch(String),
    CreateTag {
        name: String,
        target: String,
        message: Option<String>,
    },
    DeleteTag(String),
    StashPush {
        message: Option<String>,
        include_untracked: bool,
    },
    Merge(String),
    Pull(PullMode),
    Push {
        remote: Option<String>,
        force_with_lease: bool,
    },
    AddRemote {
        name: String,
        url: String,
    },
    RemoveRemote(String),
    RememberPull {
        rebase: bool,
    },
}

fn build_refs_plan(repo: &Repo, action: &RefsAction) -> Result<OpPlan, RepoError> {
    match action {
        RefsAction::CreateBranch {
            name,
            start,
            checkout,
        } => ops::plan_create_branch(repo, name, start, *checkout),
        RefsAction::Checkout(t) => ops::plan_checkout(repo, t.clone()),
        RefsAction::RenameBranch { old, new } => ops::plan_rename_branch(repo, old, new),
        RefsAction::DeleteBranch(name) => ops::plan_delete_branch(repo, name),
        RefsAction::CreateTag {
            name,
            target,
            message,
        } => ops::plan_create_tag(repo, name, target, message.as_deref()),
        RefsAction::DeleteTag(name) => ops::plan_delete_tag(repo, name),
        RefsAction::StashPush {
            message,
            include_untracked,
        } => ops::plan_stash_push(repo, message.as_deref(), *include_untracked),
        RefsAction::Merge(source) => ops::plan_merge(repo, source),
        RefsAction::Pull(mode) => ops::plan_pull(repo, *mode),
        RefsAction::Push {
            remote,
            force_with_lease,
        } => ops::plan_push(repo, remote.as_deref(), *force_with_lease),
        RefsAction::AddRemote { name, url } => ops::plan_add_remote(repo, name, url),
        RefsAction::RemoveRemote(name) => ops::plan_remove_remote(repo, name),
        RefsAction::RememberPull { rebase } => ops::plan_remember_pull(repo, *rebase),
    }
}

/// Which stash operation to plan.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StashOp {
    Apply,
    Pop,
    Drop,
}

struct StoredPlan<F> {
    plan: OpPlan,
    created_at: Instant,
    /// Insertion order, for evicting the oldest plan.
    seq: u64,
    fingerprint: F,
}

/// A plan taken out of the registry to run.
pub(crate) struct TakenPlan<F> {
    pub(crate) plan: OpPlan,
    pub(crate) created_at: Instant,
    /// What is checked again before it runs.
    pub(crate) fingerprint: F,
}

/// Plans issued by one session (or, for clone and init, by the app), each runnable once
/// within [`PLAN_TTL`]. Expired entries are dropped whenever the registry is touched.
pub(crate) struct PlanRegistry<F = Fingerprint> {
    inner: Mutex<Plans<F>>,
}

impl<F> Default for PlanRegistry<F> {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Plans {
                map: HashMap::new(),
                next_seq: 0,
            }),
        }
    }
}

struct Plans<F> {
    map: HashMap<String, StoredPlan<F>>,
    next_seq: u64,
}

fn expired(created_at: Instant, now: Instant) -> bool {
    now.saturating_duration_since(created_at) >= PLAN_TTL
}

impl<F> PlanRegistry<F> {
    fn lock(&self) -> std::sync::MutexGuard<'_, Plans<F>> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Stores `plan` and returns its new id: a random (v4) UUID, which carries 122
    /// random bits, as 32 hex digits. At most [`MAX_PLANS`] are kept; the oldest goes.
    pub(crate) fn insert(&self, plan: OpPlan, fingerprint: F, now: Instant) -> String {
        let id = format!("{:032x}", uuid::Uuid::new_v4().as_u128());
        let mut plans = self.lock();
        plans.map.retain(|_, p| !expired(p.created_at, now));
        while plans.map.len() >= MAX_PLANS {
            let oldest = plans
                .map
                .iter()
                .min_by_key(|(_, p)| p.seq)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => plans.map.remove(&k),
                None => break,
            };
        }
        let seq = plans.next_seq;
        plans.next_seq += 1;
        plans.map.insert(
            id.clone(),
            StoredPlan {
                plan,
                created_at: now,
                seq,
                fingerprint,
            },
        );
        id
    }

    /// Removes and returns the plan `id` unless it is unknown or expired.
    pub(crate) fn take(&self, id: &str, now: Instant) -> Option<TakenPlan<F>> {
        let mut plans = self.lock();
        plans.map.retain(|_, p| !expired(p.created_at, now));
        plans.map.remove(id).map(|p| TakenPlan {
            plan: p.plan,
            created_at: p.created_at,
            fingerprint: p.fingerprint,
        })
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.lock().map.len()
    }
}

/// When the background index refresh may run next. The interval starts at
/// [`INDEX_REFRESH_INTERVAL`]; each time status still reports stat-only changes after a
/// successful refresh (racily clean files, a filesystem git cannot fix), it doubles, up
/// to [`INDEX_REFRESH_MAX_INTERVAL`]; a status without them resets it.
#[derive(Debug)]
pub(crate) struct RefreshBackoff {
    last: Option<Instant>,
    interval: Duration,
    /// A refresh succeeded since the last status.
    succeeded: bool,
}

impl Default for RefreshBackoff {
    fn default() -> Self {
        Self {
            last: None,
            interval: INDEX_REFRESH_INTERVAL,
            succeeded: false,
        }
    }
}

impl RefreshBackoff {
    /// Claims the next refresh if it is due at `now`.
    fn try_start(&mut self, now: Instant) -> bool {
        if self
            .last
            .is_some_and(|t| now.saturating_duration_since(t) < self.interval)
        {
            return false;
        }
        self.last = Some(now);
        true
    }

    fn succeeded(&mut self) {
        self.succeeded = true;
    }

    /// Records a status result.
    fn observed(&mut self, needs_refresh: bool) {
        if !needs_refresh {
            self.interval = INDEX_REFRESH_INTERVAL;
        } else if self.succeeded {
            self.interval = (self.interval * 2).min(INDEX_REFRESH_MAX_INTERVAL);
        }
        self.succeeded = false;
    }
}

/// Outcome of [`RepoSession::refresh_index_if_due`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IndexRefresh {
    /// A write holds the lock; skipped.
    Busy,
    /// The last refresh started less than the current backoff interval ago; skipped.
    Throttled,
    /// git refreshed the index; it changed, so the worktree was invalidated.
    Ran,
    /// git ran but left the index as it was; nothing invalidated.
    Unchanged,
    /// git could not run or refused; nothing invalidated.
    Failed,
}

/// The runner a plan executes with: commands that run hooks (commit, switch, merge, and
/// the path checkouts of a conflict resolution, which run `post-checkout`) get
/// [`COMMIT_TIMEOUT`]. Streamed kinds (network, mergetool) never reach it: they run
/// without a wall clock, through `run_streaming` ([`NetOp::run`]).
fn runner_for(plan: &OpPlan, cli: &GitCli) -> GitCli {
    match plan.kind {
        OpKind::Commit | OpKind::Checkout | OpKind::Merge | OpKind::Resolve => {
            cli.clone().with_timeout(COMMIT_TIMEOUT)
        }
        OpKind::Paths
        | OpKind::Apply
        | OpKind::Branch
        | OpKind::Tag
        | OpKind::Stash
        | OpKind::Remote
        | OpKind::Fetch
        | OpKind::Pull
        | OpKind::Push
        | OpKind::Clone
        | OpKind::Init
        | OpKind::Identity
        | OpKind::Mergetool => cli.clone(),
    }
}

/// A failed execution as the UI sees it: a recognized git failure keeps its kind.
pub(crate) fn exec_error(kind: OpKind, e: GitError) -> AppError {
    if let GitError::Failed { stderr, .. } = &e {
        if let Some(kind) = classify_error(kind, stderr) {
            return AppError::Op {
                kind,
                message: e.to_string(),
            };
        }
    }
    AppError::Git(e)
}

/// Checks that each path has a change `op` acts on in the current status, so a plan
/// never silently does nothing:
/// - stage: unstaged or untracked;
/// - unstage: staged (a staged rename also by its old path);
/// - discard: unstaged or untracked (a staged new file with working-tree edits is
///   unstaged too).
fn check_in_status(st: &WorkingStatus, op: PathOp, paths: &[String]) -> Result<(), RepoError> {
    let allowed: HashSet<&str> = match op {
        PathOp::Stage | PathOp::Discard => st
            .unstaged
            .iter()
            .chain(&st.untracked)
            .map(|e| e.path.as_str())
            .collect(),
        PathOp::Unstage => st
            .staged
            .iter()
            .flat_map(|e| std::iter::once(e.path.as_str()).chain(e.old_path.as_deref()))
            .collect(),
    };
    // The paths are valid (`ops::plan_*` checked them); the UI's status is stale.
    match paths.iter().find(|p| !allowed.contains(p.as_str())) {
        Some(p) => Err(RepoError::PathNotChanged(format!("{p:?}"))),
        None => Ok(()),
    }
}

fn plan_changed() -> AppError {
    AppError::PlanExpired("the files changed since the preview; review it again".into())
}

fn head_moved() -> AppError {
    AppError::PlanExpired("HEAD moved since the preview; review it again".into())
}

/// The commit HEAD names now; `None` while it is unborn.
fn head_id(repo: &Repo) -> Result<Option<String>, RepoError> {
    let git = |e: &dyn std::fmt::Display| RepoError::Git(e.to_string());
    repo.gix()
        .head()
        .map_err(|e| git(&e))?
        .try_peel_to_id()
        .map(|id| id.map(|id| id.to_string()))
        .map_err(|e| git(&e))
}

/// The object id the ref names now: HEAD's commit for `"HEAD"`, else the ref's own
/// target (a tag object stays unpeeled, so a re-tag is noticed); `None` when absent.
fn ref_value(repo: &Repo, name: &str) -> Result<Option<String>, RepoError> {
    if name == "HEAD" {
        return head_id(repo);
    }
    let git = |e: &dyn std::fmt::Display| RepoError::Git(e.to_string());
    let gix = repo.gix();
    let found = gix.try_find_reference(name).map_err(|e| git(&e))?;
    Ok(found.and_then(|r| r.target().try_id().map(|id| id.to_string())))
}

/// HEAD's branch (full ref name) or `"detached"`.
fn head_symbolic(repo: &Repo) -> Result<String, RepoError> {
    let name = repo
        .gix()
        .head_name()
        .map_err(|e| RepoError::Git(e.to_string()))?;
    Ok(name.map_or_else(|| "detached".to_string(), |n| n.as_bstr().to_string()))
}

/// Pins what `names` name and where HEAD points right now, then builds the plan: taking
/// the pins first means anything that changes in between fails `verify`. HEAD's branch
/// is recorded only with `pin_head`, for plans that depend on where HEAD is.
fn refs_plan(
    repo: &Repo,
    names: &[&str],
    action: RefsAction,
    pin_head: bool,
) -> Result<(OpPlan, Fingerprint), RepoError> {
    let pins = names
        .iter()
        .map(|n| Ok((n.to_string(), ref_value(repo, n)?)))
        .collect::<Result<_, RepoError>>()?;
    let head = pin_head.then(|| head_symbolic(repo)).transpose()?;
    let plan = build_refs_plan(repo, &action)?;
    Ok((plan, Fingerprint::Refs { pins, head, action }))
}

/// A plan rebuilt and compared before it runs, nothing pinned.
fn rebuilt_plan(repo: &Repo, action: RefsAction) -> Result<(OpPlan, Fingerprint), RepoError> {
    let plan = build_refs_plan(repo, &action)?;
    Ok((plan, Fingerprint::Rebuild(action)))
}

/// What a push of HEAD's branch pins: HEAD (its oid; `verify` also keeps its branch)
/// and the remote-tracking refs it may push to or lease against, its upstream's and,
/// for an explicit `remote`, `refs/remotes/<remote>/<branch>`. A pinned ref that does
/// not exist stays pinned as absent.
fn push_pins(repo: &Repo, remote: Option<&str>) -> Result<Vec<String>, RepoError> {
    let mut names = vec!["HEAD".to_string()];
    if let Some(branch) = repo.refs()?.local.into_iter().find(|b| b.is_head) {
        names.extend(branch.upstream.map(|u| format!("refs/remotes/{u}")));
        names.extend(remote.map(|r| format!("refs/remotes/{r}/{}", branch.name)));
    }
    names.dedup();
    Ok(names)
}

/// `start` or `target` as the ref it names, or nothing for an (immutable) object id.
fn ref_of(spec: &str) -> Option<&str> {
    spec.starts_with("refs/").then_some(spec)
}

fn build_path_plan(repo: &Repo, op: PathOp, paths: &[String]) -> Result<OpPlan, RepoError> {
    let plan = match op {
        PathOp::Stage => ops::plan_stage(repo, paths)?,
        PathOp::Unstage => ops::plan_unstage(repo, paths)?,
        PathOp::Discard => ops::plan_discard(repo, paths)?,
    };
    check_in_status(&status::status(repo)?, op, paths)?;
    Ok(plan)
}

fn build_hunk_plan(repo: &Repo, op: HunkOp, path: &str, index: usize) -> Result<OpPlan, RepoError> {
    match op {
        HunkOp::Stage(side) => ops::plan_stage_hunk(repo, path, side, index),
        HunkOp::Unstage => ops::plan_unstage_hunk(repo, path, index),
        HunkOp::Discard => ops::plan_discard_hunk(repo, path, index),
    }
}

fn file_changed(path: &str, why: &str) -> RepoError {
    RepoError::HunkUnavailable(format!(
        "{path}: the file changed ({why}); refresh and try again"
    ))
}

/// A hunk's lines as the diff view shows them: kind and text without the line end.
fn shown_lines(hunk: &Hunk) -> Vec<(LineKind, String)> {
    hunk.lines
        .iter()
        .map(|l| (l.kind, l.text.clone()))
        .collect()
}

/// The lines of a single-hunk patch, in [`shown_lines`]' form.
fn patch_lines(patch: &[u8]) -> Vec<(LineKind, String)> {
    let mut lines = patch.split(|&b| b == b'\n');
    // Skip the file header, through the hunk header.
    for line in lines.by_ref() {
        if line.starts_with(b"@@ ") {
            break;
        }
    }
    lines
        .filter_map(|line| {
            let (kind, text) = match line.split_first()? {
                (b' ', rest) => (LineKind::Context, rest),
                (b'-', rest) => (LineKind::Del, rest),
                (b'+', rest) => (LineKind::Add, rest),
                // `\ No newline at end of file`
                _ => return None,
            };
            let text = text.strip_suffix(b"\r").unwrap_or(text);
            Some((kind, String::from_utf8_lossy(text).into_owned()))
        })
        .collect()
}

fn patch_of(plan: &OpPlan) -> &[u8] {
    plan.invocations
        .first()
        .and_then(|i| i.stdin.as_deref())
        .unwrap_or_default()
}

/// Builds the hunk plan only if hunk `index` of the current diff is still the one the
/// UI showed: its header must equal `expected_header` and its lines must be exactly the
/// patch's lines.
fn build_checked_hunk_plan(
    repo: &Repo,
    op: HunkOp,
    path: &str,
    index: usize,
    expected_header: &str,
) -> Result<OpPlan, RepoError> {
    let diff = worktree_diff(repo, path, op.side())?;
    let shown = match diff.hunks.get(index) {
        Some(h) if h.header == expected_header => h,
        Some(_) => return Err(file_changed(path, "the hunk moved")),
        None => return Err(file_changed(path, "the hunk is gone")),
    };
    let plan = build_hunk_plan(repo, op, path, index)?;
    ensure_shown(path, shown, &plan)?;
    Ok(plan)
}

/// The plan's patch must hold exactly the lines of the hunk the diff showed.
fn ensure_shown(path: &str, shown: &Hunk, plan: &OpPlan) -> Result<(), RepoError> {
    if patch_lines(patch_of(plan)) == shown_lines(shown) {
        Ok(())
    } else {
        Err(file_changed(path, "the hunk's lines differ"))
    }
}

/// Rebuilds a stored plan from the current files; it must run the same commands. A hunk
/// that changed is `hunkUnavailable`, a path plan that changed `planExpired`.
fn verify(repo: &Repo, fingerprint: &Fingerprint, stored: &OpPlan) -> Result<(), AppError> {
    match fingerprint {
        Fingerprint::None => Ok(()),
        Fingerprint::Head(planned) => match head_id(repo) {
            Ok(now) if now == *planned => Ok(()),
            _ => Err(head_moved()),
        },
        Fingerprint::Paths { op, paths } => match build_path_plan(repo, *op, paths) {
            Ok(rebuilt) if rebuilt.invocations == stored.invocations => Ok(()),
            _ => Err(plan_changed()),
        },
        Fingerprint::Hunk { op, path, index } => match build_hunk_plan(repo, *op, path, *index) {
            Ok(rebuilt) if rebuilt.invocations == stored.invocations => Ok(()),
            Ok(_) => Err(file_changed(path, "the hunk is different now").into()),
            Err(e) => Err(file_changed(path, &e.to_string()).into()),
        },
        Fingerprint::Refs { pins, head, action } => {
            if head.is_some() && head_symbolic(repo).ok().as_ref() != head.as_ref() {
                return Err(head_moved());
            }
            for (name, id) in pins {
                match ref_value(repo, name) {
                    Ok(now) if now == *id => {}
                    _ if name == "HEAD" => return Err(head_moved()),
                    _ => return Err(refs_moved(name)),
                }
            }
            match build_refs_plan(repo, action) {
                Ok(r) if r.invocations == stored.invocations && r.risky == stored.risky => Ok(()),
                _ => Err(plan_changed()),
            }
        }
        Fingerprint::Stash { op, index, id } => match build_stash_plan(repo, *op, *index, id) {
            Ok(r) if r.invocations == stored.invocations && r.risky == stored.risky => Ok(()),
            Err(e @ RepoError::OperationInProgress(_)) => Err(e.into()),
            _ => Err(AppError::PlanExpired(
                "the stash list changed since the preview; review it again".into(),
            )),
        },
        Fingerprint::MergeAbort => match ops::plan_merge_abort(repo) {
            Ok(r) if r.invocations == stored.invocations && r.risky == stored.risky => Ok(()),
            Ok(_) => Err(AppError::PlanExpired(
                "the merge's changes differ from the preview; review it again".into(),
            )),
            Err(_) => Err(AppError::PlanExpired(
                "no merge is in progress any more; review it again".into(),
            )),
        },
        Fingerprint::RebaseAbort => match ops::plan_rebase_abort(repo) {
            Ok(r) if r.invocations == stored.invocations && r.risky == stored.risky => Ok(()),
            Ok(_) => Err(AppError::PlanExpired(
                "the rebase's changes differ from the preview; review it again".into(),
            )),
            Err(_) => Err(AppError::PlanExpired(
                "no rebase is in progress any more; review it again".into(),
            )),
        },
        Fingerprint::Rebuild(action) => match build_refs_plan(repo, action) {
            Ok(r) if r.invocations == stored.invocations && r.risky == stored.risky => Ok(()),
            Err(e @ RepoError::OperationInProgress(_)) => Err(e.into()),
            _ => Err(AppError::PlanExpired(
                "the repository changed since the preview; review it again".into(),
            )),
        },
        Fingerprint::Conflict(action) => match build_conflict_plan(repo, action) {
            Ok(r) if r.invocations == stored.invocations && r.risky == stored.risky => Ok(()),
            // The UI showed this file's text; what would be written now differs.
            Ok(_) => match action.text_path() {
                Some(path) => Err(RepoError::ConflictChanged(path.to_string()).into()),
                None => Err(plan_changed()),
            },
            // A precise refusal (`conflictChanged`, `notConflicted` once the file was
            // resolved elsewhere, `conflictUnsupported`, ...) keeps its kind.
            Err(e) => Err(rebuild_refusal(e)),
        },
        Fingerprint::RebaseContinue { head } => {
            if head_id(repo).ok().as_ref() != Some(head) {
                return Err(head_moved());
            }
            match ops::plan_rebase_continue(repo) {
                Ok(r) if r.invocations == stored.invocations && r.risky == stored.risky => Ok(()),
                Ok(_) => Err(AppError::PlanExpired(
                    "the rebase changed since the preview; review it again".into(),
                )),
                Err(e) => Err(rebuild_refusal(e)),
            }
        }
        Fingerprint::Mergetool { path, tool } => {
            match ops::plan_mergetool(repo, path, tool.as_deref()) {
                Ok(r) if r.invocations == stored.invocations => Ok(()),
                Ok(_) => Err(AppError::PlanExpired(
                    "the mergetool configuration changed since the preview; review it again".into(),
                )),
                Err(e) => Err(rebuild_refusal(e)),
            }
        }
    }
}

/// A rebuild that failed: a domain refusal keeps its kind (it says more than
/// `planExpired`); a failure to read the repository is `planExpired`.
fn rebuild_refusal(e: RepoError) -> AppError {
    match e {
        RepoError::Git(_) => AppError::PlanExpired(
            "the repository changed since the preview; review it again".into(),
        ),
        e => e.into(),
    }
}

fn build_stash_plan(repo: &Repo, op: StashOp, index: u32, id: &str) -> Result<OpPlan, RepoError> {
    match op {
        StashOp::Apply => ops::plan_stash_apply(repo, index, id),
        StashOp::Pop => ops::plan_stash_pop(repo, index, id),
        StashOp::Drop => ops::plan_stash_drop(repo, index, id),
    }
}

fn refs_moved(name: &str) -> AppError {
    AppError::PlanExpired(format!("{name} changed since the preview; review it again"))
}

/// What a finished plan invalidates. Success: a branch, tag, fetch or push plan moves
/// only refs; a checkout, merge (rebase continue included), stash, commit or pull, and a
/// conflict resolution or mergetool run (the conflicted count is read with refs), refs
/// and the worktree; index plans the worktree; remote configuration refs and config.
/// Clone and init belong to no open repository and invalidate nothing. Failure: the
/// worktree (git may have touched it), plus refs after a conflict, where git left a merge
/// or stash state behind, after a failed or cancelled fetch or pull, which may have
/// updated some remote-tracking refs, and after any mergetool run (whether the file is
/// still conflicted is only certain once git has finished).
fn invalidation_for(kind: OpKind, outcome: Result<(), ErrorKind>) -> InvalidateScope {
    let (refs, worktree, config) = match outcome {
        Ok(()) => match kind {
            OpKind::Paths | OpKind::Apply => (false, true, false),
            OpKind::Branch | OpKind::Tag | OpKind::Fetch | OpKind::Push => (true, false, false),
            OpKind::Commit
            | OpKind::Checkout
            | OpKind::Merge
            | OpKind::Stash
            | OpKind::Pull
            | OpKind::Resolve
            | OpKind::Mergetool => (true, true, false),
            OpKind::Remote => (true, false, true),
            OpKind::Clone | OpKind::Init | OpKind::Identity => (false, false, false),
        },
        Err(e) => (
            matches!(e, ErrorKind::MergeConflict | ErrorKind::StashConflict)
                || matches!(kind, OpKind::Fetch | OpKind::Pull | OpKind::Mergetool),
            true,
            false,
        ),
    };
    InvalidateScope {
        refs,
        worktree,
        config,
    }
}

impl RepoSession {
    fn issue(&self, plan: OpPlan, fingerprint: Fingerprint) -> OpPlanView {
        let commands = plan.view();
        let risky = plan.risky.clone();
        let plan_id = self.plans.insert(plan, fingerprint, self.now());
        OpPlanView {
            plan_id,
            commands,
            risky,
        }
    }

    fn refresh_backoff(&self) -> std::sync::MutexGuard<'_, RefreshBackoff> {
        self.index_refresh
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Best-effort `git update-index -q --refresh` (so stat-only changes stop costing
    /// every status a content check), throttled by [`RefreshBackoff`] and never while a
    /// write runs. Only a refresh that changed the index file invalidates the worktree;
    /// errors stay silent.
    pub(crate) async fn refresh_index_if_due(self: &Arc<Self>, cli: &GitCli) -> IndexRefresh {
        let Ok(_write) = self.write_lock.try_lock() else {
            return IndexRefresh::Busy;
        };
        if !self.refresh_backoff().try_start(self.now()) {
            return IndexRefresh::Throttled;
        }
        let Ok(repo) = self.repo() else {
            return IndexRefresh::Failed;
        };
        let index = repo.gix().index_path();
        let stamp = || {
            std::fs::metadata(&index)
                .ok()
                .map(|m| (m.modified().ok(), m.len()))
        };
        let before = stamp();
        let cli = cli.clone().with_timeout(INDEX_REFRESH_TIMEOUT);
        #[cfg(test)]
        self.hooks
            .refresh_timeouts
            .lock()
            .unwrap()
            .push(cli.timeout());
        // `-q` must come first: `--refresh` runs as soon as it is parsed.
        let inv = GitInvocation {
            args: ["update-index", "-q", "--refresh"]
                .map(String::from)
                .to_vec(),
            stdin: None,
        };
        match cli.run_in_repo(&self.root, &inv, Some(&self.id())).await {
            // Exit 1 only reports files that really changed; the index was still refreshed.
            Ok(out) if out.exit_code == 0 || out.exit_code == 1 => {
                self.refresh_backoff().succeeded();
                if stamp() == before {
                    return IndexRefresh::Unchanged;
                }
                let scope = InvalidateScope {
                    worktree: true,
                    ..InvalidateScope::default()
                };
                match self.invalidate(scope).await {
                    Ok(_) => IndexRefresh::Ran,
                    Err(_) => IndexRefresh::Failed,
                }
            }
            _ => IndexRefresh::Failed,
        }
    }
}

impl Sessions {
    /// Working-tree status. When gix saw stat-only changes and `cli` is given, a
    /// throttled index refresh starts in the background; this never waits for it.
    pub async fn status(
        &self,
        id: &str,
        cli: Option<Arc<GitCli>>,
    ) -> Result<WorkingStatus, AppError> {
        let session = self.get(id)?;
        let repo = session.repo()?;
        let st = blocking(move || status::status(&repo)).await?;
        session.refresh_backoff().observed(st.needs_index_refresh);
        if st.needs_index_refresh {
            if let Some(cli) = cli {
                tokio::spawn(async move { session.refresh_index_if_due(&cli).await });
            }
        }
        Ok(st)
    }

    pub async fn worktree_diff(
        &self,
        id: &str,
        path: String,
        side: DiffSide,
    ) -> Result<FileDiff, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || worktree_diff(&repo, &path, side)).await
    }

    /// Plans staging, unstaging or discarding whole files. Every path must be valid
    /// (`invalidPath`) and have a change of the right kind in the current status
    /// (`pathNotChanged` otherwise: the UI's status is stale).
    pub async fn plan_paths(
        &self,
        id: &str,
        op: PathOp,
        paths: Vec<String>,
    ) -> Result<OpPlanView, AppError> {
        let session = self.get(id)?;
        let repo = session.repo()?;
        let p = paths.clone();
        let plan = blocking(move || build_path_plan(&repo, op, &p)).await?;
        Ok(session.issue(plan, Fingerprint::Paths { op, paths }))
    }

    /// Plans one hunk operation. `expected_header` is the `Hunk.header` the UI showed;
    /// when hunk `index` of the current diff is no longer that hunk the plan is refused
    /// (`hunkUnavailable`), and `run_plan` refuses it too if the file changes before it
    /// runs.
    pub async fn plan_hunk(
        &self,
        id: &str,
        op: HunkOp,
        path: String,
        index: usize,
        expected_header: String,
    ) -> Result<OpPlanView, AppError> {
        let session = self.get(id)?;
        let repo = session.repo()?;
        let p = path.clone();
        let plan =
            blocking(move || build_checked_hunk_plan(&repo, op, &p, index, &expected_header))
                .await?;
        Ok(session.issue(plan, Fingerprint::Hunk { op, path, index }))
    }

    /// Plans a commit. An amend remembers the HEAD it was planned against; `run_plan`
    /// refuses it (`planExpired`) once HEAD names another commit.
    pub async fn plan_commit(
        &self,
        id: &str,
        message: String,
        amend: bool,
    ) -> Result<OpPlanView, AppError> {
        let session = self.get(id)?;
        // A session whose repository is gone (or found enclosing) plans nothing.
        let repo = session.repo()?;
        let plan = ops::plan_commit(&message, amend)?;
        let fingerprint = if amend {
            Fingerprint::Head(blocking(move || head_id(&repo)).await?)
        } else {
            Fingerprint::None
        };
        Ok(session.issue(plan, fingerprint))
    }

    /// Builds a plan and its fingerprint from one repository state, off the async
    /// runtime, and issues it.
    async fn plan_with<F>(&self, id: &str, build: F) -> Result<OpPlanView, AppError>
    where
        F: FnOnce(&Repo) -> Result<(OpPlan, Fingerprint), RepoError> + Send + 'static,
    {
        let session = self.get(id)?;
        let repo = session.repo()?;
        let (plan, fingerprint) = blocking(move || build(&repo)).await?;
        Ok(session.issue(plan, fingerprint))
    }

    /// Plans `git branch` / `git switch -c`; `start` is an object id or a full ref name.
    pub async fn plan_create_branch(
        &self,
        id: &str,
        name: String,
        start: String,
        checkout: bool,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            // Creating without switching only depends on HEAD when it is the start point.
            let pin_head = checkout || start == "HEAD";
            let mut names = if pin_head { vec!["HEAD"] } else { vec![] };
            names.extend(ref_of(&start));
            let action = RefsAction::CreateBranch {
                name: name.clone(),
                start: start.clone(),
                checkout,
            };
            refs_plan(repo, &names, action, pin_head)
        })
        .await
    }

    pub async fn plan_checkout(
        &self,
        id: &str,
        target: CheckoutTargetDto,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let named = match &target {
                CheckoutTargetDto::Local { name } => Some(format!("refs/heads/{name}")),
                CheckoutTargetDto::Remote { full_name } => {
                    Some(format!("refs/remotes/{full_name}"))
                }
                CheckoutTargetDto::Detached { .. } => None,
            };
            let mut names = vec!["HEAD"];
            names.extend(named.as_deref());
            refs_plan(repo, &names, RefsAction::Checkout(target.into()), true)
        })
        .await
    }

    pub async fn plan_rename_branch(
        &self,
        id: &str,
        old: String,
        new: String,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let full = format!("refs/heads/{old}");
            refs_plan(repo, &[&full], RefsAction::RenameBranch { old, new }, true)
        })
        .await
    }

    pub async fn plan_delete_branch(&self, id: &str, name: String) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let full = format!("refs/heads/{name}");
            refs_plan(repo, &[&full], RefsAction::DeleteBranch(name), true)
        })
        .await
    }

    /// Plans a tag (annotated with a `message`); `target` is an object id or a full ref.
    pub async fn plan_create_tag(
        &self,
        id: &str,
        name: String,
        target: String,
        message: Option<String>,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let names: Vec<String> = ref_of(&target).into_iter().map(String::from).collect();
            let names: Vec<&str> = names.iter().map(String::as_str).collect();
            let pin_head = target == "HEAD";
            refs_plan(
                repo,
                &names,
                RefsAction::CreateTag {
                    name,
                    target,
                    message,
                },
                pin_head,
            )
        })
        .await
    }

    pub async fn plan_delete_tag(&self, id: &str, name: String) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let full = format!("refs/tags/{name}");
            refs_plan(repo, &[&full], RefsAction::DeleteTag(name), true)
        })
        .await
    }

    pub async fn plan_stash_push(
        &self,
        id: &str,
        message: Option<String>,
        include_untracked: bool,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let action = RefsAction::StashPush {
                message,
                include_untracked,
            };
            refs_plan(repo, &["HEAD"], action, true)
        })
        .await
    }

    /// Plans apply, pop or drop of `stash@{index}`, which must still be `expected_id`.
    pub async fn plan_stash_op(
        &self,
        id: &str,
        op: StashOp,
        index: u32,
        expected_id: String,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let plan = build_stash_plan(repo, op, index, &expected_id)?;
            let id = expected_id.to_ascii_lowercase();
            Ok((plan, Fingerprint::Stash { op, index, id }))
        })
        .await
    }

    /// Plans a merge of the branch `source` (a full ref name) into HEAD.
    pub async fn plan_merge(&self, id: &str, source: String) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let names = ["HEAD", source.as_str()];
            refs_plan(repo, &names, RefsAction::Merge(source.clone()), true)
        })
        .await
    }

    pub async fn plan_merge_abort(&self, id: &str) -> Result<OpPlanView, AppError> {
        self.plan_with(id, |repo| {
            Ok((ops::plan_merge_abort(repo)?, Fingerprint::MergeAbort))
        })
        .await
    }

    /// Plans `git fetch --all`; nothing is pinned (a fetch only adds what the remotes
    /// have).
    pub async fn plan_fetch_all(&self, id: &str) -> Result<OpPlanView, AppError> {
        self.plan_with(id, |repo| {
            Ok((ops::plan_fetch_all(repo)?, Fingerprint::None))
        })
        .await
    }

    /// Plans a pull of HEAD's branch; HEAD (branch and commit) is pinned.
    pub async fn plan_pull(&self, id: &str, mode: PullMode) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            refs_plan(repo, &["HEAD"], RefsAction::Pull(mode), true)
        })
        .await
    }

    /// Plans remembering merge or rebase as this repository's `pull.rebase`.
    pub async fn plan_remember_pull(&self, id: &str, rebase: bool) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            rebuilt_plan(repo, RefsAction::RememberPull { rebase })
        })
        .await
    }

    /// Plans a push of HEAD's branch. HEAD and the remote-tracking ref are pinned, and
    /// the plan (a force-with-lease's expected oid included) is rebuilt before it runs:
    /// once the remote-tracking ref moved, it is `planExpired`.
    pub async fn plan_push(
        &self,
        id: &str,
        remote: Option<String>,
        force_with_lease: bool,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let names = push_pins(repo, remote.as_deref())?;
            let names: Vec<&str> = names.iter().map(String::as_str).collect();
            let action = RefsAction::Push {
                remote,
                force_with_lease,
            };
            refs_plan(repo, &names, action, true)
        })
        .await
    }

    pub async fn plan_add_remote(
        &self,
        id: &str,
        name: String,
        url: String,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            rebuilt_plan(repo, RefsAction::AddRemote { name, url })
        })
        .await
    }

    pub async fn plan_remove_remote(&self, id: &str, name: String) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            rebuilt_plan(repo, RefsAction::RemoveRemote(name))
        })
        .await
    }

    pub async fn plan_rebase_abort(&self, id: &str) -> Result<OpPlanView, AppError> {
        self.plan_with(id, |repo| {
            Ok((ops::plan_rebase_abort(repo)?, Fingerprint::RebaseAbort))
        })
        .await
    }

    /// The conflict at `path`: stages, kind, working-tree blob id and text. A read on the
    /// blocking pool; `invalidPath` for a path outside the repository, `notConflicted`
    /// for one without unmerged stages.
    pub async fn conflict(&self, id: &str, path: String) -> Result<ConflictFile, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || conflict_file(&repo, &path)).await
    }

    /// The operation that stopped on conflicts and the labels of its sides. A read.
    pub async fn operation_state(&self, id: &str) -> Result<OperationState, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || operation_state(&repo)).await
    }

    /// Plans resolving each conflicted path to one whole side (git's `--ours` /
    /// `--theirs`).
    pub async fn plan_take_side(
        &self,
        id: &str,
        paths: Vec<String>,
        side: Side,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            conflict_plan(repo, ConflictAction::TakeSide { paths, side })
        })
        .await
    }

    /// Plans marking each conflicted path resolved as its working-tree file is now.
    pub async fn plan_mark_resolved(
        &self,
        id: &str,
        paths: Vec<String>,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            conflict_plan(repo, ConflictAction::MarkResolved(paths))
        })
        .await
    }

    /// Plans resolving `path` with one choice per conflict region. `expected` is the
    /// `ConflictFile.worktreeOid` the UI showed; a file that changed since is
    /// `conflictChanged`, at plan time and at run time.
    pub async fn plan_resolve_hunks(
        &self,
        id: &str,
        path: String,
        choices: Vec<HunkChoice>,
        expected: Option<String>,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let action = ConflictAction::Hunks {
                path,
                choices,
                expected,
            };
            conflict_plan(repo, action)
        })
        .await
    }

    /// Plans resolving `path` to `text`; `expected` as for [`Self::plan_resolve_hunks`].
    pub async fn plan_resolve_text(
        &self,
        id: &str,
        path: String,
        text: String,
        expected: Option<String>,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let action = ConflictAction::Text {
                path,
                text,
                expected,
            };
            conflict_plan(repo, action)
        })
        .await
    }

    /// Plans `git rebase --continue`, pinned to HEAD's commit: once HEAD moves, the run
    /// is `planExpired`.
    pub async fn plan_rebase_continue(&self, id: &str) -> Result<OpPlanView, AppError> {
        self.plan_with(id, |repo| {
            let head = head_id(repo)?;
            let plan = ops::plan_rebase_continue(repo)?;
            Ok((plan, Fingerprint::RebaseContinue { head }))
        })
        .await
    }

    /// The external mergetool git would start (`merge.guitool`, else `merge.tool`). A
    /// read.
    pub async fn mergetool_config(&self, id: &str) -> Result<MergetoolConfig, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || ops::mergetool_config(&repo)).await
    }

    /// Plans opening the conflicted `path` in the external mergetool. `run_plan` runs it
    /// streamed and cancellable, holding the write lock until the tool exits.
    pub async fn plan_mergetool(
        &self,
        id: &str,
        path: String,
        tool: Option<String>,
    ) -> Result<OpPlanView, AppError> {
        self.plan_with(id, move |repo| {
            let plan = ops::plan_mergetool(repo, &path, tool.as_deref())?;
            Ok((plan, Fingerprint::Mergetool { path, tool }))
        })
        .await
    }

    /// Whether `name` is a valid branch or tag name, and whether one exists. A read: no
    /// write lock.
    pub async fn check_ref_name(
        &self,
        id: &str,
        kind: RefNameKind,
        name: String,
    ) -> Result<RefNameCheck, AppError> {
        let repo = self.get(id)?.repo()?;
        blocking(move || {
            let (core, prefix) = match kind {
                RefNameKind::Branch => (RefKind::Branch, "refs/heads/"),
                RefNameKind::Tag => (RefKind::Tag, "refs/tags/"),
            };
            Ok(match check_ref_name(core, &name) {
                Ok(()) => {
                    let exists = ref_value(&repo, &format!("{prefix}{name}"))?.is_some();
                    let clash = match exists {
                        true => None,
                        false => ref_path_clash(&repo, core, &name)?,
                    };
                    RefNameCheck {
                        ok: true,
                        reason: clash.as_ref().map(|_| "pathClash".to_string()),
                        exists: exists || clash.is_some(),
                        clash,
                    }
                }
                Err(RepoError::InvalidRefName { reason }) => RefNameCheck {
                    ok: false,
                    reason: Some(reason),
                    exists: false,
                    clash: None,
                },
                Err(e) => return Err(e),
            })
        })
        .await
    }

    /// Runs a plan this session issued, once: unknown, used or expired ids fail with
    /// `planExpired` (the age is checked again once the write lock is held). Under the
    /// lock the plan is rebuilt from the current files first: a path plan that would now
    /// run other commands, or an amend whose HEAD moved, is `planExpired`, a changed hunk
    /// `hunkUnavailable`. After git ran, the worktree is invalidated, and refs too after a
    /// successful commit (index-only plans move no ref, so the graph stays cached; a hook
    /// that moves one is caught by the watcher), and `repo-changed` is emitted; refusals
    /// before git runs emit nothing.
    ///
    /// Fetch, pull, push and the mergetool run streamed (see [`Sessions::run_streamed`]);
    /// `askpass` is the bridge the network plans' credential prompts go through.
    pub async fn run_plan(
        &self,
        id: &str,
        plan_id: &str,
        cli: &GitCli,
        askpass: Option<&AskpassServer>,
    ) -> Result<ExecResult, AppError> {
        let session = self.get(id)?;
        let taken = session
            .plans
            .take(plan_id, session.now())
            .ok_or_else(AppError::plan_expired)?;
        // Clone and init have no repository to run in (`run_detached_plan`).
        if matches!(taken.plan.kind, OpKind::Clone | OpKind::Init) {
            return Err(AppError::Internal(format!(
                "{:?} plans do not run through run_plan",
                taken.plan.kind
            )));
        }
        if taken.plan.kind.is_streamed() {
            return self
                .run_streamed(session, plan_id, taken, cli, askpass)
                .await;
        }
        let TakenPlan {
            plan,
            created_at,
            fingerprint,
        } = taken;
        let cli = runner_for(&plan, cli);
        self.with_write_lock(id, move || async move {
            #[cfg(test)]
            session.hooks.on_run(cli.timeout()).await;
            // Waiting for the lock may have outlived the plan.
            if expired(created_at, session.now()) {
                return Err(AppError::plan_expired());
            }
            // Never run in a session whose last re-open failed (e.g. `.git` deleted, or
            // only an enclosing repository found); `execute` also confines git to the root.
            let repo = session.repo()?;
            let stored = plan.clone();
            match tokio::task::spawn_blocking(move || verify(&repo, &fingerprint, &stored)).await {
                Ok(checked) => checked?,
                Err(e) => return Err(AppError::Internal(format!("background task failed: {e}"))),
            }
            let result = ops::execute(&cli, &session.root, Some(id), &plan)
                .await
                .map_err(|e| exec_error(plan.kind, e));
            let outcome = result.as_ref().map(|_| ()).map_err(AppError::kind);
            let changed = session
                .invalidate(invalidation_for(plan.kind, outcome))
                .await;
            match (result, changed) {
                (Err(e), _) => Err(e),
                (Ok(_), Err(e)) => Err(e),
                (Ok(_), Ok(changed)) => Ok(ExecResult {
                    generation: changed.generation,
                }),
            }
        })
        .await
    }

    /// Runs a fetch, pull, push or mergetool plan streamed: progress as `op-progress`
    /// events, cancellable with `cancel_plan(planId)`, a network plan's credential
    /// prompts through `askpass` (the mergetool gets no askpass).
    ///
    /// - The run is registered for `cancel_plan` first: a cancel while it waits for the
    ///   write lock or is being verified ends it as `cancelled` before git starts.
    /// - A network plan tries the repository's network lock, never waits for it: while
    ///   another network plan runs, this one is `busy` (and used up). The mergetool
    ///   takes no network lock, so a fetch may run beside it.
    /// - A pull or the mergetool holds the write lock for its whole run, so other writes
    ///   wait for it. A fetch or push takes it only while a pinned plan is verified, so
    ///   staging or committing goes on meanwhile.
    /// - Afterwards the repository is invalidated as for any plan, a failed or
    ///   cancelled run included.
    async fn run_streamed(
        &self,
        session: Arc<RepoSession>,
        plan_id: &str,
        taken: TakenPlan<Fingerprint>,
        cli: &GitCli,
        askpass: Option<&AskpassServer>,
    ) -> Result<ExecResult, AppError> {
        let TakenPlan {
            plan,
            created_at,
            fingerprint,
        } = taken;
        let network = plan.kind.is_network();
        // Registered first: for the UI the operation runs from here, lock waits
        // included, and a cancel at any point must stop it.
        let op = NetOp::begin(
            &self.running,
            askpass.filter(|_| network),
            plan_id,
            Some(session.id()),
            session.events.clone(),
        );
        let cancelled = || AppError::Git(GitError::Cancelled);
        let _network = match network {
            true => match session.network_lock.try_lock() {
                Ok(guard) => Some(guard),
                Err(_) => return Err(AppError::Busy),
            },
            false => None,
        };
        let pinned = !matches!(fingerprint, Fingerprint::None);
        // Plans that change the working tree hold the write lock throughout.
        let holds_write = matches!(plan.kind, OpKind::Pull | OpKind::Mergetool);
        let mut write = match holds_write || pinned {
            // A commit hook may hold the lock for minutes; a cancel ends the wait.
            true => tokio::select! {
                guard = session.write_lock.lock() => Some(guard),
                () = op.cancelled() => return Err(cancelled()),
            },
            false => None,
        };
        // Waiting for the lock may have outlived the plan.
        if expired(created_at, session.now()) {
            return Err(AppError::plan_expired());
        }
        let repo = session.repo()?;
        let stored = plan.clone();
        let verifying = tokio::task::spawn_blocking(move || verify(&repo, &fingerprint, &stored));
        let checked = tokio::select! {
            checked = verifying => checked,
            () = op.cancelled() => return Err(cancelled()),
        };
        match checked {
            Ok(checked) => checked?,
            Err(e) => return Err(AppError::Internal(format!("background task failed: {e}"))),
        }
        if !holds_write {
            write.take();
        }
        // Nothing has run yet: a cancel up to here touches nothing and emits nothing.
        if op.is_cancelled() {
            return Err(cancelled());
        }
        let result = op.run(cli, Some(&session.root), &plan).await;
        drop(op);
        let outcome = result.as_ref().map(|_| ()).map_err(AppError::kind);
        let changed = session
            .invalidate(invalidation_for(plan.kind, outcome))
            .await;
        drop(write);
        match (result, changed) {
            (Err(e), _) => Err(e),
            (Ok(_), Err(e)) => Err(e),
            (Ok(_), Ok(changed)) => Ok(ExecResult {
                generation: changed.generation,
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::testing::{eventually, Recorder};
    use ggit_core::cli::{CommandLogEntry, CommandSink, DEFAULT_TIMEOUT};
    use ggit_core::testing::TestRepo;
    use tokio::sync::Notify;

    /// Records the arguments of every git invocation.
    #[derive(Default)]
    struct LogSink(Mutex<Vec<Vec<String>>>);

    impl CommandSink for LogSink {
        fn record(&self, entry: CommandLogEntry) {
            self.0.lock().unwrap().push(entry.args);
        }
    }

    impl LogSink {
        /// Logged invocations whose arguments contain `word`.
        fn with(&self, word: &str) -> Vec<Vec<String>> {
            let log = self.0.lock().unwrap();
            log.iter()
                .filter(|a| a.iter().any(|x| x == word))
                .cloned()
                .collect()
        }
    }

    struct Fixture {
        t: TestRepo,
        s: Arc<Sessions>,
        id: String,
        rec: Arc<Recorder>,
        cli: Arc<GitCli>,
        log: Arc<LogSink>,
    }

    const TWENTY: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n";

    /// A repository with `a.txt` (20 lines) committed, configured so the app's git
    /// (which reads the user's global config) commits without prompts, hooks or signing.
    async fn fixture() -> Fixture {
        let t = TestRepo::new();
        t.commit("a.txt", TWENTY, "first");
        for (k, v) in [
            ("user.name", "Test"),
            ("user.email", "test@example.com"),
            ("commit.gpgsign", "false"),
            ("core.hooksPath", ".git/hooks"),
            ("core.autocrlf", "false"),
        ] {
            t.git(&["config", k, v]);
        }
        let s = Arc::new(Sessions::new());
        let rec = Arc::new(Recorder::default());
        s.attach(rec.clone(), false);
        let id = s
            .open(t.path().to_string_lossy().into_owned())
            .await
            .unwrap()
            .id;
        let log = Arc::new(LogSink::default());
        let cli = Arc::new(GitCli::discover(log.clone()).unwrap());
        Fixture {
            t,
            s,
            id,
            rec,
            cli,
            log,
        }
    }

    impl Fixture {
        fn write(&self, file: &str, content: &str) {
            std::fs::write(self.t.path().join(file), content).unwrap();
        }

        fn session(&self) -> Arc<RepoSession> {
            self.s.get(&self.id).unwrap()
        }

        async fn run(&self, plan: &OpPlanView) -> Result<ExecResult, AppError> {
            self.s
                .run_plan(&self.id, &plan.plan_id, &self.cli, None)
                .await
        }

        async fn plan(&self, op: PathOp, paths: &[&str]) -> Result<OpPlanView, AppError> {
            let paths = paths.iter().map(|p| p.to_string()).collect();
            self.s.plan_paths(&self.id, op, paths).await
        }

        async fn header(&self, path: &str, side: DiffSide, index: usize) -> String {
            let diff = self
                .s
                .worktree_diff(&self.id, path.into(), side)
                .await
                .unwrap();
            diff.hunks[index].header.clone()
        }

        async fn plan_hunk(
            &self,
            op: HunkOp,
            path: &str,
            index: usize,
            header: String,
        ) -> Result<OpPlanView, AppError> {
            self.s
                .plan_hunk(&self.id, op, path.into(), index, header)
                .await
        }

        fn cached_diff(&self) -> String {
            self.t.git(&["diff", "--cached"])
        }

        /// Sets `file`'s mtime `secs_ago` seconds in the past (a stat-only change).
        fn set_mtime(&self, file: &str, secs_ago: u64) {
            let f = std::fs::File::options()
                .write(true)
                .open(self.t.path().join(file))
                .unwrap();
            f.set_modified(std::time::SystemTime::now() - Duration::from_secs(secs_ago))
                .unwrap();
        }
    }

    fn kind<T: std::fmt::Debug>(r: Result<T, AppError>) -> ggit_core::error::ErrorKind {
        r.unwrap_err().kind()
    }

    use ggit_core::error::ErrorKind as K;

    /// Lines 2 and 18 changed: two hunks.
    fn two_hunks() -> String {
        TWENTY
            .replace("\n2\n", "\ntwo\n")
            .replace("\n18\n", "\neighteen\n")
    }

    #[test]
    fn registry_ids_are_random_hex_and_single_use() {
        let r = PlanRegistry::default();
        let now = Instant::now();
        let plan = ops::plan_commit("m", false).unwrap();
        let a = r.insert(plan.clone(), Fingerprint::None, now);
        let b = r.insert(plan.clone(), Fingerprint::None, now);
        assert_ne!(a, b);
        assert!(
            a.len() == 32 && a.chars().all(|c| c.is_ascii_hexdigit()),
            "{a}"
        );
        assert_eq!(r.take(&a, now).map(|t| t.plan), Some(plan));
        assert!(r.take(&a, now).is_none());
        assert!(r.take("nope", now).is_none());
        // `b` expires after five minutes and is purged by the next touch.
        assert!(r.take(&b, now + PLAN_TTL).is_none());
        assert_eq!(r.len(), 0);
    }

    #[test]
    fn registry_purges_expired_plans_lazily() {
        let r = PlanRegistry::default();
        let now = Instant::now();
        let plan = ops::plan_commit("m", false).unwrap();
        let old = r.insert(plan.clone(), Fingerprint::None, now);
        let later = now + PLAN_TTL - Duration::from_secs(1);
        let fresh = r.insert(plan.clone(), Fingerprint::None, later);
        assert_eq!(r.len(), 2);
        r.insert(plan, Fingerprint::None, now + PLAN_TTL);
        assert_eq!(r.len(), 2);
        assert!(r.take(&old, now + PLAN_TTL).is_none());
        assert!(r.take(&fresh, now + PLAN_TTL).is_some());
    }

    #[tokio::test]
    async fn stage_plan_previews_then_runs_once() {
        let f = fixture().await;
        f.write("a.txt", "changed\n");
        let plan = f.plan(PathOp::Stage, &["a.txt"]).await.unwrap();
        assert_eq!(
            plan.commands,
            [CommandView {
                args: ["--literal-pathspecs", "add", "--", "a.txt"]
                    .map(String::from)
                    .to_vec(),
                stdin_preview: None,
            }]
        );
        assert_eq!(plan.risky, None);
        // Planning ran nothing.
        assert!(f.log.0.lock().unwrap().is_empty());

        let graph = f.s.graph_page(&f.id, 0, 1).await.unwrap().graph_generation;
        let before = f.rec.changed().len();
        let done = f.run(&plan).await.unwrap();
        assert_eq!(f.t.git(&["diff", "--cached", "--name-only"]), "a.txt");
        let changed = f.rec.changed();
        assert_eq!(changed.len(), before + 1);
        let last = changed.last().unwrap();
        // Staging moves no ref: only the worktree is invalidated, the graph stays cached.
        assert!(!last.refs && last.worktree && !last.config, "{last:?}");
        assert_eq!(last.graph_generation, graph);
        assert_eq!(last.generation, done.generation);
        let page = f.s.graph_page(&f.id, 0, 1).await.unwrap();
        assert_eq!(page.graph_generation, graph);

        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert_eq!(f.log.with("add").len(), 1);
    }

    #[tokio::test]
    async fn unknown_or_expired_plan_ids_are_plan_expired() {
        let f = fixture().await;
        assert_eq!(
            kind(
                f.s.run_plan(&f.id, "0123456789abcdef0123456789abcdef", &f.cli, None)
                    .await
            ),
            K::PlanExpired
        );
        f.write("a.txt", "changed\n");
        let plan = f.plan(PathOp::Stage, &["a.txt"]).await.unwrap();
        *f.session().hooks.clock_offset.lock().unwrap() = PLAN_TTL;
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert!(f.log.0.lock().unwrap().is_empty());
        // A plan id is only valid for the session that issued it.
        let other = fixture().await;
        other.write("a.txt", "changed\n");
        let plan = other.plan(PathOp::Stage, &["a.txt"]).await.unwrap();
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_run_plans_serialize() {
        let f = Arc::new(fixture().await);
        f.write("a.txt", "changed\n");
        f.write("b.txt", "new\n");
        let pa = f.plan(PathOp::Stage, &["a.txt"]).await.unwrap();
        let pb = f.plan(PathOp::Stage, &["b.txt"]).await.unwrap();
        let (reached, resume) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *f.session().hooks.run_pause.lock().unwrap() = Some((reached.clone(), resume.clone()));

        let a = {
            let f = f.clone();
            tokio::spawn(async move { f.run(&pa).await })
        };
        reached.notified().await;
        let b = {
            let f = f.clone();
            tokio::spawn(async move { f.run(&pb).await })
        };
        // `a` holds the write lock (paused before running git); `b` must wait.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!b.is_finished());
        assert!(f.log.0.lock().unwrap().is_empty());
        resume.notify_one();
        a.await.unwrap().unwrap();
        b.await.unwrap().unwrap();
        let adds: Vec<String> = f.log.with("add").iter().map(|a| a[3].clone()).collect();
        assert_eq!(adds, ["a.txt", "b.txt"]);
    }

    #[tokio::test]
    async fn chunked_stage_plan_runs_end_to_end_through_the_registry() {
        let f = fixture().await;
        let names: Vec<String> = (0..2_000).map(|i| format!("many/{i:032}.txt")).collect();
        std::fs::create_dir_all(f.t.path().join("many")).unwrap();
        for n in &names {
            f.write(n, "x\n");
        }
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let plan = f.plan(PathOp::Stage, &refs).await.unwrap();
        assert!(plan.commands.len() >= 2, "{}", plan.commands.len());
        // The run-time rebuild must reproduce the chunks byte for byte.
        f.run(&plan).await.unwrap();
        assert_eq!(f.log.with("add").len(), plan.commands.len());
        let out = std::process::Command::new("git")
            .current_dir(f.t.path())
            .args(["diff", "--cached", "--name-only"])
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8(out.stdout).unwrap().lines().count(),
            2_000
        );
    }

    #[tokio::test]
    async fn paths_must_have_a_matching_change_in_status() {
        let f = fixture().await;
        // Clean tracked file: nothing to stage, unstage or discard.
        assert_eq!(
            kind(f.plan(PathOp::Stage, &["a.txt"]).await),
            K::PathNotChanged
        );
        assert_eq!(
            kind(f.plan(PathOp::Unstage, &["a.txt"]).await),
            K::PathNotChanged
        );
        assert_eq!(
            kind(f.plan(PathOp::Discard, &["a.txt"]).await),
            K::PathNotChanged
        );
        // Unstaged only: cannot be unstaged.
        f.write("a.txt", "changed\n");
        assert_eq!(
            kind(f.plan(PathOp::Unstage, &["a.txt"]).await),
            K::PathNotChanged
        );
        // One path without a change fails the whole plan.
        assert_eq!(
            kind(f.plan(PathOp::Stage, &["a.txt", "missing.txt"]).await),
            K::PathNotChanged
        );
        // Staged new file without working-tree edits: nothing to discard.
        f.write("b.txt", "new\n");
        f.t.git(&["add", "b.txt"]);
        assert_eq!(
            kind(f.plan(PathOp::Discard, &["b.txt"]).await),
            K::PathNotChanged
        );
        assert!(f.plan(PathOp::Unstage, &["b.txt"]).await.is_ok());
        // ... but with edits it has working-tree changes to discard.
        f.write("b.txt", "edited\n");
        let plan = f.plan(PathOp::Discard, &["b.txt"]).await.unwrap();
        assert_eq!(
            plan.risky,
            Some(RiskyConsequence::DiscardChanges {
                revert: vec!["b.txt".into()],
                delete: vec![],
            })
        );
        // Untracked: stage and discard, not unstage.
        f.write("u.txt", "u\n");
        assert!(f.plan(PathOp::Stage, &["u.txt"]).await.is_ok());
        assert!(f.plan(PathOp::Discard, &["u.txt"]).await.is_ok());
        assert_eq!(
            kind(f.plan(PathOp::Unstage, &["u.txt"]).await),
            K::PathNotChanged
        );
        // A path ggit may never touch stays `invalidPath`, whatever the status says.
        for bad in ["../outside.txt", ".git/config", "/etc/passwd", ""] {
            assert_eq!(
                kind(f.plan(PathOp::Stage, &["u.txt", bad]).await),
                K::InvalidPath,
                "{bad:?}"
            );
        }
        assert!(f.log.0.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn stage_hunk_applies_only_that_hunk() {
        let f = fixture().await;
        f.write("a.txt", &two_hunks());
        let header = f.header("a.txt", DiffSide::Unstaged, 0).await;
        let plan = f
            .plan_hunk(HunkOp::Stage(DiffSide::Unstaged), "a.txt", 0, header)
            .await
            .unwrap();
        assert_eq!(
            plan.commands[0].args,
            ["apply", "--cached", "--whitespace=nowarn", "-"].map(String::from)
        );
        assert!(plan.commands[0]
            .stdin_preview
            .as_deref()
            .unwrap()
            .contains("+two"));
        f.run(&plan).await.unwrap();
        let cached = f.cached_diff();
        assert!(
            cached.contains("+two") && !cached.contains("+eighteen"),
            "{cached}"
        );
    }

    #[tokio::test]
    async fn hunk_plan_refuses_a_header_the_ui_did_not_see() {
        let f = fixture().await;
        f.write("a.txt", &two_hunks());
        let header = f.header("a.txt", DiffSide::Unstaged, 0).await;
        let stage = HunkOp::Stage(DiffSide::Unstaged);
        // The UI's diff is stale: hunk 1 now has hunk 0's header, or the hunk is gone.
        assert_eq!(
            kind(f.plan_hunk(stage, "a.txt", 1, header.clone()).await),
            K::HunkUnavailable
        );
        assert_eq!(
            kind(f.plan_hunk(stage, "a.txt", 2, header.clone()).await),
            K::HunkUnavailable
        );
        assert_eq!(
            kind(
                f.plan_hunk(HunkOp::Discard, "a.txt", 0, "@@ -1 +1 @@".into())
                    .await
            ),
            K::HunkUnavailable
        );
        assert!(f.plan_hunk(stage, "a.txt", 0, header).await.is_ok());
        assert_eq!(f.session().plans.len(), 1);
    }

    #[tokio::test]
    async fn hunk_plan_refuses_to_run_after_the_file_changed() {
        let f = fixture().await;
        f.write("a.txt", &two_hunks());
        let stage = HunkOp::Stage(DiffSide::Unstaged);
        let header = f.header("a.txt", DiffSide::Unstaged, 0).await;
        let plan = f.plan_hunk(stage, "a.txt", 0, header).await.unwrap();
        // Edit inside hunk 0 (a context line) between plan and run.
        f.write("a.txt", &two_hunks().replace("\n3\n", "\nthree\n"));
        assert_eq!(kind(f.run(&plan).await), K::HunkUnavailable);
        assert_eq!(f.cached_diff(), "");
        assert!(f.log.with("apply").is_empty());

        // An edit elsewhere in the file leaves hunk 0's patch as it was: it runs.
        f.write("a.txt", &two_hunks());
        let discard_header = f.header("a.txt", DiffSide::Unstaged, 0).await;
        let plan = f
            .plan_hunk(HunkOp::Discard, "a.txt", 0, discard_header)
            .await
            .unwrap();
        assert_eq!(
            plan.risky,
            Some(RiskyConsequence::DiscardHunk {
                path: "a.txt".into(),
                lines: 2
            })
        );
        f.write(
            "a.txt",
            &two_hunks().replace("\neighteen\n", "\nEIGHTEEN\n"),
        );
        f.run(&plan).await.unwrap();
        let on_disk = std::fs::read_to_string(f.t.path().join("a.txt")).unwrap();
        assert_eq!(on_disk, TWENTY.replace("\n18\n", "\nEIGHTEEN\n"));
    }

    #[tokio::test]
    async fn unstage_hunk_reverses_a_staged_hunk() {
        let f = fixture().await;
        f.write("a.txt", &two_hunks());
        f.t.git(&["add", "a.txt"]);
        let header = f.header("a.txt", DiffSide::Staged, 1).await;
        let plan = f
            .plan_hunk(HunkOp::Unstage, "a.txt", 1, header)
            .await
            .unwrap();
        f.run(&plan).await.unwrap();
        let cached = f.cached_diff();
        assert!(
            cached.contains("+two") && !cached.contains("+eighteen"),
            "{cached}"
        );
    }

    #[test]
    fn patch_lines_match_shown_lines() {
        let old = b"a\r\nb\r\nc";
        let new = b"a\r\nB\r\nc\xff";
        let t = TestRepo::new();
        t.commit("f.txt", "", "empty");
        std::fs::write(t.path().join("f.txt"), old).unwrap();
        t.git(&["add", "f.txt"]);
        std::fs::write(t.path().join("f.txt"), new).unwrap();
        let repo = ggit_core::repo::open(t.path()).unwrap();
        let diff = worktree_diff(&repo, "f.txt", DiffSide::Unstaged).unwrap();
        let plan = ops::plan_stage_hunk(&repo, "f.txt", DiffSide::Unstaged, 0).unwrap();
        let lines = patch_lines(patch_of(&plan));
        assert_eq!(lines, shown_lines(&diff.hunks[0]));
        assert_eq!(lines.len(), 5);
        assert!(build_checked_hunk_plan(
            &repo,
            HunkOp::Stage(DiffSide::Unstaged),
            "f.txt",
            0,
            &diff.hunks[0].header
        )
        .is_ok());
    }

    #[tokio::test]
    async fn plans_never_touch_an_enclosing_repository() {
        // `outer` contains a nested repository `inner`, opened as the session.
        let outer = fixture().await;
        outer.t.git(&["init", "-q", "-b", "main", "inner"]);
        let inner_root = outer.t.path().join("inner");
        let g = |args: &[&str]| outer.t.git(&[&["-C", "inner"][..], args].concat());
        for (k, v) in [
            ("user.name", "Test"),
            ("user.email", "test@example.com"),
            ("commit.gpgsign", "false"),
            ("core.hooksPath", ".git/hooks"),
        ] {
            g(&["config", k, v]);
        }
        std::fs::write(inner_root.join("i.txt"), TWENTY).unwrap();
        g(&["add", "i.txt"]);
        g(&["commit", "-q", "-m", "inner"]);
        let id = outer
            .s
            .open(inner_root.to_string_lossy().into_owned())
            .await
            .unwrap()
            .id;
        let s = &outer.s;
        std::fs::write(inner_root.join("i.txt"), two_hunks()).unwrap();
        std::fs::write(inner_root.join("u.txt"), "u\n").unwrap();
        let paths = |p: &str| vec![p.to_string()];
        let stage = s
            .plan_paths(&id, PathOp::Stage, paths("i.txt"))
            .await
            .unwrap();
        let discard = s
            .plan_paths(&id, PathOp::Discard, paths("u.txt"))
            .await
            .unwrap();
        let header = s
            .worktree_diff(&id, "i.txt".into(), DiffSide::Unstaged)
            .await
            .unwrap()
            .hunks[0]
            .header
            .clone();
        let hunk = s
            .plan_hunk(
                &id,
                HunkOp::Stage(DiffSide::Unstaged),
                "i.txt".into(),
                0,
                header,
            )
            .await
            .unwrap();
        let commit = s.plan_commit(&id, "c".into(), false).await.unwrap();
        // Runs before the session learns `.git` is gone; nothing re-checks it first.
        let early_commit = s.plan_commit(&id, "c".into(), false).await.unwrap();
        // `outer` has a staged change, so a commit that fell back to it would succeed.
        std::fs::write(outer.t.path().join("staged.txt"), "s\n").unwrap();
        outer.t.git(&["add", "staged.txt"]);
        let outer_head = outer.t.git(&["rev-parse", "HEAD"]);
        let staged = outer.cached_diff();
        let outer_state = || {
            outer
                .t
                .git(&["status", "--porcelain=v2", "--untracked-files=all"])
        };

        std::fs::remove_dir_all(inner_root.join(".git")).unwrap();
        // `inner` is a plain directory of `outer` now; nothing below may change that.
        let before = outer_state();
        let cli = &outer.cli;
        // Not invalidated yet: the session still holds its old handle, so git itself
        // must refuse to fall back to `outer`.
        assert!(s.run_plan(&id, &stage.plan_id, cli, None).await.is_err());
        assert!(s.run_plan(&id, &discard.plan_id, cli, None).await.is_err());
        assert!(inner_root.join("u.txt").exists());
        // A commit plan is not rebuilt before it runs: only the ceiling stops git here.
        assert!(s
            .run_plan(&id, &early_commit.plan_id, cli, None)
            .await
            .is_err());
        assert_eq!(outer.t.git(&["rev-parse", "HEAD"]), outer_head);
        assert_eq!(outer_state(), before);
        // Re-opening now finds `outer` instead of `inner`: the session counts as broken.
        s.invalidate(&id, InvalidateScope::ALL).await.unwrap();
        assert_eq!(
            kind(s.run_plan(&id, &hunk.plan_id, cli, None).await),
            K::NotARepository
        );
        assert_eq!(
            kind(s.run_plan(&id, &commit.plan_id, cli, None).await),
            K::NotARepository
        );
        assert_eq!(
            kind(s.plan_commit(&id, "c".into(), false).await),
            K::NotARepository
        );
        assert_eq!(
            kind(s.plan_paths(&id, PathOp::Stage, paths("i.txt")).await),
            K::NotARepository
        );
        assert_eq!(outer.t.git(&["rev-parse", "HEAD"]), outer_head);
        assert_eq!(outer_state(), before);
        assert_eq!(outer.cached_diff(), staged);
        // Only the early commit reached git; every later write was refused before it.
        assert_eq!(outer.log.with("commit").len(), 1);
    }

    #[tokio::test]
    async fn the_watcher_echo_of_a_commit_keeps_the_graph() {
        let f = fixture().await;
        f.write("a.txt", "changed\n");
        f.t.git(&["add", "a.txt"]);
        let graph = f.s.graph_page(&f.id, 0, 1).await.unwrap().graph_generation;
        let plan =
            f.s.plan_commit(&f.id, "second".into(), false)
                .await
                .unwrap();
        let done = f.run(&plan).await.unwrap();
        let commit = f.last_change();
        assert_eq!(commit.generation, done.generation);
        assert!(commit.refs && commit.graph_generation > graph, "{commit:?}");

        // The watcher's batch for the same write: nothing changed since the plan's
        // invalidation re-read the refs.
        let scope = InvalidateScope {
            refs: true,
            worktree: true,
            config: false,
        };
        let echo = f.s.invalidate(&f.id, scope).await.unwrap();
        assert!(echo.generation > commit.generation, "{echo:?}");
        assert_eq!(echo.graph_generation, commit.graph_generation, "{echo:?}");
        assert!(echo.refs && echo.worktree && !echo.config, "{echo:?}");
        assert_eq!(f.last_change(), echo);
        let page = f.s.graph_page(&f.id, 0, 1).await.unwrap();
        assert_eq!(page.graph_generation, commit.graph_generation);
    }

    #[tokio::test]
    async fn commit_runs_with_the_long_timeout() {
        let f = fixture().await;
        f.write("a.txt", "changed\n");
        f.t.git(&["add", "a.txt"]);
        let head = f.t.git(&["rev-parse", "HEAD"]);
        let graph = f.s.graph_page(&f.id, 0, 1).await.unwrap().graph_generation;
        let plan =
            f.s.plan_commit(&f.id, "second".into(), false)
                .await
                .unwrap();
        assert_eq!(plan.commands[0].stdin_preview.as_deref(), Some("second"));
        f.run(&plan).await.unwrap();
        assert_ne!(f.t.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(f.t.git(&["log", "-1", "--format=%s"]), "second");
        let last = f.rec.changed().last().cloned().unwrap();
        assert!(last.refs && last.worktree, "{last:?}");
        assert!(last.graph_generation > graph, "{last:?}");

        f.write("a.txt", "again\n");
        let stage = f.plan(PathOp::Stage, &["a.txt"]).await.unwrap();
        f.run(&stage).await.unwrap();
        let timeouts = f.session().hooks.run_timeouts.lock().unwrap().clone();
        assert_eq!(timeouts, [COMMIT_TIMEOUT, DEFAULT_TIMEOUT]);
        assert_eq!(f.cli.timeout(), DEFAULT_TIMEOUT);
    }

    #[tokio::test]
    async fn amend_plan_refuses_to_run_after_head_moved() {
        let f = fixture().await;
        let amend =
            f.s.plan_commit(&f.id, "reworded".into(), true)
                .await
                .unwrap();
        // Another commit lands while the preview is open: amend would rewrite it.
        f.t.commit("b.txt", "b\n", "elsewhere");
        let moved = f.t.git(&["rev-parse", "HEAD"]);
        let events = f.rec.changed().len();
        let err = f.run(&amend).await.unwrap_err();
        assert_eq!(err.kind(), K::PlanExpired);
        assert_eq!(f.t.git(&["rev-parse", "HEAD"]), moved);
        assert_eq!(f.t.git(&["log", "-1", "--format=%s"]), "elsewhere");
        assert!(f.log.with("commit").is_empty());
        assert_eq!(f.rec.changed().len(), events);

        // Planned against the current HEAD, it runs.
        let amend =
            f.s.plan_commit(&f.id, "reworded".into(), true)
                .await
                .unwrap();
        f.run(&amend).await.unwrap();
        assert_eq!(f.t.git(&["log", "--format=%s"]), "reworded\nfirst");
    }

    #[tokio::test]
    async fn failed_run_classifies_and_still_invalidates_the_worktree() {
        let f = fixture().await;
        let plan =
            f.s.plan_commit(&f.id, "nothing".into(), false)
                .await
                .unwrap();
        let before = f.rec.changed().len();
        assert_eq!(kind(f.run(&plan).await), K::NothingToCommit);
        let changed = f.rec.changed();
        assert_eq!(changed.len(), before + 1);
        let last = changed.last().unwrap();
        assert!(last.worktree && !last.refs && !last.config);
    }

    #[tokio::test]
    async fn index_refresh_is_skipped_while_writing_and_throttled() {
        let f = fixture().await;
        // A settled index (no racily clean entries), so a refresh has nothing to do.
        f.set_mtime("a.txt", 3600);
        f.t.git(&["update-index", "-q", "--refresh"]);
        let session = f.session();
        let write = session.write_lock.lock().await;
        assert_eq!(
            session.refresh_index_if_due(&f.cli).await,
            IndexRefresh::Busy
        );
        // Status never waits for the refresh, even while a write holds the lock.
        let st = tokio::time::timeout(
            Duration::from_secs(5),
            f.s.status(&f.id, Some(f.cli.clone())),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(st.is_clean);
        drop(write);
        assert!(f.log.with("update-index").is_empty());

        // Nothing to refresh: git runs, the index file stays, nothing is invalidated.
        let events = f.rec.changed().len();
        assert_eq!(
            session.refresh_index_if_due(&f.cli).await,
            IndexRefresh::Unchanged
        );
        assert_eq!(
            f.log.with("update-index"),
            [["update-index", "-q", "--refresh"].map(String::from)]
        );
        assert_eq!(f.rec.changed().len(), events);
        assert_eq!(
            session.refresh_index_if_due(&f.cli).await,
            IndexRefresh::Throttled
        );
        // Due again, with a stat-only change to fix: the index changes and is invalidated.
        *session.hooks.clock_offset.lock().unwrap() = INDEX_REFRESH_INTERVAL;
        f.set_mtime("a.txt", 7200);
        assert_eq!(
            session.refresh_index_if_due(&f.cli).await,
            IndexRefresh::Ran
        );
        let last = f.rec.changed().last().cloned().unwrap();
        assert!(last.worktree && !last.refs);
        assert_eq!(f.log.with("update-index").len(), 2);
        let timeouts = session.hooks.refresh_timeouts.lock().unwrap().clone();
        assert_eq!(timeouts, [INDEX_REFRESH_TIMEOUT, INDEX_REFRESH_TIMEOUT]);
    }

    #[test]
    fn index_refresh_backs_off_while_stat_changes_persist() {
        let t0 = Instant::now();
        let secs = Duration::from_secs;
        let mut b = RefreshBackoff::default();
        assert!(b.try_start(t0));
        assert!(!b.try_start(t0 + secs(29)));
        // A refresh succeeded but status still needs one: 60 s, then 120 s, ...
        b.succeeded();
        b.observed(true);
        assert!(!b.try_start(t0 + secs(30)));
        assert!(b.try_start(t0 + secs(60)));
        let mut at = t0 + secs(60);
        for want in [120, 240, 480, 600, 600] {
            b.succeeded();
            b.observed(true);
            assert!(!b.try_start(at + secs(want - 1)), "{want}");
            at += secs(want);
            assert!(b.try_start(at), "{want}");
        }
        // Statuses without a refresh in between do not grow the interval.
        b.observed(true);
        b.observed(true);
        assert!(!b.try_start(at + secs(599)));
        // A status without stat-only changes resets it.
        b.observed(false);
        assert!(b.try_start(at + secs(30)));
    }

    #[test]
    fn registry_keeps_at_most_64_plans_evicting_the_oldest() {
        let r = PlanRegistry::default();
        let now = Instant::now();
        let plan = ops::plan_commit("m", false).unwrap();
        let ids: Vec<String> = (0..MAX_PLANS + 2)
            .map(|_| r.insert(plan.clone(), Fingerprint::None, now))
            .collect();
        assert_eq!(r.len(), MAX_PLANS);
        assert!(r.take(&ids[0], now).is_none());
        assert!(r.take(&ids[1], now).is_none());
        assert!(r.take(&ids[2], now).is_some());
        assert!(r.take(&ids[MAX_PLANS + 1], now).is_some());
    }

    #[tokio::test]
    async fn path_plan_refuses_to_run_after_its_files_changed() {
        let f = fixture().await;
        f.write("u.txt", "untracked\n");
        let plan = f.plan(PathOp::Discard, &["u.txt"]).await.unwrap();
        assert_eq!(plan.commands[0].args[1], "clean");
        // The untracked file became a directory: `git clean` must not touch it.
        std::fs::remove_file(f.t.path().join("u.txt")).unwrap();
        std::fs::create_dir(f.t.path().join("u.txt")).unwrap();
        f.write("u.txt/keep", "precious\n");
        let events = f.rec.changed().len();
        let err = f.run(&plan).await.unwrap_err();
        assert_eq!(err.kind(), K::PlanExpired);
        assert!(
            err.to_string().contains("changed since the preview"),
            "{err}"
        );
        assert!(f.t.path().join("u.txt/keep").exists());
        assert!(f.log.with("clean").is_empty());
        // Refused before git ran: no repo-changed.
        assert_eq!(f.rec.changed().len(), events);

        // A staged file that is no longer unstaged-changed: the stage plan is stale too.
        f.write("a.txt", "changed\n");
        let stage = f.plan(PathOp::Stage, &["a.txt"]).await.unwrap();
        f.t.git(&["add", "a.txt"]);
        assert_eq!(kind(f.run(&stage).await), K::PlanExpired);
        // An unchanged plan still runs.
        f.write("a.txt", "again\n");
        let stage = f.plan(PathOp::Stage, &["a.txt"]).await.unwrap();
        f.run(&stage).await.unwrap();
    }

    #[tokio::test]
    async fn plan_age_is_checked_again_once_the_lock_is_held() {
        let f = Arc::new(fixture().await);
        f.write("a.txt", "changed\n");
        let plan = f.plan(PathOp::Stage, &["a.txt"]).await.unwrap();
        let (reached, resume) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *f.session().hooks.run_pause.lock().unwrap() = Some((reached.clone(), resume.clone()));
        let run = {
            let f = f.clone();
            tokio::spawn(async move { f.run(&plan).await })
        };
        // Taken while fresh; it expires while the run holds (or waits for) the lock.
        reached.notified().await;
        *f.session().hooks.clock_offset.lock().unwrap() = PLAN_TTL;
        resume.notify_one();
        assert_eq!(kind(run.await.unwrap()), K::PlanExpired);
        assert!(f.log.with("add").is_empty());
    }

    #[test]
    fn hunk_lines_that_differ_from_the_shown_hunk_are_refused() {
        let t = TestRepo::new();
        t.commit("f.txt", TWENTY, "first");
        std::fs::write(t.path().join("f.txt"), two_hunks()).unwrap();
        let repo = ggit_core::repo::open(t.path()).unwrap();
        let diff = worktree_diff(&repo, "f.txt", DiffSide::Unstaged).unwrap();
        let plan = ops::plan_stage_hunk(&repo, "f.txt", DiffSide::Unstaged, 0).unwrap();
        assert!(ensure_shown("f.txt", &diff.hunks[0], &plan).is_ok());
        let mut shown = diff.hunks[0].clone();
        let changed = shown
            .lines
            .iter_mut()
            .find(|l| l.kind == LineKind::Add)
            .unwrap();
        changed.text.push_str(" (edited)");
        let err = ensure_shown("f.txt", &shown, &plan).unwrap_err();
        assert_eq!(err.kind(), K::HunkUnavailable);
        assert!(err.to_string().contains("lines differ"), "{err}");
        // The other hunk's lines never match hunk 0's patch.
        assert!(ensure_shown("f.txt", &diff.hunks[1], &plan).is_err());
    }

    #[tokio::test]
    async fn status_with_stat_only_changes_refreshes_the_index_in_the_background() {
        let f = fixture().await;
        // Same content, different mtime: a stat-only change.
        let file = std::fs::File::options()
            .write(true)
            .open(f.t.path().join("a.txt"))
            .unwrap();
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        file.set_modified(past).unwrap();
        drop(file);
        let st = f.s.status(&f.id, Some(f.cli.clone())).await.unwrap();
        assert!(st.needs_index_refresh && st.is_clean, "{st:?}");
        eventually("the background index refresh", || {
            f.rec.changed().iter().any(|c| c.worktree)
        })
        .await;
        let st = f.s.status(&f.id, None).await.unwrap();
        assert!(!st.needs_index_refresh, "{st:?}");
        assert_eq!(f.log.with("update-index").len(), 1);
    }

    // --- Branch, tag, stash and merge plans ---

    impl Fixture {
        fn head_branch(&self) -> String {
            self.t.git(&["rev-parse", "--abbrev-ref", "HEAD"])
        }

        fn head(&self) -> String {
            self.t.git(&["rev-parse", "HEAD"])
        }

        fn last_change(&self) -> crate::events::RepoChanged {
            self.rec.changed().last().cloned().unwrap()
        }

        /// A `feat` branch and the base branch that both rewrite `a.txt`: merging
        /// `feat` conflicts.
        fn conflicting_branches(&self) {
            let base = self.head_branch();
            self.t.git(&["checkout", "-q", "-b", "feat"]);
            self.t.commit("a.txt", "feat\n", "feat edit");
            self.t.git(&["checkout", "-q", &base]);
            self.t.commit("a.txt", "base\n", "base edit");
        }
    }

    #[tokio::test]
    async fn branch_and_tag_plans_round_trip_with_refs_only_invalidation() {
        let f = fixture().await;
        let head = f.head();
        let plan =
            f.s.plan_create_branch(&f.id, "topic".into(), head.clone(), false)
                .await
                .unwrap();
        let graph = f.s.graph_page(&f.id, 0, 1).await.unwrap().graph_generation;
        f.run(&plan).await.unwrap();
        assert_eq!(f.t.git(&["rev-parse", "topic"]), head);
        let c = f.last_change();
        assert!(c.refs && !c.worktree && !c.config, "{c:?}");
        assert!(c.graph_generation > graph);

        let plan =
            f.s.plan_rename_branch(&f.id, "topic".into(), "topic2".into())
                .await
                .unwrap();
        f.run(&plan).await.unwrap();
        assert!(f.t.try_git(&["rev-parse", "--verify", "topic2"]).is_ok());
        assert!(f.t.try_git(&["rev-parse", "--verify", "topic"]).is_err());

        let plan =
            f.s.plan_create_tag(
                &f.id,
                "v1".into(),
                "refs/heads/topic2".into(),
                Some("rel".into()),
            )
            .await
            .unwrap();
        f.run(&plan).await.unwrap();
        assert_eq!(f.t.git(&["cat-file", "-t", "v1"]), "tag");
        let c = f.last_change();
        assert!(c.refs && !c.worktree, "{c:?}");

        let plan = f.s.plan_delete_tag(&f.id, "v1".into()).await.unwrap();
        f.run(&plan).await.unwrap();
        assert!(f.t.git(&["tag", "--list"]).is_empty());

        let plan =
            f.s.plan_delete_branch(&f.id, "topic2".into())
                .await
                .unwrap();
        f.run(&plan).await.unwrap();
        assert!(f.t.try_git(&["rev-parse", "--verify", "topic2"]).is_err());
        let c = f.last_change();
        assert!(c.refs && !c.worktree, "{c:?}");
    }

    #[tokio::test]
    async fn checkout_plans_switch_head_and_invalidate_refs_and_worktree() {
        let f = fixture().await;
        let base = f.head_branch();
        let first = f.head();
        f.t.branch("other");
        let plan =
            f.s.plan_checkout(
                &f.id,
                CheckoutTargetDto::Local {
                    name: "other".into(),
                },
            )
            .await
            .unwrap();
        f.run(&plan).await.unwrap();
        assert_eq!(f.head_branch(), "other");
        let c = f.last_change();
        assert!(c.refs && c.worktree && !c.config, "{c:?}");

        let plan =
            f.s.plan_create_branch(&f.id, "made".into(), "refs/heads/other".into(), true)
                .await
                .unwrap();
        f.run(&plan).await.unwrap();
        assert_eq!(f.head_branch(), "made");

        let plan =
            f.s.plan_checkout(&f.id, CheckoutTargetDto::Detached { oid: first.clone() })
                .await
                .unwrap();
        f.run(&plan).await.unwrap();
        assert_eq!(f.head_branch(), "HEAD");
        assert_eq!(f.head(), first);

        let plan =
            f.s.plan_checkout(&f.id, CheckoutTargetDto::Local { name: base.clone() })
                .await
                .unwrap();
        // HEAD moves under the plan.
        f.t.commit("b.txt", "b\n", "moves HEAD");
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert_eq!(f.head_branch(), "HEAD");
    }

    #[tokio::test]
    async fn branch_from_an_oid_without_checkout_survives_head_moving() {
        let f = fixture().await;
        let first = f.head();
        let plan =
            f.s.plan_create_branch(&f.id, "old".into(), first.clone(), false)
                .await
                .unwrap();
        f.t.commit("b.txt", "b\n", "moves HEAD");
        f.run(&plan).await.unwrap();
        assert_eq!(f.t.git(&["rev-parse", "old"]), first);
    }

    #[tokio::test]
    async fn tag_on_a_named_commit_survives_switching_branches() {
        let f = fixture().await;
        f.t.branch("other");
        let plan =
            f.s.plan_create_tag(&f.id, "v1".into(), "refs/heads/other".into(), None)
                .await
                .unwrap();
        f.t.git(&["switch", "-q", "other"]);
        f.run(&plan).await.unwrap();
        assert!(f.t.try_git(&["rev-parse", "--verify", "v1"]).is_ok());
    }

    #[tokio::test]
    async fn branch_with_checkout_expires_when_head_moves() {
        let f = fixture().await;
        let plan =
            f.s.plan_create_branch(&f.id, "made".into(), f.head(), true)
                .await
                .unwrap();
        f.t.commit("b.txt", "b\n", "moves HEAD");
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
    }

    #[test]
    fn checkout_target_dto_is_tagged_camel_case() {
        let t: CheckoutTargetDto =
            serde_json::from_str(r#"{"kind":"remote","fullName":"origin/x"}"#).unwrap();
        assert_eq!(
            t,
            CheckoutTargetDto::Remote {
                full_name: "origin/x".into()
            }
        );
        let t: CheckoutTargetDto =
            serde_json::from_str(r#"{"kind":"detached","oid":"ab"}"#).unwrap();
        assert_eq!(
            CheckoutTarget::from(t),
            CheckoutTarget::Detached { oid: "ab".into() }
        );
    }

    #[tokio::test]
    async fn delete_branch_plan_expires_when_the_branch_moves() {
        let f = fixture().await;
        f.t.branch("topic");
        let plan = f.s.plan_delete_branch(&f.id, "topic".into()).await.unwrap();
        f.t.git(&["checkout", "-q", "topic"]);
        f.t.commit("b.txt", "b\n", "moves topic");
        f.t.git(&["checkout", "-q", "-"]);
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert!(f.t.try_git(&["rev-parse", "--verify", "topic"]).is_ok());
        assert!(f.log.with("branch").is_empty());
    }

    #[tokio::test]
    async fn stash_push_pop_and_shifted_stash_plans() {
        let f = fixture().await;
        f.write("a.txt", "changed\n");
        let plan =
            f.s.plan_stash_push(&f.id, Some("wip".into()), false)
                .await
                .unwrap();
        f.run(&plan).await.unwrap();
        assert_eq!(f.t.git(&["stash", "list"]).lines().count(), 1);
        let c = f.last_change();
        assert!(c.refs && c.worktree, "{c:?}");
        let id = f.s.refs(&f.id).await.unwrap().stashes[0].target.clone();

        let pop =
            f.s.plan_stash_op(&f.id, StashOp::Pop, 0, id.clone())
                .await
                .unwrap();
        f.run(&pop).await.unwrap();
        assert!(f.t.git(&["stash", "list"]).is_empty());
        assert_eq!(
            std::fs::read_to_string(f.t.path().join("a.txt")).unwrap(),
            "changed\n"
        );

        // Drop plan for (0, A); a terminal push shifts A to index 1.
        f.t.git(&["stash", "push", "-q", "-m", "A"]);
        let a = f.s.refs(&f.id).await.unwrap().stashes[0].target.clone();
        let drop = f.s.plan_stash_op(&f.id, StashOp::Drop, 0, a).await.unwrap();
        assert!(drop.risky.is_some());
        f.write("a.txt", "other\n");
        f.t.git(&["stash", "push", "-q", "-m", "B"]);
        assert_eq!(kind(f.run(&drop).await), K::PlanExpired);
        assert_eq!(f.t.git(&["stash", "list"]).lines().count(), 2);
    }

    #[tokio::test]
    async fn stash_plans_are_refused_once_a_merge_starts_after_the_preview() {
        let f = fixture().await;
        f.write("a.txt", "stashed\n");
        f.t.git(&["stash", "push", "-q", "-m", "s"]);
        let st = f.s.refs(&f.id).await.unwrap().stashes[0].target.clone();
        let mut plans = Vec::new();
        for op in [StashOp::Apply, StashOp::Pop, StashOp::Drop] {
            plans.push(f.s.plan_stash_op(&f.id, op, 0, st.clone()).await.unwrap());
        }
        f.conflicting_branches();
        assert!(f.t.try_git(&["merge", "feat"]).is_err());
        for plan in &plans {
            let k = kind(f.run(plan).await);
            assert!(
                matches!(k, K::OperationInProgress | K::PlanExpired),
                "{k:?}"
            );
        }
        assert!(f.log.with("stash").is_empty());
        assert_eq!(f.t.git(&["stash", "list"]).lines().count(), 1);
    }

    #[tokio::test]
    async fn merge_plan_runs_and_conflict_invalidates_refs_and_worktree() {
        let f = fixture().await;
        let base = f.head_branch();
        f.t.git(&["checkout", "-q", "-b", "side"]);
        f.t.commit("s.txt", "s\n", "side");
        f.t.git(&["checkout", "-q", &base]);
        f.t.commit("b.txt", "b\n", "base");
        let plan =
            f.s.plan_merge(&f.id, "refs/heads/side".into())
                .await
                .unwrap();
        f.run(&plan).await.unwrap();
        assert!(f.t.path().join("s.txt").exists());
        let c = f.last_change();
        assert!(c.refs && c.worktree, "{c:?}");

        // A conflicting merge fails, yet git changed refs-visible state (MERGE_HEAD).
        f.conflicting_branches();
        let plan =
            f.s.plan_merge(&f.id, "refs/heads/feat".into())
                .await
                .unwrap();
        let graph = f.s.graph_page(&f.id, 0, 1).await.unwrap().graph_generation;
        assert_eq!(kind(f.run(&plan).await), K::MergeConflict);
        let c = f.last_change();
        assert!(c.refs && c.worktree && !c.config, "{c:?}");
        assert!(c.graph_generation > graph);
        assert_eq!(
            f.s.refs(&f.id).await.unwrap().operation,
            ggit_core::repo::RepoOperation::Merging
        );

        // While merging, other plans are refused; abort is the way out.
        assert_eq!(
            kind(
                f.s.plan_create_branch(&f.id, "x".into(), f.head(), false)
                    .await
            ),
            K::OperationInProgress
        );
        let abort = f.s.plan_merge_abort(&f.id).await.unwrap();
        assert!(abort.risky.is_some());
        f.run(&abort).await.unwrap();
        assert!(f.t.git(&["status", "--porcelain"]).is_empty());
        assert_eq!(kind(f.s.plan_merge_abort(&f.id).await), K::NotMerging);
    }

    #[tokio::test]
    async fn merge_abort_plan_expires_once_the_merge_is_gone() {
        let f = fixture().await;
        f.conflicting_branches();
        assert!(f.t.try_git(&["merge", "feat"]).is_err());
        let abort = f.s.plan_merge_abort(&f.id).await.unwrap();
        f.t.git(&["merge", "--abort"]);
        assert_eq!(kind(f.run(&abort).await), K::PlanExpired);
        assert!(f.log.with("merge").is_empty());
    }

    #[tokio::test]
    async fn merge_abort_plan_expires_when_a_conflict_is_resolved_after_the_preview() {
        let f = fixture().await;
        f.conflicting_branches();
        assert!(f.t.try_git(&["merge", "feat"]).is_err());
        let abort = f.s.plan_merge_abort(&f.id).await.unwrap();
        assert_eq!(
            abort.risky,
            Some(RiskyConsequence::AbortMerge {
                changed: 1,
                conflicted: 1
            })
        );
        std::fs::write(f.t.path().join("a.txt"), "resolved\n").unwrap();
        f.t.git(&["add", "a.txt"]);
        assert_eq!(kind(f.run(&abort).await), K::PlanExpired);
        assert!(f.log.with("merge").is_empty());
        let again = f.s.plan_merge_abort(&f.id).await.unwrap();
        assert_eq!(
            again.risky,
            Some(RiskyConsequence::AbortMerge {
                changed: 1,
                conflicted: 0
            })
        );
    }

    #[tokio::test]
    async fn merge_plan_expires_when_the_source_moves() {
        let f = fixture().await;
        f.t.branch("side");
        let plan =
            f.s.plan_merge(&f.id, "refs/heads/side".into())
                .await
                .unwrap();
        f.t.git(&["checkout", "-q", "side"]);
        f.t.commit("s.txt", "s\n", "moves side");
        f.t.git(&["checkout", "-q", "-"]);
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
    }

    #[tokio::test]
    async fn check_ref_name_reports_validity_and_existence() {
        let f = fixture().await;
        f.t.branch("topic");
        f.t.tag("v1", false);
        let check = |k, n: &str| f.s.check_ref_name(&f.id, k, n.into());
        let r = check(RefNameKind::Branch, "topic").await.unwrap();
        assert_eq!((r.ok, r.exists, r.reason), (true, true, None));
        let r = check(RefNameKind::Branch, "fresh").await.unwrap();
        assert_eq!((r.ok, r.exists), (true, false));
        let r = check(RefNameKind::Tag, "v1").await.unwrap();
        assert_eq!((r.ok, r.exists), (true, true));
        // A tag is not a branch.
        assert!(!check(RefNameKind::Branch, "v1").await.unwrap().exists);
        let r = check(RefNameKind::Branch, "-x").await.unwrap();
        assert_eq!((r.ok, r.exists), (false, false));
        assert_eq!(r.reason.as_deref(), Some("leadingDash"));
        assert_eq!(
            check(RefNameKind::Tag, "a b")
                .await
                .unwrap()
                .reason
                .as_deref(),
            Some("invalidCharacter")
        );
        // A name that is a folder of an existing one, or the other way round.
        f.t.branch("deep/er");
        let r = check(RefNameKind::Branch, "topic/sub").await.unwrap();
        assert_eq!((r.ok, r.exists), (true, true));
        assert_eq!(r.reason.as_deref(), Some("pathClash"));
        assert_eq!(r.clash.as_deref(), Some("topic"));
        let r = check(RefNameKind::Branch, "deep").await.unwrap();
        assert_eq!((r.exists, r.reason.as_deref()), (true, Some("pathClash")));
        assert_eq!(r.clash.as_deref(), Some("deep/er"));
        let r = check(RefNameKind::Branch, "topic").await.unwrap();
        assert_eq!((r.reason, r.clash), (None, None));
        // A read: no write lock, no event.
        let before = f.rec.changed().len();
        check(RefNameKind::Branch, "topic").await.unwrap();
        assert_eq!(f.rec.changed().len(), before);
    }

    #[test]
    fn invalidation_scopes_per_kind_and_outcome() {
        let scope = |refs, worktree| InvalidateScope {
            refs,
            worktree,
            config: false,
        };
        for k in [OpKind::Branch, OpKind::Tag] {
            assert_eq!(invalidation_for(k, Ok(())), scope(true, false));
        }
        for k in [
            OpKind::Checkout,
            OpKind::Merge,
            OpKind::Stash,
            OpKind::Commit,
        ] {
            assert_eq!(invalidation_for(k, Ok(())), scope(true, true));
        }
        for k in [OpKind::Paths, OpKind::Apply] {
            assert_eq!(invalidation_for(k, Ok(())), scope(false, true));
        }
        // `conflictedCount` is read with refs.
        assert_eq!(invalidation_for(OpKind::Resolve, Ok(())), scope(true, true));
        for k in [OpKind::Checkout, OpKind::Branch, OpKind::Stash] {
            assert_eq!(invalidation_for(k, Err(K::PatchFailed)), scope(false, true));
        }
        for e in [K::MergeConflict, K::StashConflict] {
            assert_eq!(invalidation_for(OpKind::Merge, Err(e)), scope(true, true));
        }
        // A refused stash apply/pop touched nothing git tracks: no refs refresh.
        assert_eq!(
            invalidation_for(OpKind::Stash, Err(K::StashBlocked)),
            scope(false, true)
        );
        // The mergetool: refs (the conflicted count) and the worktree, whatever happened.
        assert_eq!(
            invalidation_for(OpKind::Mergetool, Ok(())),
            scope(true, true)
        );
        for e in [K::MergetoolFailed, K::Cancelled, K::Timeout, K::Failed] {
            assert_eq!(
                invalidation_for(OpKind::Mergetool, Err(e)),
                scope(true, true)
            );
        }
    }

    #[test]
    fn invalidation_scopes_for_remote_kinds() {
        let scope = |refs, worktree, config| InvalidateScope {
            refs,
            worktree,
            config,
        };
        for k in [OpKind::Fetch, OpKind::Push] {
            assert_eq!(invalidation_for(k, Ok(())), scope(true, false, false));
        }
        assert_eq!(
            invalidation_for(OpKind::Pull, Ok(())),
            scope(true, true, false)
        );
        assert_eq!(
            invalidation_for(OpKind::Remote, Ok(())),
            scope(true, false, true)
        );
        for k in [OpKind::Clone, OpKind::Init] {
            assert_eq!(invalidation_for(k, Ok(())), scope(false, false, false));
        }
        assert_eq!(
            invalidation_for(OpKind::Pull, Err(K::MergeConflict)),
            scope(true, true, false)
        );
        assert_eq!(
            invalidation_for(OpKind::Push, Err(K::PushRejected)),
            scope(false, true, false)
        );
        // A failed or cancelled fetch (or pull) may have updated some remote-tracking refs.
        for k in [OpKind::Fetch, OpKind::Pull] {
            for e in [K::Cancelled, K::AuthFailed, K::Timeout] {
                assert_eq!(invalidation_for(k, Err(e)), scope(true, true, false));
            }
        }
    }

    #[tokio::test]
    async fn run_plan_refuses_clone_and_init_plans() {
        let f = fixture().await;
        let detached = |kind| OpPlan {
            kind,
            invocations: vec![ggit_core::cli::GitInvocation {
                args: vec!["init".into(), "--".into(), "/nowhere".into()],
                stdin: None,
            }],
            risky: None,
        };
        for kind in [OpKind::Clone, OpKind::Init] {
            let view = f.session().issue(detached(kind), Fingerprint::None);
            let err = f.run(&view).await.expect_err("refused");
            assert_eq!(err.kind(), K::Internal, "{kind:?}");
        }
        assert!(f.log.with("init").is_empty(), "git never ran");
    }

    #[tokio::test]
    async fn merge_plan_expires_when_a_tag_shadows_the_short_name() {
        let f = fixture().await;
        let base = f.head_branch();
        f.t.git(&["checkout", "-q", "-b", "side"]);
        f.t.commit("s.txt", "s\n", "side");
        f.t.git(&["checkout", "-q", &base]);
        f.t.commit("b.txt", "b\n", "base");
        f.t.branch("elsewhere");
        let plan =
            f.s.plan_merge(&f.id, "refs/heads/side".into())
                .await
                .unwrap();
        assert!(plan.commands[0].args.contains(&"side".to_string()));
        // `side` now names a tag first; git would merge that instead.
        f.t.git(&["tag", "side", "elsewhere"]);
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert!(f.log.with("merge").is_empty());
        assert!(!f.t.path().join("s.txt").exists());
    }

    #[tokio::test]
    async fn merge_plan_expires_when_head_switches_branch_at_the_same_commit() {
        let f = fixture().await;
        let base = f.head_branch();
        f.t.git(&["checkout", "-q", "-b", "side"]);
        f.t.commit("s.txt", "s\n", "side");
        f.t.git(&["checkout", "-q", &base]);
        f.t.branch("other");
        let plan =
            f.s.plan_merge(&f.id, "refs/heads/side".into())
                .await
                .unwrap();
        f.t.git(&["switch", "-q", "other"]);
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert!(f.log.with("merge").is_empty());
    }

    #[tokio::test]
    async fn checkout_plan_expires_when_head_detaches_and_commits_become_unreachable() {
        let f = fixture().await;
        let base = f.head_branch();
        f.t.branch("other");
        let plan =
            f.s.plan_checkout(
                &f.id,
                CheckoutTargetDto::Local {
                    name: "other".into(),
                },
            )
            .await
            .unwrap();
        assert_eq!(plan.risky, None);
        // Detach at the same commit, then add a commit only HEAD holds.
        f.t.git(&["switch", "-q", "--detach"]);
        f.t.commit("b.txt", "b\n", "unreferenced");
        let _ = base;
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert_eq!(f.head_branch(), "HEAD");
    }

    #[tokio::test]
    async fn checkout_plan_expires_when_only_the_detach_changes() {
        let f = fixture().await;
        f.t.branch("other");
        let plan =
            f.s.plan_checkout(
                &f.id,
                CheckoutTargetDto::Local {
                    name: "other".into(),
                },
            )
            .await
            .unwrap();
        f.t.git(&["switch", "-q", "--detach"]);
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
    }

    #[tokio::test]
    async fn delete_branch_plan_expires_when_unique_commits_change() {
        let f = fixture().await;
        f.t.branch("topic");
        let plan = f.s.plan_delete_branch(&f.id, "topic".into()).await.unwrap();
        assert_eq!(
            plan.risky,
            Some(RiskyConsequence::DeleteBranch {
                name: "topic".into(),
                unique_commits: 0
            })
        );
        f.t.git(&["checkout", "-q", "topic"]);
        f.t.commit("t.txt", "t\n", "only on topic");
        f.t.git(&["checkout", "-q", "-"]);
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert!(f.t.try_git(&["rev-parse", "--verify", "topic"]).is_ok());
    }

    #[tokio::test]
    async fn conflicting_stash_pop_invalidates_refs_and_worktree() {
        let f = fixture().await;
        f.write("a.txt", "stashed\n");
        f.t.git(&["stash", "push", "-q", "-m", "s"]);
        f.t.commit("a.txt", "committed\n", "diverge");
        let st = f.s.refs(&f.id).await.unwrap().stashes[0].target.clone();
        let plan = f.s.plan_stash_op(&f.id, StashOp::Pop, 0, st).await.unwrap();
        let graph = f.s.graph_page(&f.id, 0, 1).await.unwrap().graph_generation;
        assert_eq!(kind(f.run(&plan).await), K::StashConflict);
        let c = f.last_change();
        assert!(c.refs && c.worktree && !c.config, "{c:?}");
        assert!(c.graph_generation > graph);
        // A conflicted pop keeps the stash.
        assert_eq!(f.t.git(&["stash", "list"]).lines().count(), 1);
    }

    #[tokio::test]
    async fn blocked_stash_pop_refreshes_only_the_worktree() {
        let f = fixture().await;
        f.write("a.txt", "stashed\n");
        f.t.git(&["stash", "push", "-q", "-m", "s"]);
        f.write("a.txt", "local edit\n");
        let st = f.s.refs(&f.id).await.unwrap().stashes[0].target.clone();
        let plan = f.s.plan_stash_op(&f.id, StashOp::Pop, 0, st).await.unwrap();
        assert_eq!(kind(f.run(&plan).await), K::StashBlocked);
        let c = f.last_change();
        assert!(!c.refs && c.worktree && !c.config, "{c:?}");
        assert_eq!(f.t.git(&["stash", "list"]).lines().count(), 1);
    }

    // --- Conflict reads and resolution plans ---

    use ggit_core::ops::{HunkChoice, Side};

    impl Fixture {
        /// `git merge feat` stopped on a conflict in `a.txt`.
        fn merge_conflict(&self) {
            self.conflicting_branches();
            assert!(self.t.try_git(&["merge", "feat"]).is_err());
        }

        /// Paths with unmerged index stages, per `git ls-files -u`.
        fn unmerged(&self) -> String {
            self.t.git(&["ls-files", "-u"])
        }

        fn strings(paths: &[&str]) -> Vec<String> {
            paths.iter().map(|p| p.to_string()).collect()
        }
    }

    #[tokio::test]
    async fn take_side_previews_then_runs_once() {
        let f = fixture().await;
        f.merge_conflict();
        let state = f.s.operation_state(&f.id).await.unwrap();
        assert_eq!(state.operation, ggit_core::repo::RepoOperation::Merging);
        let file = f.s.conflict(&f.id, "a.txt".into()).await.unwrap();
        assert!(file.worktree_oid.is_some());

        let plan =
            f.s.plan_take_side(&f.id, Fixture::strings(&["a.txt"]), Side::Theirs)
                .await
                .unwrap();
        let shown: Vec<String> = plan.commands.iter().map(|c| c.args.join(" ")).collect();
        assert!(
            shown.iter().any(|c| c.contains("checkout --theirs")),
            "{shown:?}"
        );
        // Previewing ran nothing.
        assert!(f.log.with("checkout").is_empty());
        assert!(!f.unmerged().is_empty());

        f.run(&plan).await.unwrap();
        let text = std::fs::read_to_string(f.t.path().join("a.txt")).unwrap();
        assert_eq!(text, "feat\n");
        assert!(f.unmerged().is_empty());
        assert_eq!(f.log.with("checkout").len(), 1);
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
        assert_eq!(f.log.with("checkout").len(), 1);
    }

    #[tokio::test]
    async fn take_side_reports_not_conflicted_when_resolved_after_the_preview() {
        let f = fixture().await;
        f.merge_conflict();
        let plan =
            f.s.plan_take_side(&f.id, Fixture::strings(&["a.txt"]), Side::Ours)
                .await
                .unwrap();
        f.write("a.txt", "by hand\n");
        f.t.git(&["add", "a.txt"]);
        assert_eq!(kind(f.run(&plan).await), K::NotConflicted);
        assert!(f.log.with("checkout").is_empty());
    }

    #[tokio::test]
    async fn resolve_hunks_refuses_when_file_changed_after_preview() {
        let f = fixture().await;
        f.merge_conflict();
        let file = f.s.conflict(&f.id, "a.txt".into()).await.unwrap();
        let plan =
            f.s.plan_resolve_hunks(
                &f.id,
                "a.txt".into(),
                vec![HunkChoice::Theirs],
                file.worktree_oid.clone(),
            )
            .await
            .unwrap();
        // Edited in an editor after the preview, markers kept.
        let raw = std::fs::read_to_string(f.t.path().join("a.txt")).unwrap();
        f.write("a.txt", &format!("{raw}edited\n"));
        assert_eq!(kind(f.run(&plan).await), K::ConflictChanged);
        assert!(f.log.with("apply").is_empty());
        assert!(!f.unmerged().is_empty());

        // A stale `expected` is refused at plan time too.
        assert_eq!(
            kind(
                f.s.plan_resolve_text(&f.id, "a.txt".into(), "x\n".into(), file.worktree_oid)
                    .await
            ),
            K::ConflictChanged
        );
    }

    #[tokio::test]
    async fn resolve_text_runs_through_git_apply() {
        let f = fixture().await;
        f.merge_conflict();
        let file = f.s.conflict(&f.id, "a.txt".into()).await.unwrap();
        let plan =
            f.s.plan_resolve_text(&f.id, "a.txt".into(), "merged\n".into(), file.worktree_oid)
                .await
                .unwrap();
        f.run(&plan).await.unwrap();
        let text = std::fs::read_to_string(f.t.path().join("a.txt")).unwrap();
        assert_eq!(text, "merged\n");
        assert!(f.unmerged().is_empty());
        assert_eq!(f.log.with("apply").len(), 1);
    }

    #[tokio::test]
    async fn resolve_invalidates_refs_and_worktree() {
        let f = fixture().await;
        f.merge_conflict();
        f.write("a.txt", "resolved\n");
        let plan =
            f.s.plan_mark_resolved(&f.id, Fixture::strings(&["a.txt"]))
                .await
                .unwrap();
        let graph = f.s.graph_page(&f.id, 0, 1).await.unwrap().graph_generation;
        f.run(&plan).await.unwrap();
        assert!(f.unmerged().is_empty());
        let c = f.last_change();
        assert!(c.refs && c.worktree && !c.config, "{c:?}");
        assert!(c.graph_generation > graph);
    }

    /// On the base branch, `git rebase feat` stopped on a conflict in `a.txt`, which
    /// is then resolved and staged: the rebase can continue.
    fn resolved_rebase(f: &Fixture) {
        f.conflicting_branches();
        assert!(f.t.try_git(&["rebase", "feat"]).is_err());
        f.write("a.txt", "resolved\n");
        f.t.git(&["add", "a.txt"]);
    }

    #[tokio::test]
    async fn rebase_continue_expires_when_head_moved() {
        let f = fixture().await;
        resolved_rebase(&f);
        let plan = f.s.plan_rebase_continue(&f.id).await.unwrap();
        // HEAD (detached during the rebase) moves after the preview; the plan itself
        // would rebuild the same.
        f.t.git(&["commit", "-q", "--allow-empty", "-m", "sneaked in"]);
        let err = f.run(&plan).await.unwrap_err();
        assert_eq!(err.kind(), K::PlanExpired);
        assert!(err.to_string().contains("HEAD moved"), "{err}");
        assert!(f.log.with("--continue").is_empty());
    }

    #[tokio::test]
    async fn rebase_continue_runs_and_invalidates_refs_and_worktree() {
        let f = fixture().await;
        resolved_rebase(&f);
        let plan = f.s.plan_rebase_continue(&f.id).await.unwrap();
        f.run(&plan).await.unwrap();
        assert_eq!(f.log.with("--continue").len(), 1);
        assert_eq!(
            f.s.refs(&f.id).await.unwrap().operation,
            ggit_core::repo::RepoOperation::None
        );
        let c = f.last_change();
        assert!(c.refs && c.worktree, "{c:?}");
    }

    #[tokio::test]
    async fn rebase_continue_refuses_while_conflicts_remain() {
        let f = fixture().await;
        f.conflicting_branches();
        assert!(f.t.try_git(&["rebase", "feat"]).is_err());
        assert_eq!(
            kind(f.s.plan_rebase_continue(&f.id).await),
            K::ConflictsRemain
        );
    }

    // --- External mergetool ---

    impl Fixture {
        /// `git merge feat` stopped on a conflict in `a.txt`, with the mergetool `fake`
        /// running `cmd` (its exit code trusted). `merge.guitool` is set too, so a
        /// developer's own global `merge.guitool` never wins over it.
        async fn mergetool_conflict(&self, cmd: &str) {
            self.merge_conflict();
            for (k, v) in [
                ("merge.tool", "fake"),
                ("merge.guitool", "fake"),
                ("mergetool.fake.cmd", cmd),
                ("mergetool.fake.trustExitCode", "true"),
                ("mergetool.keepBackup", "false"),
            ] {
                self.t.git(&["config", k, v]);
            }
            self.config_changed().await;
        }

        /// What the watcher does on a config change (tests run without one).
        async fn config_changed(&self) {
            let all = crate::session::InvalidateScope::ALL;
            self.s.invalidate(&self.id, all).await.unwrap();
        }

        #[cfg(unix)]
        fn spawn_run(
            &self,
            plan: &OpPlanView,
        ) -> tokio::task::JoinHandle<Result<ExecResult, AppError>> {
            let (s, id, plan_id, cli) = (
                self.s.clone(),
                self.id.clone(),
                plan.plan_id.clone(),
                self.cli.clone(),
            );
            tokio::spawn(async move { s.run_plan(&id, &plan_id, &cli, None).await })
        }
    }

    #[cfg(unix)]
    async fn finished<T>(task: tokio::task::JoinHandle<T>) -> T {
        tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .expect("the run did not end")
            .unwrap()
    }

    #[cfg(unix)]
    /// A mergetool that records its process group, then waits 30 s for the user. It
    /// reports `started` only once `sleep` runs: a process still being forked when the
    /// group gets SIGTERM may miss it and live on until the SIGKILL after the grace.
    fn hanging_tool(dir: &std::path::Path) -> String {
        let d = dir.to_string_lossy();
        format!("ps -o pgid= -p $$ | tr -d ' ' > '{d}/pgid'; sleep 30 & touch '{d}/started'; wait")
    }

    #[tokio::test]
    async fn mergetool_config_and_plan_come_from_git_config() {
        let f = fixture().await;
        f.mergetool_conflict("true").await;
        let config = f.s.mergetool_config(&f.id).await.unwrap();
        assert_eq!(config.tool.as_deref(), Some("fake"));
        assert!(config.gui);
        if cfg!(windows) {
            // Cancel can't stop the tool there yet: every mergetool plan is refused.
            assert_eq!(
                kind(f.s.plan_mergetool(&f.id, "a.txt".into(), None).await),
                K::MergetoolUnavailable
            );
            return;
        }
        let plan =
            f.s.plan_mergetool(&f.id, "a.txt".into(), None)
                .await
                .unwrap();
        assert_eq!(
            plan.commands[0].args,
            [
                "--literal-pathspecs",
                "-c",
                "mergetool.writeToTemp=true",
                "mergetool",
                "--no-prompt",
                "--gui",
                "--",
                "a.txt"
            ]
        );
        assert!(f.log.with("mergetool").is_empty(), "previewing ran nothing");
        assert_eq!(
            kind(f.s.plan_mergetool(&f.id, "../x".into(), None).await),
            K::InvalidPath
        );
        f.t.git(&["config", "merge.guitool", "vimdiff"]);
        f.config_changed().await;
        assert_eq!(
            kind(f.s.plan_mergetool(&f.id, "a.txt".into(), None).await),
            K::MergetoolUnavailable
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_picked_mergetool_needs_no_config_and_is_checked_at_run() {
        let f = fixture().await;
        f.mergetool_conflict("true").await;
        f.t.git(&["config", "--unset", "merge.guitool"]);
        f.t.git(&["config", "--unset", "merge.tool"]);
        f.config_changed().await;
        assert_eq!(
            kind(f.s.plan_mergetool(&f.id, "a.txt".into(), None).await),
            K::MergetoolUnavailable
        );
        let plan =
            f.s.plan_mergetool(&f.id, "a.txt".into(), Some("meld".into()))
                .await
                .unwrap();
        assert!(plan.commands[0].args.contains(&"--tool=meld".to_string()));
        assert_eq!(
            kind(
                f.s.plan_mergetool(&f.id, "a.txt".into(), Some("vimdiff".into()))
                    .await
            ),
            K::MergetoolUnavailable
        );
    }

    // The fake tool is a shell command line.
    #[cfg(unix)]
    #[tokio::test]
    async fn mergetool_runs_streamed_resolves_and_invalidates_refs_and_worktree() {
        let f = fixture().await;
        f.mergetool_conflict(r#"printf 'merged\n' > "$MERGED""#)
            .await;
        let plan =
            f.s.plan_mergetool(&f.id, "a.txt".into(), None)
                .await
                .unwrap();
        f.run(&plan).await.unwrap();
        let text = std::fs::read_to_string(f.t.path().join("a.txt")).unwrap();
        assert_eq!(text, "merged\n");
        assert!(f.unmerged().is_empty());
        let c = f.last_change();
        assert!(c.refs && c.worktree && !c.config, "{c:?}");
        assert!(!f.s.running.contains(&plan.plan_id));
        assert_eq!(kind(f.run(&plan).await), K::PlanExpired);
    }

    // The fake tool is a shell command line.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_mergetool_is_classified_and_still_invalidates() {
        let f = fixture().await;
        f.mergetool_conflict("false").await;
        let plan =
            f.s.plan_mergetool(&f.id, "a.txt".into(), None)
                .await
                .unwrap();
        let before = f.rec.changed().len();
        assert_eq!(kind(f.run(&plan).await), K::MergetoolFailed);
        assert!(!f.unmerged().is_empty());
        assert_eq!(f.rec.changed().len(), before + 1);
        let c = f.last_change();
        assert!(c.refs && c.worktree, "{c:?}");
    }

    // Every mergetool plan is refused on Windows (`plan_mergetool`).
    #[cfg(not(windows))]
    #[tokio::test]
    async fn mergetool_is_refused_once_the_file_was_resolved_after_the_preview() {
        let f = fixture().await;
        f.mergetool_conflict("true").await;
        let plan =
            f.s.plan_mergetool(&f.id, "a.txt".into(), None)
                .await
                .unwrap();
        f.write("a.txt", "by hand\n");
        f.t.git(&["add", "a.txt"]);
        assert_eq!(kind(f.run(&plan).await), K::NotConflicted);
        assert!(f.log.with("mergetool").is_empty(), "git never ran");
    }

    // The fake tool is a shell command line.
    #[cfg(unix)]
    #[tokio::test]
    async fn cancelling_a_mergetool_kills_its_process_group() {
        let f = fixture().await;
        let dir = tempfile::tempdir().unwrap();
        f.mergetool_conflict(&hanging_tool(dir.path())).await;
        let plan =
            f.s.plan_mergetool(&f.id, "a.txt".into(), None)
                .await
                .unwrap();
        let running = f.spawn_run(&plan);
        let started = dir.path().join("started");
        eventually("the mergetool to start", || started.exists()).await;
        assert!(f.s.running.contains(&plan.plan_id));
        // Not a network operation: a fetch could run meanwhile.
        assert!(f.session().network_lock.try_lock().is_ok());

        let before = f.rec.changed().len();
        let cancelled_at = Instant::now();
        assert!(f.s.cancel_plan(&plan.plan_id, None));
        assert_eq!(kind(finished(running).await), K::Cancelled);
        assert!(
            cancelled_at.elapsed() < Duration::from_secs(2),
            "{:?}",
            cancelled_at.elapsed()
        );
        let pgid = std::fs::read_to_string(dir.path().join("pgid")).unwrap();
        let alive = std::process::Command::new("kill")
            .args(["-0", "--", &format!("-{}", pgid.trim())])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success();
        assert!(!alive, "a process of the tool's group survived");
        assert!(!f.s.running.contains(&plan.plan_id));
        assert!(!f.unmerged().is_empty(), "still conflicted");
        // git-mergetool has no signal trap: its BACKUP/BASE/LOCAL/REMOTE copies must
        // live in $TMPDIR (`mergetool.writeToTemp`), never beside the file.
        assert_eq!(
            f.t.git(&["status", "--porcelain", "--untracked-files=all"]),
            "UU a.txt",
            "a stopped mergetool left files in the working tree"
        );
        assert_eq!(f.rec.changed().len(), before + 1);
        let c = f.last_change();
        assert!(c.refs && c.worktree, "{c:?}");
    }

    // The fake tool is a shell command line.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_running_mergetool_holds_the_write_lock() {
        let f = fixture().await;
        let dir = tempfile::tempdir().unwrap();
        f.mergetool_conflict(&hanging_tool(dir.path())).await;
        f.write("b.txt", "new\n");
        let plan =
            f.s.plan_mergetool(&f.id, "a.txt".into(), None)
                .await
                .unwrap();
        let running = f.spawn_run(&plan);
        let started = dir.path().join("started");
        eventually("the mergetool to start", || started.exists()).await;

        let stage = f.plan(PathOp::Stage, &["b.txt"]).await.unwrap();
        let staging = f.spawn_run(&stage);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!staging.is_finished(), "stage ran during the mergetool");
        assert!(f.log.with("b.txt").is_empty());

        f.s.cancel_plan(&plan.plan_id, None);
        assert_eq!(kind(finished(running).await), K::Cancelled);
        finished(staging).await.unwrap();
        assert_eq!(f.log.with("b.txt").len(), 1);
    }

    #[tokio::test]
    async fn conflict_read_rejects_paths_outside_repo() {
        let f = fixture().await;
        f.merge_conflict();
        assert_eq!(
            kind(f.s.conflict(&f.id, "../x".into()).await),
            K::InvalidPath
        );
        let outside = Fixture::strings(&["../x"]);
        assert_eq!(
            kind(f.s.plan_take_side(&f.id, outside.clone(), Side::Ours).await),
            K::InvalidPath
        );
        assert_eq!(
            kind(f.s.plan_mark_resolved(&f.id, outside).await),
            K::InvalidPath
        );
        assert_eq!(
            kind(
                f.s.plan_resolve_hunks(&f.id, "../x".into(), vec![HunkChoice::Ours], None)
                    .await
            ),
            K::InvalidPath
        );
        assert_eq!(
            kind(
                f.s.plan_resolve_text(&f.id, "../x".into(), "x".into(), None)
                    .await
            ),
            K::InvalidPath
        );
    }
}
