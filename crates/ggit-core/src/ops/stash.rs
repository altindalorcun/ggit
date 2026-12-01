//! Stash push, apply, pop and drop.
//!
//! A stash is addressed by `stash@{<index>}`, but an index shifts whenever another
//! stash is pushed or dropped, so every builder also takes the stash commit's full id
//! and refuses (`refNotFound`) when the stash at that index is not that commit. The id
//! itself never reaches git.

use super::branch::ensure_idle;
use super::{invocation, OpKind, OpPlan, RiskyConsequence};
use crate::diff::stash_file_count;
use crate::repo::{stash_log, Repo, RepoError};
use crate::status::status;

/// `git stash push [-u] [-m <message>]`. A worktree with nothing to stash is
/// `nothingToStash` (untracked files count only with `include_untracked`).
/// The message becomes one line: control characters (newlines included) turn into
/// spaces; a blank message means no `-m`.
pub fn plan_stash_push(
    repo: &Repo,
    message: Option<&str>,
    include_untracked: bool,
) -> Result<OpPlan, RepoError> {
    ensure_idle(&repo.gix())?;
    let st = status(repo)?;
    let nothing = st.staged.is_empty()
        && st.unstaged.is_empty()
        && st.conflicted.is_empty()
        && (!include_untracked || st.untracked.is_empty());
    if nothing {
        return Err(RepoError::NothingToStash);
    }
    let mut args = vec!["stash", "push"];
    if include_untracked {
        args.push("-u");
    }
    let message = message.map(one_line).filter(|m| !m.is_empty());
    if let Some(m) = &message {
        args.push("-m");
        args.push(m);
    }
    Ok(OpPlan::single(OpKind::Stash, invocation(&args, None)))
}

fn one_line(message: &str) -> String {
    message
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .trim()
        .to_string()
}

/// The stash at `index`, checked against `expected_id`: `(message, commit id)`.
fn find_stash(
    repo: &Repo,
    index: u32,
    expected_id: &str,
) -> Result<(String, gix::ObjectId), RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    let not_found = || RepoError::RefNotFound(format!("stash@{{{index}}}"));
    let (_, message, id) = stash_log(&git)?
        .into_iter()
        .find(|(i, _, _)| *i == index)
        .ok_or_else(not_found)?;
    if !id.to_string().eq_ignore_ascii_case(expected_id) {
        return Err(not_found());
    }
    Ok((message, id))
}

fn stash_plan(
    repo: &Repo,
    verb: &str,
    index: u32,
    expected_id: &str,
) -> Result<(OpPlan, String, gix::ObjectId), RepoError> {
    let (message, id) = find_stash(repo, index, expected_id)?;
    let name = format!("stash@{{{index}}}");
    let plan = OpPlan::single(OpKind::Stash, invocation(&["stash", verb, &name], None));
    Ok((plan, message, id))
}

/// `git stash apply stash@{<index>}`; the stash is kept.
pub fn plan_stash_apply(repo: &Repo, index: u32, expected_id: &str) -> Result<OpPlan, RepoError> {
    Ok(stash_plan(repo, "apply", index, expected_id)?.0)
}

/// `git stash pop stash@{<index>}`; the stash is dropped when it applies cleanly.
pub fn plan_stash_pop(repo: &Repo, index: u32, expected_id: &str) -> Result<OpPlan, RepoError> {
    Ok(stash_plan(repo, "pop", index, expected_id)?.0)
}

/// `git stash drop stash@{<index>}`, risky: says what the stash holds.
pub fn plan_stash_drop(repo: &Repo, index: u32, expected_id: &str) -> Result<OpPlan, RepoError> {
    let (mut plan, message, id) = stash_plan(repo, "drop", index, expected_id)?;
    let files = stash_file_count(&repo.gix(), id)?;
    plan.risky = Some(RiskyConsequence::DropStash {
        index,
        message,
        files,
    });
    Ok(plan)
}
