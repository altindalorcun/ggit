//! Merge and merge abort.

use super::branch::{ensure_idle, ref_exists, resolve_commit};
use super::{invocation, OpKind, OpPlan, RiskyConsequence};
use crate::repo::{operation, Repo, RepoError, RepoOperation};
use crate::status::status_without_upstream;
use std::collections::HashSet;

/// `git -c i18n.commitEncoding=UTF-8 merge --no-edit <source>`. `source` is an
/// existing full ref name under `refs/heads/` or `refs/remotes/`. Git names the merge
/// after the argument as typed (a full name gives "Merge branch 'refs/heads/x'"), so
/// git gets the short name ("Merge branch 'x'" / "Merge remote-tracking branch
/// 'origin/x'") whenever that resolves to this very ref, else the full name. Git's `merge.ff` decides whether it fast-forwards; merging HEAD's own
/// branch or an ancestor is allowed (git says "Already up to date").
pub fn plan_merge(repo: &Repo, source: &str) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    if !(source.starts_with("refs/heads/") || source.starts_with("refs/remotes/")) {
        return Err(RepoError::RefNotFound(source.to_string()));
    }
    resolve_commit(&git, source)?;
    let arg = merge_arg(&git, source)?;
    let inv = invocation(
        &[
            "-c",
            "i18n.commitEncoding=UTF-8",
            "merge",
            "--no-edit",
            &arg,
        ],
        None,
    );
    Ok(OpPlan::single(OpKind::Merge, inv))
}

/// `git merge --abort`, risky: every tracked file that differs from HEAD (staged,
/// unstaged or conflicted, resolved ones included) goes back to its pre-merge state.
/// `notMerging` when no merge is in progress.
pub fn plan_merge_abort(repo: &Repo) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    if operation(&git) != RepoOperation::Merging {
        return Err(RepoError::NotMerging);
    }
    let st = status_without_upstream(repo)?;
    let changed: HashSet<&str> = [&st.staged, &st.unstaged, &st.conflicted]
        .into_iter()
        .flatten()
        .map(|e| e.path.as_str())
        .collect();
    let mut plan = OpPlan::single(OpKind::Merge, invocation(&["merge", "--abort"], None));
    plan.risky = Some(RiskyConsequence::AbortMerge {
        changed: u32::try_from(changed.len()).map_err(|e| RepoError::Git(e.to_string()))?,
        conflicted: u32::try_from(st.conflicted.len())
            .map_err(|e| RepoError::Git(e.to_string()))?,
    });
    Ok(plan)
}

/// The short form of `full` when git would resolve it to `full` and nothing else (and
/// it cannot parse as an option or an object id), else `full` itself.
fn merge_arg(git: &gix::Repository, full: &str) -> Result<String, RepoError> {
    let short = full
        .strip_prefix("refs/heads/")
        .or_else(|| full.strip_prefix("refs/remotes/"))
        .unwrap_or(full);
    let id_like = short.len() >= 4 && short.bytes().all(|b| b.is_ascii_hexdigit());
    if short.starts_with('-') || id_like {
        return Ok(full.to_string());
    }
    // `$GIT_DIR/<short>` is git's first rev-parse rule: pseudo-refs (any case, as the
    // filesystem may be case-insensitive) and any file at that path win over branches.
    const PSEUDO_REFS: [&str; 9] = [
        "HEAD",
        "FETCH_HEAD",
        "ORIG_HEAD",
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "REBASE_HEAD",
        "AUTO_MERGE",
        "BISECT_HEAD",
    ];
    if short.starts_with("refs/")
        || PSEUDO_REFS.iter().any(|p| p.eq_ignore_ascii_case(short))
        || git.git_dir().join(short).symlink_metadata().is_ok()
    {
        return Ok(full.to_string());
    }
    // The remaining places `git rev-parse` looks, in order (gitrevisions(7)). A bare
    // `short` is not looked up: gix would expand it to this very ref.
    let candidates = [
        format!("refs/{short}"),
        format!("refs/tags/{short}"),
        format!("refs/heads/{short}"),
        format!("refs/remotes/{short}"),
        format!("refs/remotes/{short}/HEAD"),
    ];
    for candidate in candidates {
        if candidate != full && ref_exists(git, &candidate).unwrap_or(true) {
            return Ok(full.to_string());
        }
    }
    Ok(short.to_string())
}
