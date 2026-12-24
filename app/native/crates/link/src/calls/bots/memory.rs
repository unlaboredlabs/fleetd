//! A memory file, line by line: which lines are entries, where each came from and who taught it, and the whole file
//! after one is changed, deleted or put back. The file stays the truth: every change is its new text, and an entry
//! is found by what it says, as another may have written in between.

use super::{Author, Note, Recall};

/// One line, as a page lists it. `at` and `raw` find it again.
#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub at: usize,
    pub raw: String,
    /// A label someone wrote, changed only with the text whole.
    pub heading: bool,
    /// What it says, without its mark.
    pub text: String,
    /// Who taught it, and when, for a line that still reads as it was remembered.
    pub by: Option<Author>,
    pub note: Option<Note>,
}

/// As the hub counts: an emoji is one.
pub fn count(text: &str) -> u64 {
    text.chars().count() as u64
}

/// An entry is one line, as the lead's are, with no space at its ends.
pub fn one_line(typed: &str) -> String {
    let lines = typed.split('\n').map(str::trim);
    lines.filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ")
}

/// `- `, `* `, `3. ` and the like, or a heading's `#`s: how much of the line that is.
fn mark(line: &str) -> Option<(usize, bool)> {
    let start = line.len() - line.trim_start().len();
    let rest = &line[start..];
    let hashes = rest.bytes().take_while(|b| *b == b'#').count();
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    let (len, heading) = match rest.bytes().next()? {
        b'#' if start == 0 && hashes <= 6 => (hashes, true),
        b'-' | b'*' | b'+' => (1, false),
        _ if digits > 0 && matches!(rest.as_bytes().get(digits), Some(b'.' | b')')) => {
            (digits + 1, false)
        }
        _ => return None,
    };
    let after = &rest[len..];
    let space = after.len() - after.trim_start().len();
    (space > 0).then_some((start + len + space, heading))
}

/// `- [topic](topic.md)` in a bot's first file: the topic is a file of its own, not an entry.
fn names_topic(line: &str) -> bool {
    line.starts_with("- [") && line.ends_with(".md)")
}

/// In the file's order, which is the order they came in.
pub fn lines(file: &Recall) -> Vec<Line> {
    let mut out = Vec::new();
    for (at, raw) in split(&file.text).0.into_iter().enumerate() {
        let line = raw.trim_end();
        if line.is_empty() || file.topic.is_none() && names_topic(line) {
            continue;
        }
        let (cut, heading) = mark(line).unwrap_or((line.len() - line.trim_start().len(), false));
        let mut bare = line;
        while let Some(rest) = bare.strip_prefix("- ") {
            bare = rest;
        }
        let kept = line.strip_prefix("- ");
        out.push(Line {
            at,
            raw: raw.into(),
            heading,
            text: line[cut..].into(),
            // Notes are newest first: a line written twice gets its newest.
            note: file.notes.iter().find(|n| !heading && Some(&*n.text) == kept).cloned(),
            by: file.authors.iter().rev().find(|a| !heading && a.text == bare).cloned(),
        });
    }
    out
}

/// Whether it has every word of a search, in any case.
pub fn has(text: &str, search: &str) -> bool {
    let text = text.to_lowercase();
    search.to_lowercase().split_whitespace().all(|w| text.contains(w))
}

fn split(text: &str) -> (Vec<&str>, bool) {
    let mut lines: Vec<_> = text.split('\n').collect();
    let ends = lines.last() == Some(&"");
    if ends {
        lines.pop();
    }
    (lines, ends)
}

fn join(lines: &[&str], ends: bool) -> String {
    let end = if ends && !lines.is_empty() { "\n" } else { "" };
    lines.join("\n") + end
}

/// The file with that line saying `text`, its mark kept, or without it. None when the line is no longer there.
pub fn with(file: &str, at: usize, raw: &str, text: Option<&str>) -> Option<String> {
    let (mut lines, ends) = split(file);
    let i = match lines.get(at) {
        Some(l) if *l == raw => at,
        _ => lines.iter().position(|l| *l == raw)?,
    };
    let new;
    match text {
        None => {
            lines.remove(i);
        }
        Some(text) => {
            let kept = mark(raw.trim_end()).map_or("", |m| &raw[..m.0]);
            let end = if raw.ends_with('\r') { "\r" } else { "" };
            new = format!("{kept}{}{end}", one_line(text));
            lines[i] = &new;
        }
    }
    Some(join(&lines, ends))
}

/// The file with a deleted line back where it was, or at its end when it got shorter since.
pub fn back(file: &str, at: usize, raw: &str) -> String {
    let (mut lines, ends) = split(file);
    if lines.contains(&raw) {
        return file.into();
    }
    // A file whose last entry went is empty, and a file ends with a line break.
    let ends = ends || lines.is_empty();
    lines.insert(at.min(lines.len()), raw);
    join(&lines, ends)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::Json;
    use crate::wire::Wire;

    fn file(topic: &str, text: &str) -> Recall {
        let topic = if topic.is_empty() { String::new() } else { format!(r#""topic":"{topic}","#) };
        let mut out = String::new();
        crate::json::quote(&mut out, text);
        let json = format!(
            r#"{{{topic}"scope":"project","cap":100,"chars":1,"text":{out},
            "notes":[{{"at":"2026-12-02T00:00:00Z","messageId":"m2","projectRef":{{"machineId":"devbox","projectId":"a"}},"text":"Ship on Fridays"}},
                     {{"at":"2026-12-01T00:00:00Z","messageId":"m1","projectRef":{{"machineId":"devbox","projectId":"a"}},"text":"Ship on Fridays"}}],
            "authors":[{{"at":"2026-12-02T00:00:00Z","by":{{"personId":"p1","name":"Ada"}},"text":"Ship on Fridays"}}]}}"#
        );
        Json::parse_str(&json).and_then(Recall::wire).unwrap()
    }

    #[test]
    fn a_file_is_read_as_its_entries() {
        let f = file("", "# House rules\n- Ship on Fridays\n\n- [deploys](deploys.md)\n  2) Two spaces\nplain\r\n");
        let all = lines(&f);
        let said: Vec<_> = all.iter().map(|l| (l.at, l.heading, l.text.as_str())).collect();
        assert_eq!(said, [(0, true, "House rules"), (1, false, "Ship on Fridays"), (4, false, "Two spaces"), (5, false, "plain")]);
        assert_eq!(all[1].note.as_ref().unwrap().message, "m2");
        assert_eq!(all[1].by.as_ref().unwrap().by.as_ref().unwrap().name, "Ada");
        assert!(all[0].note.is_none() && all[3].by.is_none());
        assert_eq!(lines(&file("deploys", "- [deploys](deploys.md)\n")).len(), 1);
    }

    #[test]
    fn an_entry_keeps_its_mark_and_is_found_where_it_moved() {
        let text = "- one\n* two\r\nthree\n";
        assert_eq!(with(text, 1, "* two\r", Some(" 2\n and more ")).unwrap(), "- one\n* 2 and more\r\nthree\n");
        assert_eq!(with(text, 0, "three", Some("3")).unwrap(), "- one\n* two\r\n3\n");
        assert_eq!(with(text, 0, "- one", None).unwrap(), "* two\r\nthree\n");
        assert_eq!(with(text, 0, "- gone", None), None);
        assert_eq!(with("- one\n", 0, "- one", None).unwrap(), "");
    }

    #[test]
    fn a_deleted_one_comes_back_where_it_was() {
        assert_eq!(back("- one\n- three\n", 1, "- two"), "- one\n- two\n- three\n");
        assert_eq!(back("", 4, "- two"), "- two\n");
        assert_eq!(back("- two\n", 4, "- two"), "- two\n");
    }

    #[test]
    fn a_search_is_every_word_and_a_count_is_of_characters() {
        assert!(has("Ship on Fridays", "FRI ship") && !has("Ship on Fridays", "ship monday"));
        assert_eq!(count("é👍"), 2);
    }
}
