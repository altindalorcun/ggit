//! Git's conflict markers, parsed into common and conflicting regions.

use super::{Eol, Region};

/// A marker line, by kind; `Start` and `End` carry their label.
#[derive(Debug, PartialEq, Eq)]
enum Marker<'a> {
    Start(&'a str),
    Base,
    Separator,
    End(&'a str),
}

/// `line` without its line ending (`\r\n` or `\n`).
fn strip_eol(line: &str) -> &str {
    match line.strip_suffix('\n') {
        Some(l) => l.strip_suffix('\r').unwrap_or(l),
        None => line,
    }
}

/// The marker `line` is for markers of `size` characters, if any: `<`, `|` or `>` × size
/// followed by a space (then the label) or the end of the line; `=` × size followed by
/// the end of the line.
fn marker(line: &str, size: usize) -> Option<Marker<'_>> {
    let body = strip_eol(line);
    let ch = *body.as_bytes().first()?;
    if !matches!(ch, b'<' | b'|' | b'=' | b'>') {
        return None;
    }
    let run = body.as_bytes().get(..size)?;
    if !run.iter().all(|&b| b == ch) {
        return None;
    }
    // The run is ASCII, so `size` is a char boundary.
    let rest = &body[size..];
    let label = if rest.is_empty() {
        Some("")
    } else {
        rest.strip_prefix(' ')
    };
    match ch {
        b'=' => rest.is_empty().then_some(Marker::Separator),
        b'<' => label.map(Marker::Start),
        b'>' => label.map(Marker::End),
        _ => label.map(|_| Marker::Base),
    }
}

/// Whether `text` has a line opening a conflict block (`<` × `marker_size`).
pub(crate) fn has_start_marker(text: &str, marker_size: usize) -> bool {
    text.split_inclusive('\n')
        .any(|line| matches!(marker(line, marker_size), Some(Marker::Start(_))))
}

/// How many lines of `text` are conflict markers of `marker_size` characters (`<`, `|`,
/// `=` or `>`, as [`parse_markers`] reads them), wherever they are: in a block or stray.
pub(crate) fn count_markers(text: &str, marker_size: usize) -> usize {
    text.split_inclusive('\n')
        .filter(|line| marker(line, marker_size).is_some())
        .count()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Outside,
    Ours,
    Base,
    Theirs,
}

/// Splits `text` into common regions and conflict blocks delimited by markers of
/// `marker_size` characters. Every region keeps each line's own ending, so the common
/// texts plus one side of each block rebuild that side's file byte for byte. Marker
/// lines outside a block other than `<` are content (a Markdown setext `=======`).
/// `None` when a block is unclosed, nested, or has its markers out of order.
pub(crate) fn parse_markers(text: &str, marker_size: usize) -> Option<Vec<Region>> {
    let mut regions = Vec::new();
    let mut common = String::new();
    let mut ours = String::new();
    let mut base: Option<String> = None;
    let mut theirs = String::new();
    let mut ours_label = String::new();
    let mut state = State::Outside;
    for line in text.split_inclusive('\n') {
        let m = marker(line, marker_size);
        match (state, m) {
            (State::Outside, Some(Marker::Start(label))) => {
                if !common.is_empty() {
                    regions.push(Region::Common {
                        text: std::mem::take(&mut common),
                    });
                }
                ours_label = label.to_string();
                state = State::Ours;
            }
            (State::Outside, _) => common.push_str(line),
            // Nested block.
            (_, Some(Marker::Start(_))) => return None,
            (State::Ours, Some(Marker::Base)) => {
                base = Some(String::new());
                state = State::Base;
            }
            (State::Ours | State::Base, Some(Marker::Separator)) => state = State::Theirs,
            (State::Ours, None) => ours.push_str(line),
            (State::Base, None) => base.get_or_insert_with(String::new).push_str(line),
            (State::Theirs, Some(Marker::End(label))) => {
                regions.push(Region::Conflict {
                    ours: std::mem::take(&mut ours),
                    base: base.take(),
                    theirs: std::mem::take(&mut theirs),
                    ours_label: std::mem::take(&mut ours_label),
                    theirs_label: label.to_string(),
                });
                state = State::Outside;
            }
            (State::Theirs, None) => theirs.push_str(line),
            // A marker out of order: `>` before `=`, a second `|` or `=`.
            (_, Some(_)) => return None,
        }
    }
    if state != State::Outside {
        return None;
    }
    if !common.is_empty() {
        regions.push(Region::Common { text: common });
    }
    Some(regions)
}

/// The line endings of the whole raw file: `None` when it has no line break.
pub(crate) fn detect_eol(raw: &[u8]) -> Eol {
    let (mut lf, mut crlf) = (false, false);
    for (i, &b) in raw.iter().enumerate() {
        if b == b'\n' {
            if i > 0 && raw[i - 1] == b'\r' {
                crlf = true;
            } else {
                lf = true;
            }
        }
    }
    match (lf, crlf) {
        (false, false) => Eol::None,
        (true, false) => Eol::Lf,
        (false, true) => Eol::Crlf,
        (true, true) => Eol::Mixed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn common(text: &str) -> Region {
        Region::Common { text: text.into() }
    }

    fn conflict(ours: &str, base: Option<&str>, theirs: &str) -> Region {
        Region::Conflict {
            ours: ours.into(),
            base: base.map(Into::into),
            theirs: theirs.into(),
            ours_label: "HEAD".into(),
            theirs_label: "feat".into(),
        }
    }

    fn rebuild(regions: &[Region], ours: bool) -> String {
        regions
            .iter()
            .map(|r| match r {
                Region::Common { text } => text.as_str(),
                Region::Conflict { ours: o, .. } if ours => o.as_str(),
                Region::Conflict { theirs, .. } => theirs.as_str(),
            })
            .collect()
    }

    #[test]
    fn parses_regions() {
        let cases: &[(&str, Vec<Region>)] = &[
            (
                "a\n<<<<<<< HEAD\nO\n=======\nT\n>>>>>>> feat\nz\n",
                vec![common("a\n"), conflict("O\n", None, "T\n"), common("z\n")],
            ),
            (
                "<<<<<<< HEAD\nO\n||||||| base\nB\n=======\nT\n>>>>>>> feat\n",
                vec![conflict("O\n", Some("B\n"), "T\n")],
            ),
            (
                "<<<<<<< HEAD\r\nO\r\n=======\r\nT\r\n>>>>>>> feat\r\nz",
                vec![conflict("O\r\n", None, "T\r\n"), common("z")],
            ),
            // An empty side, and an empty base.
            (
                "<<<<<<< HEAD\n|||||||\n=======\nT\n>>>>>>> feat\n",
                vec![conflict("", Some(""), "T\n")],
            ),
            // `=======` outside a block, and longer runs, are content.
            (
                "Title\n=======\n<<<<<<<< x\n<<<<<<< HEAD\nO\n=======\nT\n>>>>>>> feat\n",
                vec![
                    common("Title\n=======\n<<<<<<<< x\n"),
                    conflict("O\n", None, "T\n"),
                ],
            ),
        ];
        for (text, want) in cases {
            let got = parse_markers(text, 7).unwrap_or_else(|| panic!("{text:?}"));
            assert_eq!(&got, want, "{text:?}");
        }
    }

    #[test]
    fn concatenation_round_trips() {
        let text = "a\r\nb\n<<<<<<< HEAD\nO1\nO2\r\n=======\nT\n>>>>>>> feat\nmid\n\
                    <<<<<<< HEAD\n=======\nT2\n>>>>>>> feat\nend";
        let regions = parse_markers(text, 7).unwrap();
        assert_eq!(rebuild(&regions, true), "a\r\nb\nO1\nO2\r\nmid\nend");
        assert_eq!(rebuild(&regions, false), "a\r\nb\nT\nmid\nT2\nend");
    }

    #[test]
    fn labels_are_the_rest_of_the_line() {
        let text = "<<<<<<< HEAD:file name\r\nO\n=======\nT\n>>>>>>>\n";
        match &parse_markers(text, 7).unwrap()[0] {
            Region::Conflict {
                ours_label,
                theirs_label,
                ..
            } => {
                assert_eq!(ours_label, "HEAD:file name");
                assert_eq!(theirs_label, "");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn malformed_blocks_are_none() {
        for text in [
            "<<<<<<< HEAD\nO\n",
            "<<<<<<< HEAD\nO\n=======\nT\n",
            "<<<<<<< HEAD\n<<<<<<< HEAD\nO\n=======\nT\n>>>>>>> feat\n>>>>>>> feat\n",
            "<<<<<<< HEAD\nO\n>>>>>>> feat\n",
            "<<<<<<< HEAD\nO\n=======\nT\n=======\n>>>>>>> feat\n",
            "<<<<<<< HEAD\nO\n=======\nT\n||||||| base\n>>>>>>> feat\n",
            "<<<<<<< HEAD\nO\n||||||| a\n||||||| b\n=======\n>>>>>>> feat\n",
        ] {
            assert_eq!(parse_markers(text, 7), None, "{text:?}");
        }
    }

    #[test]
    fn marker_size_is_respected() {
        let text = "<<<<<<<<<< HEAD\nTitle\n=======\n==========\nT\n>>>>>>>>>> feat\n";
        assert_eq!(
            parse_markers(text, 10).unwrap(),
            vec![conflict("Title\n=======\n", None, "T\n")]
        );
        assert!(!has_start_marker("<<<<<<< HEAD\n", 10));
        assert!(has_start_marker("x\n<<<<<<<\n", 7));
        assert!(!has_start_marker("=======\n>>>>>>> x\n", 7));
    }

    #[test]
    fn counts_marker_lines_of_the_size() {
        let block = "a\n<<<<<<< HEAD\nO\n||||||| base\nB\n=======\nT\n>>>>>>> feat\nz\n";
        assert_eq!(count_markers(block, 7), 4);
        // Stray markers count; longer runs, a separator with a label and plain text don't.
        assert_eq!(count_markers(">>>>>>> x\r\n=======\n", 7), 2);
        assert_eq!(count_markers("<<<<<<<< x\n======= x\nresolved\n", 7), 0);
        assert_eq!(count_markers("<<<<<<<<<< HEAD\n=======\n", 10), 1);
        assert_eq!(count_markers("", 7), 0);
    }

    #[test]
    fn eol_of_the_whole_file() {
        assert_eq!(detect_eol(b"a\nb\n"), Eol::Lf);
        assert_eq!(detect_eol(b"a\r\nb"), Eol::Crlf);
        assert_eq!(detect_eol(b"a\r\nb\n"), Eol::Mixed);
        assert_eq!(detect_eol(b"ab\r"), Eol::None);
        assert_eq!(detect_eol(b""), Eol::None);
    }
}
