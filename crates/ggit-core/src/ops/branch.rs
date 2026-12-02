//! Branch creation, checkout, rename and delete.
//!
//! Every name in the argv is either validated by [`check_ref_name`] or looked up as an
//! existing ref, and every start point or detached target is resolved to a full object
//! id here, so nothing user-supplied that could parse as an option reaches git.

use super::{invocation, OpKind, OpPlan, RiskyConsequence};
use crate::refs::{
    check_ref_name, ref_path_clash, ref_path_clash_except, unique_commit_count,
    unique_commit_count_keeping, RefKind,
};
use crate::repo::{
    operation, remote_names_longest_first, split_remote_branch, Repo, RepoError, RepoOperation,
};
use gix::ObjectId;

/// What to switch to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CheckoutTarget {
    /// An existing local branch.
    Local { name: String },
    /// An existing remote-tracking branch, by short name (`origin/feat`).
    Remote { full_name: String },
    /// A commit, as a detached HEAD.
    Detached { oid: String },
}

pub(super) fn git_err(e: impl std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// Refuses while a merge, rebase, cherry-pick, ... is unfinished.
pub(super) fn ensure_idle(repo: &gix::Repository) -> Result<(), RepoError> {
    let name = match operation(repo) {
        RepoOperation::None => return Ok(()),
        RepoOperation::Merging => "merging",
        RepoOperation::Rebasing => "rebasing",
        RepoOperation::CherryPicking => "cherryPicking",
        RepoOperation::Reverting => "reverting",
        RepoOperation::Bisecting => "bisecting",
        RepoOperation::ApplyingMailbox => "applyingMailbox",
    };
    Err(RepoError::OperationInProgress(name.to_string()))
}

/// Resolves a full object id or a full ref name (`refs/...`) to the commit it names;
/// anything else is [`RepoError::RefNotFound`].
pub(super) fn resolve_commit(repo: &gix::Repository, spec: &str) -> Result<ObjectId, RepoError> {
    let not_found = || RepoError::RefNotFound(spec.to_string());
    if spec.starts_with("refs/") {
        let mut r = repo
            .try_find_reference(spec)
            .map_err(git_err)?
            .ok_or_else(not_found)?;
        let id = r.peel_to_id().map_err(|_| not_found())?.detach();
        return commit_of(repo, id).ok_or_else(not_found);
    }
    let hex = spec.len() == repo.object_hash().len_in_hex()
        && spec.bytes().all(|b| b.is_ascii_hexdigit());
    if !hex {
        return Err(not_found());
    }
    let id = ObjectId::from_hex(spec.as_bytes()).map_err(|_| not_found())?;
    commit_of(repo, id).ok_or_else(not_found)
}

/// The commit `id` peels to, or `None` when the object is missing or not commit-ish.
fn commit_of(repo: &gix::Repository, id: ObjectId) -> Option<ObjectId> {
    let commit = repo.find_object(id).ok()?.peel_to_commit().ok()?;
    Some(commit.id)
}

pub(super) fn ref_exists(repo: &gix::Repository, full: &str) -> Result<bool, RepoError> {
    Ok(repo.try_find_reference(full).map_err(git_err)?.is_some())
}

fn local_exists(repo: &gix::Repository, name: &str) -> Result<bool, RepoError> {
    ref_exists(repo, &format!("refs/heads/{name}"))
}

/// A new branch or tag `name` must not exist, nor clash with one by path.
pub(super) fn ensure_new(repo: &Repo, kind: RefKind, name: &str) -> Result<(), RepoError> {
    let full = match kind {
        RefKind::Branch => format!("refs/heads/{name}"),
        RefKind::Tag => format!("refs/tags/{name}"),
    };
    if ref_exists(&repo.gix(), &full)? || ref_path_clash(repo, kind, name)?.is_some() {
        return Err(RepoError::RefExists(name.to_string()));
    }
    Ok(())
}

fn require_local(repo: &gix::Repository, name: &str) -> Result<(), RepoError> {
    check_ref_name(RefKind::Branch, name)?;
    if local_exists(repo, name)? {
        Ok(())
    } else {
        Err(RepoError::RefNotFound(name.to_string()))
    }
}

/// The current branch's short name, `None` when detached or unborn.
fn head_branch(repo: &gix::Repository) -> Result<Option<String>, RepoError> {
    Ok(repo
        .head_name()
        .map_err(git_err)?
        .map(|n| n.shorten().to_string()))
}

/// Switching away from a detached HEAD whose commits nothing else reaches leaves them
/// behind (still in the reflog for a while, but on no branch).
fn leave_commits_risk(
    repo: &Repo,
    keep: Option<ObjectId>,
) -> Result<Option<RiskyConsequence>, RepoError> {
    let git = repo.gix();
    if head_branch(&git)?.is_some() {
        return Ok(None);
    }
    let Ok(head) = git.head_id() else {
        return Ok(None);
    };
    let head = head.detach();
    if keep == Some(head) {
        return Ok(None);
    }
    let count = unique_commit_count_keeping(repo, head, None, keep)?;
    Ok((count > 0).then(|| RiskyConsequence::LeaveCommits {
        count,
        head: head.to_hex_with_len(7).to_string(),
    }))
}

/// `git branch <name> <oid>`, or `git switch -c <name> <oid>` with `checkout`.
/// `start` is an object id or a full ref name.
pub fn plan_create_branch(
    repo: &Repo,
    name: &str,
    start: &str,
    checkout: bool,
) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    check_ref_name(RefKind::Branch, name)?;
    ensure_new(repo, RefKind::Branch, name)?;
    let oid = resolve_commit(&git, start)?.to_string();
    if !checkout {
        let inv = invocation(&["branch", name, &oid], None);
        return Ok(OpPlan::single(OpKind::Branch, inv));
    }
    let mut plan = OpPlan::single(
        OpKind::Checkout,
        invocation(&["switch", "-c", name, &oid], None),
    );
    plan.risky = leave_commits_risk(repo, ObjectId::from_hex(oid.as_bytes()).ok())?;
    Ok(plan)
}

/// Switches HEAD: a local branch, a remote branch (reusing the local branch of the
/// same name, else creating a tracking one) or a detached commit.
pub fn plan_checkout(repo: &Repo, target: CheckoutTarget) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    let (args, keep): (Vec<String>, Option<ObjectId>) = match target {
        CheckoutTarget::Local { name } => {
            require_local(&git, &name)?;
            (vec!["switch".into(), name], None)
        }
        CheckoutTarget::Remote { full_name } => {
            if full_name.starts_with('-') {
                return Err(RepoError::InvalidRefName {
                    reason: "leadingDash".into(),
                });
            }
            if !ref_exists(&git, &format!("refs/remotes/{full_name}"))? {
                return Err(RepoError::RefNotFound(full_name));
            }
            let names = remote_names_longest_first(&git);
            let Some((_, branch)) = split_remote_branch(&names, &full_name) else {
                return Err(RepoError::RefNotFound(full_name));
            };
            check_ref_name(RefKind::Branch, branch)?;
            if local_exists(&git, branch)? {
                (vec!["switch".into(), branch.to_string()], None)
            } else {
                // Name the local branch explicitly: git's own guess from `--track` drops
                // only the first path component, so `team/alpha/feature/x` would become
                // `alpha/feature/x`.
                (
                    vec![
                        "switch".into(),
                        "-c".into(),
                        branch.to_string(),
                        "--track".into(),
                        full_name,
                    ],
                    None,
                )
            }
        }
        CheckoutTarget::Detached { oid } => {
            let id = resolve_commit(&git, &oid)?;
            (
                vec!["switch".into(), "--detach".into(), id.to_string()],
                Some(id),
            )
        }
    };
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut plan = OpPlan::single(OpKind::Checkout, invocation(&argv, None));
    plan.risky = leave_commits_risk(repo, keep)?;
    Ok(plan)
}

/// `git branch -m <old> <new>`.
pub fn plan_rename_branch(repo: &Repo, old: &str, new: &str) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    require_local(&git, old)?;
    check_ref_name(RefKind::Branch, new)?;
    // Renaming `a` to `a/b` is fine for git: it moves the ref out of the way first.
    let clash = ref_path_clash_except(repo, RefKind::Branch, new, Some(old))?;
    if local_exists(&git, new)? || clash.is_some() {
        return Err(RepoError::RefExists(new.to_string()));
    }
    Ok(OpPlan::single(
        OpKind::Branch,
        invocation(&["branch", "-m", old, new], None),
    ))
}

/// `git branch -D <name>`, always risky: says how many commits only this branch holds.
pub fn plan_delete_branch(repo: &Repo, name: &str) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    require_local(&git, name)?;
    if head_branch(&git)?.as_deref() == Some(name) {
        return Err(RepoError::BranchCheckedOut(name.to_string()));
    }
    let full = format!("refs/heads/{name}");
    let tip = resolve_commit(&git, &full)?;
    let unique_commits = unique_commit_count(repo, tip, Some(&full))?;
    let mut plan = OpPlan::single(OpKind::Branch, invocation(&["branch", "-D", name], None));
    plan.risky = Some(RiskyConsequence::DeleteBranch {
        name: name.to_string(),
        unique_commits,
    });
    Ok(plan)
}
