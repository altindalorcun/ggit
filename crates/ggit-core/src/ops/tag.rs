//! Tag creation and deletion.

use super::branch::{ensure_idle, ref_exists, resolve_commit};
use super::{invocation, OpKind, OpPlan};
use crate::refs::{check_ref_name, RefKind};
use crate::repo::{Repo, RepoError};

/// A lightweight tag (`git tag <name> <oid>`), or with a non-blank `message` an
/// annotated one (`git tag -a <name> -F - <oid>`, the message on stdin).
/// `target` is an object id or a full ref name.
pub fn plan_create_tag(
    repo: &Repo,
    name: &str,
    target: &str,
    message: Option<&str>,
) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    check_ref_name(RefKind::Tag, name)?;
    if ref_exists(&git, &format!("refs/tags/{name}"))? {
        return Err(RepoError::RefExists(name.to_string()));
    }
    let oid = resolve_commit(&git, target)?.to_string();
    match message.filter(|m| !m.trim().is_empty()) {
        None => Ok(OpPlan::single(
            OpKind::Tag,
            invocation(&["tag", name, &oid], None),
        )),
        Some(message) => Ok(OpPlan::single(
            OpKind::Tag,
            invocation(
                &[
                    "-c",
                    "i18n.commitEncoding=UTF-8",
                    "tag",
                    "-a",
                    name,
                    "-F",
                    "-",
                    &oid,
                ],
                Some(message.as_bytes().to_vec()),
            ),
        )),
    }
}

/// `git tag -d <name>`.
pub fn plan_delete_tag(repo: &Repo, name: &str) -> Result<OpPlan, RepoError> {
    let git = repo.gix();
    ensure_idle(&git)?;
    check_ref_name(RefKind::Tag, name)?;
    if !ref_exists(&git, &format!("refs/tags/{name}"))? {
        return Err(RepoError::RefNotFound(name.to_string()));
    }
    Ok(OpPlan::single(
        OpKind::Tag,
        invocation(&["tag", "-d", name], None),
    ))
}
