//! Intra-line (word-level) highlighting for paired deleted/added lines.

use similar::{Algorithm, ChangeTag, TextDiff};

/// Minimum share of characters two lines must have in common for highlights
/// to be shown (below it the lines are effectively unrelated: noise).
const MIN_SHARED: f64 = 0.3;
/// Lines longer than this (in chars) are not highlighted (minified files).
pub const MAX_HIGHLIGHT_CHARS: usize = 2_000;

#[derive(PartialEq, Clone, Copy)]
enum Class {
    Word,
    Space,
    Other,
}

fn class(c: char) -> Class {
    if c.is_alphanumeric() || c == '_' {
        Class::Word
    } else if c.is_whitespace() {
        Class::Space
    } else {
        Class::Other
    }
}

/// Splits into word runs, whitespace runs and single punctuation characters.
fn tokenize(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut prev: Option<Class> = None;
    for (i, c) in s.char_indices() {
        let cl = class(c);
        let split = match prev {
            None => false,
            Some(p) => p != cl || cl == Class::Other,
        };
        if split {
            out.push(&s[start..i]);
            start = i;
        }
        prev = Some(cl);
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

fn push_range(v: &mut Vec<[u32; 2]>, start: usize, end: usize) {
    if start >= end {
        return;
    }
    if let Some(last) = v.last_mut() {
        if last[1] as usize == start {
            last[1] = end as u32;
            return;
        }
    }
    v.push([start as u32, end as u32]);
}

/// Word-level diff of two lines. Returns the changed ranges of `old` and of
/// `new` as `[start, end)` **char (Unicode scalar) indices**.
///
/// Lines sharing less than 30% of their characters yield no highlights.
pub fn highlight(old: &str, new: &str) -> (Vec<[u32; 2]>, Vec<[u32; 2]>) {
    if old.chars().nth(MAX_HIGHLIGHT_CHARS).is_some()
        || new.chars().nth(MAX_HIGHLIGHT_CHARS).is_some()
    {
        return (Vec::new(), Vec::new());
    }
    let a = tokenize(old);
    let b = tokenize(new);
    let diff = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .timeout(super::DIFF_TIMEOUT)
        .diff_slices(&a, &b);

    let mut old_hl = Vec::new();
    let mut new_hl = Vec::new();
    let (mut old_pos, mut new_pos) = (0usize, 0usize);
    // Pending run of deleted / inserted tokens (as char strings with offsets).
    let mut del: Option<(usize, String)> = None;
    let mut ins: Option<(usize, String)> = None;

    let flush = |del: &mut Option<(usize, String)>,
                 ins: &mut Option<(usize, String)>,
                 old_hl: &mut Vec<[u32; 2]>,
                 new_hl: &mut Vec<[u32; 2]>| {
        match (del.take(), ins.take()) {
            (Some((os, o)), Some((ns, n))) => {
                // Trim the common prefix/suffix so `çalış` -> `çalışma` marks only `ma`.
                let oc: Vec<char> = o.chars().collect();
                let nc: Vec<char> = n.chars().collect();
                let max_pre = oc.len().min(nc.len());
                let pre = (0..max_pre).take_while(|&i| oc[i] == nc[i]).count();
                let max_suf = oc.len().min(nc.len()) - pre;
                let suf = (0..max_suf)
                    .take_while(|&i| oc[oc.len() - 1 - i] == nc[nc.len() - 1 - i])
                    .count();
                push_range(old_hl, os + pre, os + oc.len() - suf);
                push_range(new_hl, ns + pre, ns + nc.len() - suf);
            }
            (Some((os, o)), None) => push_range(old_hl, os, os + o.chars().count()),
            (None, Some((ns, n))) => push_range(new_hl, ns, ns + n.chars().count()),
            (None, None) => {}
        }
    };

    for change in diff.iter_all_changes() {
        let v: &str = change.value();
        let len = v.chars().count();
        match change.tag() {
            ChangeTag::Equal => {
                flush(&mut del, &mut ins, &mut old_hl, &mut new_hl);
                old_pos += len;
                new_pos += len;
            }
            ChangeTag::Delete => {
                let e = del.get_or_insert((old_pos, String::new()));
                e.1.push_str(v);
                old_pos += len;
            }
            ChangeTag::Insert => {
                let e = ins.get_or_insert((new_pos, String::new()));
                e.1.push_str(v);
                new_pos += len;
            }
        }
    }
    flush(&mut del, &mut ins, &mut old_hl, &mut new_hl);

    let total_old = old.chars().count();
    let total_new = new.chars().count();
    let changed_old: usize = old_hl.iter().map(|r| (r[1] - r[0]) as usize).sum();
    let shared = total_old.saturating_sub(changed_old);
    let denom = total_old.max(total_new);
    if denom == 0 || (shared as f64) / (denom as f64) < MIN_SHARED {
        return (Vec::new(), Vec::new());
    }
    (old_hl, new_hl)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_changed_char_after_tokenizing_punctuation() {
        assert_eq!(
            highlight("let x = 1;", "let x = 2;"),
            (vec![[8, 9]], vec![[8, 9]])
        );
    }

    #[test]
    fn unrelated_lines_have_no_highlights() {
        assert_eq!(highlight("abcdefgh", "zyxwvuts"), (vec![], vec![]));
    }

    #[test]
    fn very_long_lines_are_skipped_quickly() {
        let old = "a ".repeat(5_000);
        let new = "b ".repeat(5_000);
        let start = std::time::Instant::now();
        assert_eq!(highlight(&old, &new), (vec![], vec![]));
        assert!(start.elapsed() < std::time::Duration::from_millis(200));
    }

    #[test]
    fn indices_are_chars_not_bytes() {
        assert_eq!(highlight("çalış", "çalışma"), (vec![], vec![[5, 7]]));
        assert_eq!(highlight("ç = 1", "ç = 2"), (vec![[4, 5]], vec![[4, 5]]));
    }
}
