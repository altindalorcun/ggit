//! The user's external editor: the configured command line is split into argv by ggit
//! (no shell, ever) and spawned directly with the file as its last argument.

use crate::repo::RepoError;
use std::ffi::OsStr;
use std::path::Path;
use std::process::{Command, Stdio};

/// Why an editor command line could not be split.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorCommandProblem {
    /// A `'` or `"` was never closed.
    UnclosedQuote,
    /// A `\` ends the line with nothing to escape.
    TrailingBackslash,
}

impl EditorCommandProblem {
    /// Stable code the UI can translate.
    pub fn code(self) -> &'static str {
        match self {
            EditorCommandProblem::UnclosedQuote => "unclosedQuote",
            EditorCommandProblem::TrailingBackslash => "trailingBackslash",
        }
    }
}

/// Splits a command line into words, POSIX-like: whitespace separates words; `'...'` is
/// literal; inside `"..."` only `\"` and `\\` are escapes (any other `\` stays); outside
/// quotes `\` escapes the next character. Adjacent quoted and bare parts join into one
/// word, and `""` is an empty word. An empty or blank line is `Ok(vec![])`.
pub fn split_command(cmd: &str) -> Result<Vec<String>, EditorCommandProblem> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut in_word = false;
    let mut chars = cmd.chars();
    while let Some(c) = chars.next() {
        match c {
            c if c.is_whitespace() => {
                if in_word {
                    words.push(std::mem::take(&mut cur));
                    in_word = false;
                }
            }
            '\'' => {
                in_word = true;
                loop {
                    match chars.next() {
                        Some('\'') => break,
                        Some(c) => cur.push(c),
                        None => return Err(EditorCommandProblem::UnclosedQuote),
                    }
                }
            }
            '"' => {
                in_word = true;
                loop {
                    match chars.next() {
                        Some('"') => break,
                        Some('\\') => match chars.clone().next() {
                            Some(n @ ('"' | '\\')) => {
                                chars.next();
                                cur.push(n);
                            }
                            _ => cur.push('\\'),
                        },
                        Some(c) => cur.push(c),
                        None => return Err(EditorCommandProblem::UnclosedQuote),
                    }
                }
            }
            '\\' => {
                in_word = true;
                match chars.next() {
                    Some(n) => cur.push(n),
                    None => return Err(EditorCommandProblem::TrailingBackslash),
                }
            }
            c => {
                in_word = true;
                cur.push(c);
            }
        }
    }
    if in_word {
        words.push(cur);
    }
    Ok(words)
}

/// [`split_command`] as the error the IPC reports (`invalidEditorCommand`).
pub fn parse_editor_command(cmd: &str) -> Result<Vec<String>, RepoError> {
    split_command(cmd).map_err(|p| RepoError::InvalidEditorCommand(p.code().into()))
}

/// Starts `argv[0] argv[1..] <file>` and returns at once: stdio is null, the child is not
/// waited on by the caller (a helper thread reaps it, so it never lingers as a zombie)
/// and, on Unix, runs in its own process group. `argv[0]` without a path separator is
/// looked up on `path_env`, which is also the child's `PATH`. A program that cannot be
/// found or started is `editorFailed` with the reason.
pub fn launch_editor(argv: &[String], file: &Path, path_env: &OsStr) -> Result<(), RepoError> {
    let Some(program) = argv.first() else {
        return Err(RepoError::InvalidEditorCommand("empty".into()));
    };
    let failed = |why: String| RepoError::EditorFailed(format!("{program}: {why}"));
    let resolved = if program.contains(['/', '\\']) {
        program.into()
    } else {
        let cwd = std::env::current_dir().map_err(|e| failed(e.to_string()))?;
        which::which_in(program, Some(path_env), cwd)
            .map_err(|_| failed("not found on PATH".into()))?
    };
    let mut cmd = Command::new::<std::path::PathBuf>(resolved);
    cmd.args(&argv[1..])
        .arg(file)
        .env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd.spawn().map_err(|e| failed(e.to_string()))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(s: &str) -> Vec<String> {
        split_command(s).unwrap()
    }

    #[test]
    fn splits_like_a_posix_shell_without_expanding_anything() {
        assert_eq!(split("code"), ["code"]);
        assert_eq!(
            split(r#"open -a "Visual Studio Code""#),
            ["open", "-a", "Visual Studio Code"]
        );
        assert_eq!(split("'sub l' --wait"), ["sub l", "--wait"]);
        assert_eq!(split(r"a\ b"), ["a b"]);
        assert_eq!(split(r#""""#), [""]);
        assert_eq!(split(""), Vec::<String>::new());
        assert_eq!(split("  \t "), Vec::<String>::new());
        assert_eq!(split("  a   b\tc "), ["a", "b", "c"]);
        // Inside double quotes only \" and \\ are escapes.
        assert_eq!(split(r#""a\"b\\c\d""#), [r#"a"b\c\d"#]);
        // Single quotes are literal, even a backslash.
        assert_eq!(split(r"'a\b'"), [r"a\b"]);
        // Parts join; no variable or glob expansion; `;` is an ordinary character.
        assert_eq!(split(r#"a"b c"'d e'f"#), ["ab cd ef"]);
        assert_eq!(split("$HOME * ; rm"), ["$HOME", "*", ";", "rm"]);
        assert_eq!(split(r#"x "it's""#), ["x", "it's"]);
        assert_eq!(split("İğş"), ["İğş"]);
    }

    #[test]
    fn refuses_unclosed_quotes_and_a_dangling_backslash() {
        assert_eq!(
            split_command(r#""oops"#),
            Err(EditorCommandProblem::UnclosedQuote)
        );
        assert_eq!(
            split_command("'oops"),
            Err(EditorCommandProblem::UnclosedQuote)
        );
        assert_eq!(
            split_command(r#""a\"#),
            Err(EditorCommandProblem::UnclosedQuote)
        );
        assert_eq!(
            split_command("a\\"),
            Err(EditorCommandProblem::TrailingBackslash)
        );
        let e = parse_editor_command("'x").unwrap_err();
        assert_eq!(e.kind(), crate::error::ErrorKind::InvalidEditorCommand);
        assert_eq!(e.to_string(), "invalid editor command: unclosedQuote");
    }

    #[test]
    fn a_missing_program_is_editor_failed() {
        let file = Path::new("/tmp/x");
        for program in ["/nonexistent/editor", "definitely-no-such-editor-xyz"] {
            let e =
                launch_editor(&[program.into()], file, OsStr::new("/usr/bin:/bin")).unwrap_err();
            assert_eq!(e.kind(), crate::error::ErrorKind::EditorFailed, "{program}");
            assert!(e.to_string().contains(program), "{e}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn spawns_with_the_extra_args_and_the_file_as_one_last_argument() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("argv out.txt");
        let script = dir.path().join("fake-editor");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > '{o}.tmp'\nprintf '%s\\n' \"$PATH\" >> '{o}.tmp'\nmv '{o}.tmp' '{o}'\n",
                o = out.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let file = dir.path().join("a b.txt");
        // Found by bare name on the given PATH, which the child inherits.
        let path_env = format!("{}:/usr/bin:/bin", dir.path().display());
        let argv = split("fake-editor --wait 'x y'");
        launch_editor(&argv, &file, OsStr::new(&path_env)).unwrap();
        let mut got = None;
        for _ in 0..200 {
            if let Ok(s) = std::fs::read_to_string(&out) {
                got = Some(s);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let got = got.expect("the editor did not run");
        let lines: Vec<&str> = got.lines().collect();
        assert_eq!(
            lines,
            ["--wait", "x y", file.to_str().unwrap(), path_env.as_str()]
        );
    }
}
