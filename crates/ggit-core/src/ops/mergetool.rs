//! Opening a conflicted file in the user's external mergetool (`git mergetool`).
//!
//! The tool is git's own `merge.guitool` / `merge.tool` configuration, and the user's
//! `mergetool.*` settings (`keepBackup`, `trustExitCode`, ...) apply unchanged. The two
//! overrides are `mergetool.writeToTemp=true`, and `mergetool.keepBackup=false` when the
//! user hasn't set `keepBackup` (see [`plan_mergetool`]). The plan runs through the
//! streaming runner, so it is cancellable (its process group is killed) and waits for the tool as long as it takes.

use super::{invocation, OpKind, OpPlan};
use crate::conflict::{conflict_file, ConflictKind, ConflictText, TextUnavailable};
use crate::repo::{Repo, RepoError};
use serde::Serialize;
use std::time::Duration;
use ts_rs::TS;

/// How long a mergetool run may go without output before it is stopped: the user may
/// keep the tool open for as long as they like, so in practice never.
pub const MERGETOOL_INACTIVITY: Duration = Duration::from_secs(24 * 60 * 60);

/// Tools that need a terminal (git would start them without one, and they would hang).
/// Matched as a prefix of the configured name (`vimdiff3`, `nvimdiff1`, ...);
/// `gvimdiff` opens a window of its own and is allowed.
const TERMINAL_TOOLS: [&str; 3] = ["vimdiff", "nvimdiff", "emerge"];

/// The graphical mergetools the user may pick by name (`git mergetool --tool=<name>`); the
/// terminal ones (`vimdiff`, `emerge`, ...) are left out. [`GuiMergetool`] mirrors it for the UI.
pub const GUI_MERGETOOLS: &[&str] = &[
    "araxis",
    "bc",
    "bc3",
    "bc4",
    "deltawalker",
    "diffmerge",
    "diffuse",
    "ecmerge",
    "guiffy",
    "gvimdiff",
    "kdiff3",
    "meld",
    "opendiff",
    "p4merge",
    "smerge",
    "tkdiff",
    "vscode",
    "xxdiff",
];

/// [`GUI_MERGETOOLS`] as a type, exported to TS (the const array there is checked against it).
/// A unit test keeps the two in step.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum GuiMergetool {
    Araxis,
    Bc,
    Bc3,
    Bc4,
    Deltawalker,
    Diffmerge,
    Diffuse,
    Ecmerge,
    Guiffy,
    Gvimdiff,
    Kdiff3,
    Meld,
    Opendiff,
    P4merge,
    Smerge,
    Tkdiff,
    Vscode,
    Xxdiff,
}

/// The mergetool git would start.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MergetoolConfig {
    /// `merge.guitool` when set, else `merge.tool`; `None` when neither is.
    pub tool: Option<String>,
    /// The tool is `merge.guitool` (run with `--gui`).
    pub gui: bool,
}

/// The configured mergetool, from every config file git reads: `merge.guitool` when set
/// (`gui: true`), else `merge.tool`, else none. An empty value counts as unset.
pub fn mergetool_config(repo: &Repo) -> Result<MergetoolConfig, RepoError> {
    let g = repo.gix();
    let config = g.config_snapshot();
    let value = |key: &str| {
        config
            .string(key)
            .map(|v| v.to_string())
            .filter(|v| !v.trim().is_empty())
    };
    Ok(match (value("merge.guitool"), value("merge.tool")) {
        (Some(tool), _) => MergetoolConfig {
            tool: Some(tool),
            gui: true,
        },
        (None, tool) => MergetoolConfig { tool, gui: false },
    })
}

/// `git --literal-pathspecs -c mergetool.writeToTemp=true mergetool --no-prompt [--gui]
/// -- <path>` (`--gui` when the tool is `merge.guitool`), an [`OpKind::Mergetool`] plan.
///
/// `writeToTemp` is always forced: git-mergetool has no signal trap, so the
/// `_BACKUP_`/`_BASE_`/`_LOCAL_`/`_REMOTE_` copies it writes beside the file by default
/// would stay in the working tree after a cancel (and a later "stage all" would commit
/// them). In `$TMPDIR` they are harmless.
///
/// `-c mergetool.keepBackup=false` follows it only when `mergetool.keepBackup` is set in
/// no config git reads (a valueless key counts as set, and an invalid value is left to git): git's default `true` would leave an untracked `<file>.orig` (the
/// conflict-marked copy) after every successful merge, which ggit has no use for. A user
/// who set it (either way) gets what they asked for. The other `mergetool.*` settings apply.
///
/// Refused before git runs:
/// - `mergetoolUnavailable` on Windows, where Cancel could not stop the tool yet (no job
///   object kills its process tree), when no tool is configured, or when the tool needs a
///   terminal (`vimdiff*`, `nvimdiff*`, `emerge*`);
/// - `conflictUnsupported` unless both sides have the file (`BothModified`,
///   `BothAdded`) as a regular file: for a delete/modify conflict, a symlink or a
///   submodule git mergetool asks on stdin instead of starting the tool;
/// - `notConflicted` / `invalidPath` as for [`conflict_file`].
///
/// `tool: Some(name)` is the user's own pick (a ggit setting): it must be in
/// [`GUI_MERGETOOLS`] (else `mergetoolUnavailable`), adds `--tool=<name>` (before `--`,
/// after `--no-prompt`) and skips both the "nothing configured" refusal and `--gui`.
/// `None` follows git's configuration as above.
pub fn plan_mergetool(repo: &Repo, path: &str, tool: Option<&str>) -> Result<OpPlan, RepoError> {
    // TODO(windows): offer it once a job object lets Cancel stop the tool (cli/stream.rs).
    if cfg!(windows) {
        return Err(RepoError::MergetoolUnavailable(
            "the external mergetool isn't supported on Windows yet".into(),
        ));
    }
    let config = match tool {
        Some(tool) if !GUI_MERGETOOLS.contains(&tool) => {
            return Err(RepoError::MergetoolUnavailable("unknown tool".into()));
        }
        Some(_) => None,
        None => {
            let config = mergetool_config(repo)?;
            let Some(configured) = config.tool.as_deref() else {
                return Err(RepoError::MergetoolUnavailable(
                    "no merge.tool or merge.guitool is configured".into(),
                ));
            };
            if TERMINAL_TOOLS.iter().any(|t| configured.starts_with(t)) {
                return Err(RepoError::MergetoolUnavailable(format!(
                    "{configured} needs a terminal; configure a graphical mergetool"
                )));
            }
            Some(config)
        }
    };
    let file = conflict_file(repo, path)?;
    if !matches!(
        file.kind,
        ConflictKind::BothModified | ConflictKind::BothAdded
    ) {
        return Err(RepoError::ConflictUnsupported(format!(
            "{path}: git mergetool cannot open a {:?} conflict; take a side",
            file.kind
        )));
    }
    if let ConflictText::Unavailable {
        reason: reason @ (TextUnavailable::Symlink | TextUnavailable::Submodule),
    } = file.text
    {
        return Err(RepoError::ConflictUnsupported(format!(
            "{path}: git mergetool cannot open a {reason:?} conflict; take a side"
        )));
    }
    let mut args = vec!["--literal-pathspecs", "-c", "mergetool.writeToTemp=true"];
    let keep_backup = repo
        .gix()
        .config_snapshot()
        .try_boolean("mergetool.keepBackup");
    if matches!(keep_backup, Ok(None)) {
        args.extend(["-c", "mergetool.keepBackup=false"]);
    }
    args.extend(["mergetool", "--no-prompt"]);
    let tool_arg;
    match (tool, &config) {
        (Some(tool), _) => {
            tool_arg = format!("--tool={tool}");
            args.push(&tool_arg);
        }
        (None, Some(config)) if config.gui => args.push("--gui"),
        _ => {}
    }
    args.extend(["--", path]);
    Ok(OpPlan::single(OpKind::Mergetool, invocation(&args, None)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gui_mergetool_enum_matches_the_list_in_order() {
        let all = [
            GuiMergetool::Araxis,
            GuiMergetool::Bc,
            GuiMergetool::Bc3,
            GuiMergetool::Bc4,
            GuiMergetool::Deltawalker,
            GuiMergetool::Diffmerge,
            GuiMergetool::Diffuse,
            GuiMergetool::Ecmerge,
            GuiMergetool::Guiffy,
            GuiMergetool::Gvimdiff,
            GuiMergetool::Kdiff3,
            GuiMergetool::Meld,
            GuiMergetool::Opendiff,
            GuiMergetool::P4merge,
            GuiMergetool::Smerge,
            GuiMergetool::Tkdiff,
            GuiMergetool::Vscode,
            GuiMergetool::Xxdiff,
        ];
        let names: Vec<String> = all
            .iter()
            .map(|t| {
                serde_json::to_value(t)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(names, GUI_MERGETOOLS);
        // A new variant must be added to `all` above: this match stops compiling otherwise.
        for t in all {
            match t {
                GuiMergetool::Araxis
                | GuiMergetool::Bc
                | GuiMergetool::Bc3
                | GuiMergetool::Bc4
                | GuiMergetool::Deltawalker
                | GuiMergetool::Diffmerge
                | GuiMergetool::Diffuse
                | GuiMergetool::Ecmerge
                | GuiMergetool::Guiffy
                | GuiMergetool::Gvimdiff
                | GuiMergetool::Kdiff3
                | GuiMergetool::Meld
                | GuiMergetool::Opendiff
                | GuiMergetool::P4merge
                | GuiMergetool::Smerge
                | GuiMergetool::Tkdiff
                | GuiMergetool::Vscode
                | GuiMergetool::Xxdiff => {}
            }
        }
    }
}
