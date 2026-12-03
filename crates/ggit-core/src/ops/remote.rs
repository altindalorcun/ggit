//! Fetch, pull and push (network), remote configuration, and rebase abort.
//!
//! Remote names in the argv are configured remotes (or validated new names), branch
//! names come from the repository's own refs, and every remote or URL operand follows
//! `--`, so nothing user-supplied can parse as an option.

use super::branch::{ensure_idle, git_err};
use super::clone::check_url;
use super::{invocation, OpKind, OpPlan, RiskyConsequence};
use crate::cli::{network_args, GitInvocation};
use crate::refs::{check_remote_name, count_exclusive};
use crate::repo::{operation, remote_names_longest_first, Repo, RepoError, RepoOperation};
use crate::status::status_without_upstream;
use gix::bstr::ByteSlice;
use gix::remote::Direction;
use gix::ObjectId;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use ts_rs::TS;

/// How a pull integrates the upstream's commits.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum PullMode {
    /// The user's `pull.rebase` / `pull.ff` (or `branch.<name>.rebase`) when set, else
    /// fast-forward only.
    Configured,
    /// `--ff-only`.
    FfOnly,
    /// `--no-rebase`: merge.
    Merge,
    /// `--rebase`.
    Rebase,
}

/// A network invocation: `-c protocol.ext.allow=never` and then `args`.
fn network(args: &[&str]) -> GitInvocation {
    GitInvocation {
        args: network_args(args.iter().copied()),
        stdin: None,
    }
}

fn no_remote() -> RepoError {
    RepoError::NoRemote("this repository has no remote".into())
}

/// The remote `name` is configured; else `refNotFound`.
fn require_remote(remotes: &[String], name: &str) -> Result<(), RepoError> {
    if remotes.iter().any(|r| r == name) {
        Ok(())
    } else {
        Err(RepoError::RefNotFound(format!("remote {name}")))
    }
}

/// HEAD's branch: full name and short name. `None` when HEAD is detached.
fn head_branch(git: &gix::Repository) -> Result<Option<(gix::refs::FullName, String)>, RepoError> {
    Ok(git.head_name().map_err(git_err)?.map(|full| {
        let short = full.shorten().to_string();
        (full, short)
    }))
}

/// A branch's upstream as `branch.<name>.remote` / `.merge` configure it.
struct Upstream {
    /// A configured remote's name.
    remote: String,
    /// The branch on the remote, as a full ref name (`refs/heads/main`).
    merge: String,
    /// Our remote-tracking ref of it (`refs/remotes/origin/main`).
    tracking: Option<gix::refs::FullName>,
}

/// The upstream of branch `full` when it is a branch of a configured remote; an
/// upstream that is a URL or the repository itself (`.`) is `None`.
fn upstream(
    git: &gix::Repository,
    remotes: &[String],
    full: &gix::refs::FullNameRef,
) -> Option<Upstream> {
    let short = full.shorten();
    let remote = match git.branch_remote_name(short, Direction::Fetch)? {
        gix::remote::Name::Symbol(name) => name.to_string(),
        gix::remote::Name::Url(_) => return None,
    };
    if !remotes.contains(&remote) {
        return None;
    }
    let merge = git.branch_remote_ref_name(full, Direction::Fetch)?.ok()?;
    let tracking = git
        .branch_remote_tracking_ref_name(full, Direction::Fetch)
        .and_then(Result::ok);
    Some(Upstream {
        remote,
        merge: merge.as_bstr().to_str_lossy().into_owned(),
        tracking,
    })
}

/// What `name` peels to, `None` when it is missing or unreadable.
fn ref_target(git: &gix::Repository, name: &gix::refs::FullNameRef) -> Option<ObjectId> {
    let mut r = git.try_find_reference(name).ok().flatten()?;
    r.peel_to_id().ok().map(gix::Id::detach)
}

/// `git fetch --all --progress`. Pruning follows the user's `fetch.prune`.
/// `noRemote` when no remote is configured.
pub fn plan_fetch_all(repo: &Repo) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    if remote_names_longest_first(&git).is_empty() {
        return Err(no_remote());
    }
    Ok(OpPlan::single(
        OpKind::Fetch,
        network(&["fetch", "--all", "--progress"]),
    ))
}

/// `git pull` for HEAD's branch, `mode` deciding how (see [`PullMode`]). `noUpstream`
/// when HEAD is detached or its branch has no upstream.
pub fn plan_pull(repo: &Repo, mode: PullMode) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    let (full, short) = head_branch(&git)?.ok_or_else(|| RepoError::NoUpstream("HEAD".into()))?;
    if !matches!(
        git.branch_remote_ref_name(full.as_ref(), Direction::Fetch),
        Some(Ok(_))
    ) {
        return Err(RepoError::NoUpstream(short));
    }
    let flag = match mode {
        PullMode::Configured if pull_configured(&git, &short) => None,
        PullMode::Configured | PullMode::FfOnly => Some("--ff-only"),
        PullMode::Merge => Some("--no-rebase"),
        PullMode::Rebase => Some("--rebase"),
    };
    let mut args = vec!["pull"];
    args.extend(flag);
    args.push("--progress");
    Ok(OpPlan::single(OpKind::Pull, network(&args)))
}

/// The user told git how to pull diverged history: `pull.rebase`, `pull.ff` or
/// `branch.<name>.rebase` is set in any config file.
fn pull_configured(git: &gix::Repository, branch: &str) -> bool {
    let config = git.config_snapshot();
    config.string("pull.rebase").is_some()
        || config.string("pull.ff").is_some()
        || config
            .string(format!("branch.{branch}.rebase").as_str())
            .is_some()
}

/// `git config --local pull.rebase <true|false>`: remembers the user's merge-or-rebase
/// choice for this repository. When `pull.ff` resolves to `only` (typically set
/// globally), a plain `git pull` would still refuse diverged history whatever
/// `pull.rebase` says, so `git config --local pull.ff true` is written too.
pub fn plan_remember_pull(repo: &Repo, rebase: bool) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    let value = if rebase { "true" } else { "false" };
    let mut invocations = vec![invocation(
        &["config", "--local", "pull.rebase", value],
        None,
    )];
    let ff_only = git
        .config_snapshot()
        .string("pull.ff")
        .is_some_and(|v| v.as_ref() as &[u8] == b"only");
    if ff_only {
        invocations.push(invocation(&["config", "--local", "pull.ff", "true"], None));
    }
    Ok(OpPlan {
        kind: OpKind::Remote,
        invocations,
        risky: None,
    })
}

/// Pushes HEAD's branch.
///
/// - Its upstream on a configured remote (and `remote` is `None` or names that
///   remote): `git push --progress -- <remote> refs/heads/<branch>:<upstream ref>`.
/// - Otherwise `git push --progress --set-upstream -- <remote>
///   refs/heads/<branch>:refs/heads/<branch>`, to `remote`, else the only configured
///   remote (`noRemote` when there are none or several).
/// - The refspec is always full ref names on both sides: a short one would be read as
///   "force" when the branch is named `+x`, and could resolve to a tag of the same name.
/// - `force_with_lease` adds `--force-with-lease=<remote ref>:<oid>`, the oid our
///   remote-tracking ref has now (empty, "must not exist", without one), and makes the
///   plan risky ([`RiskyConsequence::OverwriteRemote`]).
///
/// `remote` must be a configured remote (`refNotFound`). A detached or unborn HEAD has
/// nothing to push (`refNotFound`).
pub fn plan_push(
    repo: &Repo,
    remote: Option<&str>,
    force_with_lease: bool,
) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    let no_branch = || RepoError::RefNotFound("HEAD (no branch is checked out)".into());
    let (full, short) = head_branch(&git)?.ok_or_else(no_branch)?;
    let tip = git
        .head_id()
        .map_err(|_| RepoError::RefNotFound(short.clone()))?
        .detach();
    let remotes = remote_names_longest_first(&git);
    if let Some(name) = remote {
        require_remote(&remotes, name)?;
    }
    let up = upstream(&git, &remotes, full.as_ref())
        .filter(|u| remote.is_none_or(|name| name == u.remote));

    // `dest`: the full ref name on the remote, also what the lease protects.
    let (target, dest, tracking, set_upstream) = match up {
        Some(u) => (u.remote, u.merge, u.tracking, false),
        None => {
            let target = match (remote, remotes.as_slice()) {
                (Some(name), _) => name.to_string(),
                (None, [only]) => only.clone(),
                (None, []) => return Err(no_remote()),
                (None, _) => {
                    return Err(RepoError::NoRemote(
                        "several remotes are configured; choose one".into(),
                    ))
                }
            };
            let tracking =
                gix::refs::FullName::try_from(format!("refs/remotes/{target}/{short}")).ok();
            (target, format!("refs/heads/{short}"), tracking, true)
        }
    };

    let mut args = vec!["push".to_string(), "--progress".to_string()];
    if set_upstream {
        args.push("--set-upstream".into());
    }
    let mut risky = None;
    if force_with_lease {
        let expected = tracking.and_then(|t| ref_target(&git, t.as_ref()));
        let expected_hex = expected.map(|id| id.to_string()).unwrap_or_default();
        args.push(format!("--force-with-lease={dest}:{expected_hex}"));
        let commits = match expected {
            Some(id) => count_exclusive(&git, id, [tip])?,
            None => 0,
        };
        let branch = dest
            .strip_prefix("refs/heads/")
            .unwrap_or(&dest)
            .to_string();
        risky = Some(RiskyConsequence::OverwriteRemote {
            remote: target.clone(),
            branch,
            commits,
        });
    }
    args.push("--".into());
    args.push(target);
    // `full` comes from HEAD, so it starts with `refs/heads/`; neither side can start
    // with `+` or hold a `:` (ref names cannot).
    args.push(format!("{}:{dest}", full.as_bstr()));
    Ok(OpPlan {
        kind: OpKind::Push,
        invocations: vec![GitInvocation {
            args: network_args(args),
            stdin: None,
        }],
        risky,
    })
}

/// `git remote add -- <name> <url>`. `name` must be a valid ([`check_remote_name`]),
/// new remote name; `url` must pass [`check_url`].
pub fn plan_add_remote(repo: &Repo, name: &str, url: &str) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    check_remote_name(name)?;
    check_url(url)?;
    if remote_names_longest_first(&git).iter().any(|r| r == name) {
        return Err(RepoError::RefExists(format!("remote {name}")));
    }
    Ok(OpPlan::single(
        OpKind::Remote,
        invocation(&["remote", "add", "--", name, url], None),
    ))
}

/// `git remote remove -- <name>`. Not risky: only the remote's configuration and its
/// remote-tracking refs go; no local branch or commit is lost.
pub fn plan_remove_remote(repo: &Repo, name: &str) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    require_remote(&remote_names_longest_first(&git), name)?;
    Ok(OpPlan::single(
        OpKind::Remote,
        invocation(&["remote", "remove", "--", name], None),
    ))
}

/// `git rebase --abort`, risky: HEAD returns to the branch as it was before the rebase,
/// and every file that differs from HEAD now (staged, unstaged or conflicted) goes back
/// with it. `notRebasing` when no rebase is in progress.
pub fn plan_rebase_abort(repo: &Repo) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    if operation(&git) != RepoOperation::Rebasing {
        return Err(RepoError::NotRebasing);
    }
    let st = status_without_upstream(repo)?;
    let changed: HashSet<&str> = [&st.staged, &st.unstaged, &st.conflicted]
        .into_iter()
        .flatten()
        .map(|e| e.path.as_str())
        .collect();
    let count = |n: usize| u32::try_from(n).map_err(git_err);
    let mut plan = OpPlan::single(OpKind::Merge, invocation(&["rebase", "--abort"], None));
    plan.risky = Some(RiskyConsequence::AbortRebase {
        changed: count(changed.len())?,
        conflicted: count(st.conflicted.len())?,
    });
    Ok(plan)
}
