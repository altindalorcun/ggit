//! Commit and amend.

use super::{invocation, OpKind, OpPlan};
use crate::repo::RepoError;

/// `git -c i18n.commitEncoding=UTF-8 commit --cleanup=whitespace --file=- [--amend]`
/// with `message` (UTF-8) on stdin.
///
/// `--cleanup=whitespace` keeps lines starting with `#` (there is no commented
/// template in a GUI, so `#123 fix` is message text). The flip side: `#` lines that a
/// `prepare-commit-msg` hook adds also stay in the message. The encoding override keeps a
/// user's `i18n.commitEncoding` from labelling our UTF-8 bytes as something else.
/// Hooks run (no `--no-verify`, ADR-0002) and no identity is injected: git uses the
/// user's configuration. A message that is empty after trimming fails with
/// [`RepoError::EmptyMessage`].
pub fn plan_commit(message: &str, amend: bool) -> Result<OpPlan, RepoError> {
    if message.trim().is_empty() {
        return Err(RepoError::EmptyMessage);
    }
    let mut args = vec![
        "-c",
        "i18n.commitEncoding=UTF-8",
        "commit",
        "--cleanup=whitespace",
        "--file=-",
    ];
    if amend {
        args.push("--amend");
    }
    Ok(OpPlan::single(
        OpKind::Commit,
        invocation(&args, Some(message.as_bytes().to_vec())),
    ))
}
