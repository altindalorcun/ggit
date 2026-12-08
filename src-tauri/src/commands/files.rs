//! Opening a working-tree file in the user's editor, or showing it in the file manager.
//! Neither is a git command, so nothing reaches the Command Log.

use crate::session::AppError;
use crate::state::AppState;
use ggit_core::editor::{launch_editor, parse_editor_command};
use ggit_core::paths::resolve_worktree_path;
use ggit_core::repo::{RepoError, RepoId};
use std::path::{Path, PathBuf};
use tauri::State;

/// The absolute path of the repo-relative `path` (validated by `resolve_worktree_path`).
fn absolute(state: &AppState, id: &str, path: &str) -> Result<PathBuf, AppError> {
    let repo = state.sessions.get(id)?.repo()?;
    Ok(resolve_worktree_path(&PathBuf::from(repo.id()), path)?)
}

/// What to do with the empty editor setting. Never the file's own default handler on
/// macOS and Windows (that would run `.command`, `.exe`, ... files).
#[derive(Debug, PartialEq, Eq)]
pub enum DefaultOpen {
    /// Start this program with the file as the last argument.
    Spawn(Vec<String>),
    /// Hand the file to the system opener (xdg-open), which picks by MIME type.
    Opener,
    /// Do not open: the file looks like a program.
    Refuse,
}

/// True when running the file could be what an opener does with it.
fn looks_runnable(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    name.ends_with(".desktop") || name.ends_with(".appimage") || has_exec_bit(path)
}

#[cfg(unix)]
fn has_exec_bit(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn has_exec_bit(_path: &Path) -> bool {
    false
}

/// The choice for `os` (`std::env::consts::OS` values), given the absolute `path`.
pub fn default_open_strategy(path: &Path, os: &str) -> DefaultOpen {
    match os {
        "macos" => DefaultOpen::Spawn(vec!["/usr/bin/open".into(), "-t".into()]),
        "windows" => DefaultOpen::Spawn(vec!["notepad.exe".into()]),
        _ if looks_runnable(path) => DefaultOpen::Refuse,
        _ => DefaultOpen::Opener,
    }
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
    let (argv, is_default) = if argv.is_empty() {
        match default_open_strategy(&abs, std::env::consts::OS) {
            DefaultOpen::Refuse => {
                return Err(RepoError::OpenFailed("refused to open a program file".into()).into())
            }
            DefaultOpen::Opener => {
                return tauri_plugin_opener::open_path(&abs, None::<&str>)
                    .map_err(|e| RepoError::OpenFailed(e.to_string()).into());
            }
            DefaultOpen::Spawn(argv) => (argv, true),
        }
    } else {
        (argv, false)
    };
    // The login shell may run the first time: keep it off the async workers.
    let path_env = tauri::async_runtime::spawn_blocking({
        let provider = state.path_provider();
        move || provider()
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?;
    launch_editor(&argv, &abs, &path_env).map_err(|e| match e {
        RepoError::EditorFailed(m) if is_default => RepoError::OpenFailed(m).into(),
        e => e.into(),
    })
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
        .map_err(|e| RepoError::OpenFailed(e.to_string()).into())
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

    #[test]
    fn macos_and_windows_never_use_the_default_handler() {
        let p = Path::new("/x/run.command");
        assert_eq!(
            default_open_strategy(p, "macos"),
            DefaultOpen::Spawn(vec!["/usr/bin/open".into(), "-t".into()])
        );
        assert_eq!(
            default_open_strategy(Path::new("C:\\x\\a.bat"), "windows"),
            DefaultOpen::Spawn(vec!["notepad.exe".into()])
        );
    }

    #[test]
    fn linux_refuses_desktop_and_appimage_files() {
        for n in ["a.desktop", "A.DESKTOP", "x.AppImage", "x.appimage"] {
            assert_eq!(
                default_open_strategy(Path::new(n), "linux"),
                DefaultOpen::Refuse,
                "{n}"
            );
        }
        assert_eq!(
            default_open_strategy(Path::new("/nonexistent/a.txt"), "linux"),
            DefaultOpen::Opener
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_executable_bit_file_is_never_handed_to_the_opener() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("tool");
        std::fs::write(&f, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(default_open_strategy(&f, "linux"), DefaultOpen::Refuse);
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(default_open_strategy(&f, "linux"), DefaultOpen::Opener);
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
