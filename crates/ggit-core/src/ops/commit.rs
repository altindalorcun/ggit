//! Commit and amend.

use super::{invocation, OpPlan};
use crate::repo::RepoError;

/// `git commit --cleanup=strip --file=- [--amend]` with `message` (UTF-8) on stdin.
///
/// Hooks run (no `--no-verify`, ADR-0002) and no identity is injected: git uses the
/// user's configuration. A message that is empty after trimming fails with
/// [`RepoError::EmptyMessage`]; `--cleanup=strip` also drops `#` comment lines, and a
/// message that is empty after that is refused by git ("Aborting commit due to empty
/// commit message", classified as `emptyMessage`).
pub fn plan_commit(message: &str, amend: bool) -> Result<OpPlan, RepoError> {
    if message.trim().is_empty() {
        return Err(RepoError::EmptyMessage);
    }
    let mut args = vec!["commit", "--cleanup=strip", "--file=-"];
    if amend {
        args.push("--amend");
    }
    Ok(OpPlan::single(invocation(
        &args,
        Some(message.as_bytes().to_vec()),
    )))
}
