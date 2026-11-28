//! Login-shell PATH resolution. A macOS app launched from Finder/Dock inherits only
//! `/usr/bin:/bin:/usr/sbin:/sbin`, which hides Homebrew's git, hooks and credential
//! helpers; the user's login shell knows the real PATH.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(unix)]
const MARKER: &str = "__GGIT_PATH__";

/// Directories appended after the inherited and login PATH entries.
#[cfg(unix)]
const FALLBACKS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
#[cfg(not(unix))]
const FALLBACKS: &[&str] = &[];

/// The shell ggit asks for the login PATH: `$SHELL`, else a platform default.
pub fn default_login_shell() -> PathBuf {
    match std::env::var_os("SHELL") {
        Some(s) if !s.is_empty() => PathBuf::from(s),
        _ if cfg!(target_os = "macos") => PathBuf::from("/bin/zsh"),
        _ => PathBuf::from("/bin/sh"),
    }
}

/// Extracts the text between the two PATH markers, ignoring any shell startup noise.
#[cfg(unix)]
fn extract_marked(out: &str) -> Option<&str> {
    let start = out.find(MARKER)? + MARKER.len();
    let len = out[start..].find(MARKER)?;
    let path = &out[start..start + len];
    (!path.is_empty()).then_some(path)
}

/// Runs `<shell> -l -c 'printf ... "$PATH"'` (login, non-interactive) and returns the
/// PATH it printed. `None` on any failure or when it takes longer than `timeout`.
/// Blocking: call off the async runtime's worker threads. Always `None` on Windows.
#[cfg(unix)]
pub fn resolve_login_path(shell: Option<&Path>, timeout: Duration) -> Option<OsString> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let shell = shell
        .map(Path::to_path_buf)
        .unwrap_or_else(default_login_shell);
    let script = format!("printf \"\\n{MARKER}%s{MARKER}\" \"$PATH\"");
    let mut child = Command::new(&shell)
        .arg("-l")
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        // Stop at the closing marker: a daemon started by the shell's rc files may keep
        // stdout open long after the shell printed the PATH.
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if extract_marked(&String::from_utf8_lossy(&buf)).is_some() {
                        break;
                    }
                }
            }
        }
        let _ = tx.send(buf);
    });
    let received = rx.recv_timeout(timeout);
    let _ = child.kill();
    let _ = child.wait();
    let buf = received.ok()?;
    let text = String::from_utf8_lossy(&buf);
    extract_marked(&text).map(OsString::from)
}

#[cfg(not(unix))]
pub fn resolve_login_path(_shell: Option<&Path>, _timeout: Duration) -> Option<OsString> {
    None
}

/// Login entries first, then inherited, then fallbacks; de-duplicated keeping the
/// first occurrence.
pub fn effective_path(inherited: Option<OsString>, login: Option<OsString>) -> OsString {
    let mut seen: Vec<PathBuf> = Vec::new();
    let sources = [login, inherited];
    let fallbacks = FALLBACKS.iter().map(PathBuf::from);
    let all = sources
        .iter()
        .flatten()
        .flat_map(|p| std::env::split_paths(p).collect::<Vec<_>>())
        .chain(fallbacks);
    for entry in all {
        if !entry.as_os_str().is_empty() && !seen.contains(&entry) {
            seen.push(entry);
        }
    }
    std::env::join_paths(&seen).unwrap_or_else(|_| OsStr::new("").to_os_string())
}
