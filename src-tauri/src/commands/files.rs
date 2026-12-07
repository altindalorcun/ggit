//! Opening a working-tree file in the user's editor, or showing it in the file manager.
//! Neither is a git command, so nothing reaches the Command Log.

use crate::session::AppError;
use crate::state::AppState;
use ggit_core::editor::{launch_editor, parse_editor_command};
use ggit_core::paths::resolve_worktree_path;
use ggit_core::repo::{RepoError, RepoId};
use std::path::PathBuf;
use tauri::State;

/// The absolute path of the repo-relative `path` (validated by `resolve_worktree_path`).
fn absolute(state: &AppState, id: &str, path: &str) -> Result<PathBuf, AppError> {
    let repo = state.sessions.get(id)?.repo()?;
    Ok(resolve_worktree_path(&PathBuf::from(repo.id()), path)?)
}

/// Opens the file: with the system default app when `command` is blank, else with the
/// editor `command` (split into words by ggit, no shell; the file is the last argument).
pub async fn open_in_editor_with(
    state: &AppState,
    id: &str,
    path: &str,
    command: &str,
) -> Result<(), AppError> {
    let abs = absolute(state, id, path)?;
    let argv = parse_editor_command(command)?;
    if argv.is_empty() {
        return tauri_plugin_opener::open_path(&abs, None::<&str>)
            .map_err(|e| RepoError::EditorFailed(e.to_string()).into());
    }
    // The login shell may run the first time: keep it off the async workers.
    let path_env = tauri::async_runtime::spawn_blocking({
        let provider = state.path_provider();
        move || provider()
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(launch_editor(&argv, &abs, &path_env)?)
}

#[tauri::command]
pub async fn open_in_editor(
    state: State<'_, AppState>,
    repo_id: RepoId,
    path: String,
    command: String,
) -> Result<(), AppError> {
    open_in_editor_with(&state, &repo_id, &path, &command).await
}

/// Shows the file selected in Finder / Files / Explorer.
#[tauri::command]
pub async fn reveal_in_folder(
    state: State<'_, AppState>,
    repo_id: RepoId,
    path: String,
) -> Result<(), AppError> {
    let abs = absolute(&state, &repo_id, &path)?;
    tauri_plugin_opener::reveal_item_in_dir(&abs)
        .map_err(|e| RepoError::EditorFailed(e.to_string()).into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use ggit_core::error::ErrorKind;
    use ggit_core::testing::TestRepo;
    use std::ffi::OsString;
    use std::sync::Arc;

    async fn open() -> (TestRepo, AppState, String) {
        let t = TestRepo::new();
        t.commit("a b.txt", "x\n", "first");
        let state = AppState::with_path_provider(Arc::new(|| OsString::from("/usr/bin:/bin")));
        let id = state
            .sessions
            .open(t.path().to_string_lossy().into_owned())
            .await
            .unwrap()
            .id;
        (t, state, id)
    }

    async fn kind(state: &AppState, id: &str, path: &str, command: &str) -> ErrorKind {
        open_in_editor_with(state, id, path, command)
            .await
            .unwrap_err()
            .kind()
    }

    #[tokio::test]
    async fn refuses_bad_paths_bad_commands_and_missing_programs() {
        let (_t, state, id) = open().await;
        assert_eq!(
            kind(&state, &id, "../x", "code").await,
            ErrorKind::InvalidPath
        );
        assert_eq!(
            kind(&state, &id, ".git/config", "code").await,
            ErrorKind::InvalidPath
        );
        assert_eq!(
            kind(&state, &id, "a b.txt", "/nonexistent/editor").await,
            ErrorKind::EditorFailed
        );
        assert_eq!(
            kind(&state, &id, "a b.txt", "no-such-editor-xyz --wait").await,
            ErrorKind::EditorFailed
        );
        assert_eq!(
            kind(&state, &id, "a b.txt", "code \"oops").await,
            ErrorKind::InvalidEditorCommand
        );
        assert_eq!(
            kind(&state, "nope", "a b.txt", "code").await,
            ErrorKind::NotOpen
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_path_with_spaces_arrives_as_one_last_argument() {
        use std::os::unix::fs::PermissionsExt;
        let (t, state, id) = open().await;
        let scratch = tempfile::tempdir().unwrap();
        let out = scratch.path().join("argv.txt");
        let script = scratch.path().join("editor.sh");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > '{o}.tmp'\nmv '{o}.tmp' '{o}'\n",
                o = out.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let command = format!("'{}' --wait", script.display());
        open_in_editor_with(&state, &id, "a b.txt", &command)
            .await
            .unwrap();
        let mut got = None;
        for _ in 0..200 {
            if let Ok(s) = std::fs::read_to_string(&out) {
                got = Some(s);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let got = got.expect("the editor did not run");
        let root = std::fs::canonicalize(t.path()).unwrap();
        let want = format!("--wait\n{}\n", root.join("a b.txt").display());
        assert_eq!(got, want);
    }
}
