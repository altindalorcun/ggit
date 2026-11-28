//! Single-hunk patches for `git apply`, rebuilt from the exact bytes of both sides.

use crate::diff::worktree::BlobMode;
use crate::diff::{LineKind, RawHunk};

/// How the patch introduces the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FileHeader {
    /// Both sides exist; modes are left alone.
    Modified,
    /// The old side is absent (`--- /dev/null`).
    NewFile(BlobMode),
    /// The new side is absent (`+++ /dev/null`).
    Deleted(BlobMode),
}

const NO_NEWLINE: &[u8] = b"\\ No newline at end of file\n";

/// A git-style patch applying exactly `hunk` to `path`. Line bytes are copied verbatim
/// (CR, invalid UTF-8 and all); a line without a final `\n` is followed by git's
/// `\ No newline at end of file` marker. The patch is always forward (old -> new);
/// callers reverse it with `git apply --reverse`.
pub(crate) fn build_patch(path: &str, header: FileHeader, hunk: &RawHunk<'_>) -> Vec<u8> {
    let a = quote_path("a/", path);
    let b = quote_path("b/", path);
    // Like git, a name containing a space gets a trailing tab on the ---/+++ lines.
    let tab = |name: &str| if name.contains(' ') { "\t" } else { "" };
    let mut out = format!("diff --git {a} {b}\n");
    let (old_name, new_name) = match header {
        FileHeader::Modified => (format!("{a}{}", tab(&a)), format!("{b}{}", tab(&b))),
        FileHeader::NewFile(mode) => {
            out.push_str(&format!("new file mode {}\n", mode.octal()));
            ("/dev/null".to_string(), format!("{b}{}", tab(&b)))
        }
        FileHeader::Deleted(mode) => {
            out.push_str(&format!("deleted file mode {}\n", mode.octal()));
            (format!("{a}{}", tab(&a)), "/dev/null".to_string())
        }
    };
    out.push_str(&format!(
        "--- {old_name}\n+++ {new_name}\n{}\n",
        hunk.header()
    ));
    let mut out = out.into_bytes();
    for line in &hunk.lines {
        out.push(match line.kind {
            LineKind::Context => b' ',
            LineKind::Del => b'-',
            LineKind::Add => b'+',
        });
        out.extend_from_slice(line.bytes);
        if !line.bytes.ends_with(b"\n") {
            out.push(b'\n');
            out.extend_from_slice(NO_NEWLINE);
        }
    }
    out
}

/// `prefix` + `path`, C-quoted the way git quotes names with `core.quotePath=false`:
/// control characters, DEL, `"` and `\` are escaped and the whole name is wrapped in
/// double quotes; anything else (spaces, non-ASCII) is written raw.
fn quote_path(prefix: &str, path: &str) -> String {
    let needs = |c: char| c < ' ' || c == '\x7f' || c == '"' || c == '\\';
    let name = format!("{prefix}{path}");
    if !name.chars().any(needs) {
        return name;
    }
    let mut q = String::with_capacity(name.len() + 2);
    q.push('"');
    for c in name.chars() {
        match c {
            '\x07' => q.push_str("\\a"),
            '\x08' => q.push_str("\\b"),
            '\t' => q.push_str("\\t"),
            '\n' => q.push_str("\\n"),
            '\x0b' => q.push_str("\\v"),
            '\x0c' => q.push_str("\\f"),
            '\r' => q.push_str("\\r"),
            '"' => q.push_str("\\\""),
            '\\' => q.push_str("\\\\"),
            c if needs(c) => q.push_str(&format!("\\{:03o}", c as u32)),
            c => q.push(c),
        }
    }
    q.push('"');
    q
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoting_matches_git() {
        assert_eq!(quote_path("a/", "plain.txt"), "a/plain.txt");
        assert_eq!(quote_path("a/", "with space.txt"), "a/with space.txt");
        assert_eq!(quote_path("a/", "çalışma.txt"), "a/çalışma.txt");
        assert_eq!(quote_path("a/", "-dash"), "a/-dash");
        assert_eq!(quote_path("b/", "t\tq\"b\\n\n"), "\"b/t\\tq\\\"b\\\\n\\n\"");
        assert_eq!(quote_path("a/", "x\x01\x7f"), "\"a/x\\001\\177\"");
    }
}
