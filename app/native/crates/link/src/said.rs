//! A message's words as the hub's search reads them, so that what is found here is what the hub finds. The rules are
//! the hub's own (`fleetd/src/hub/chat/find_rules.ts`), one after the other: what the index holds (`shown`), then the
//! plain words of a hit's line (`plain`).
use std::borrow::Cow;

use crate::json::Json;

/// The text with each block as its words, a link as its label and no bold marks: what a term is looked for in.
pub fn shown(text: &str) -> Cow<'_, str> {
    let mut text = Cow::Borrowed(text);
    if text.contains("fleetd-block") {
        text = blocks(&text).into();
    }
    if text.contains("](") {
        text = links(&text).into();
    }
    if text.contains("**") || text.contains("__") {
        let bold = |out: &mut String, part: &str, code: bool| match code {
            true => out.push_str(part),
            false => unmarked(out, part, bold),
        };
        text = around_code(&text, bold).into();
    }
    text
}

/// `shown` as plain words: no Markdown left to read as syntax.
pub fn plain(shown: &str) -> String {
    let mut lines = String::with_capacity(shown.len());
    for whole in shown.split_inclusive(ENDS) {
        let line = whole.trim_end_matches(ENDS);
        bare(&mut lines, line);
        lines.push_str(&whole[line.len()..]);
    }
    if !lines.contains(['`', '*', '_', '~']) {
        return lines;
    }
    around_code(&lines, |out, part, code| match code {
        true => {
            let inner = part.trim_start_matches('`');
            let inner = inner.strip_prefix(' ').unwrap_or(inner);
            let end = inner.trim_end_matches('`');
            let cut = end.strip_suffix(' ').filter(|_| end.len() < inner.len());
            out.push_str(cut.unwrap_or(end));
        }
        false => unmarked(out, part, slight),
    })
}

/// Where a line ends.
const ENDS: [char; 4] = ['\n', '\r', '\u{2028}', '\u{2029}'];
const BLANK: [char; 2] = [' ', '\t'];

/// Past the at most three spaces a mark may stand behind.
fn indented(line: &str) -> Option<&str> {
    let rest = line.trim_start_matches(' ');
    (line.len() - rest.len() <= 3).then_some(rest)
}

/// A fence's marker and what stands after it.
fn fence(line: &str) -> Option<(&str, &str)> {
    let line = indented(line)?;
    let mark = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let long = line.len() - line.trim_start_matches(mark).len();
    (long >= 3).then(|| line.split_at(long))
}

fn blocks(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut lines = text.split_inclusive('\n');
    while let Some(line) = lines.next() {
        let opens = fence(line).filter(|(_, name)| {
            line.ends_with('\n') && name.trim_start_matches(BLANK).starts_with("fleetd-block")
        });
        let Some((mark, _)) = opens else {
            out.push_str(line);
            continue;
        };
        let mut json = String::new();
        let mut after = "";
        for line in lines.by_ref() {
            let bare = line.trim_end_matches(ENDS);
            if fence(bare).is_some_and(|(m, rest)| m == mark && rest.trim_matches(BLANK).is_empty())
            {
                after = &line[bare.len()..];
                break;
            }
            json.push_str(line);
        }
        out.push_str(&block(&json).unwrap_or_default());
        out.push('\n');
        out.push_str(after);
    }
    out
}

/// A block's words: its caption, title, question or name, else what it is.
fn block(json: &str) -> Option<String> {
    let block = Json::parse_str(json)?;
    let kind = block.get("kind").and_then(Json::str).unwrap_or_default();
    let own = ["caption", "title", "question", "name"]
        .iter()
        .filter_map(|key| block.get(key)?.str())
        .find(|words| !words.trim().is_empty());
    if kind == "pr" {
        let number = block.get("number").filter(|n| !n.is_null());
        let number = number.map(|n| n.str().unwrap_or(n.raw().into()));
        let named = own.map(|own| format!(": {own}")).unwrap_or_default();
        return Some(format!(
            "Pull request #{}{named}",
            number.unwrap_or_default()
        ));
    }
    own.map(Cow::into_owned).or_else(|| {
        let what = match &*kind {
            "diff" => "A diff",
            "agent" => "An agent",
            "image" => "Photo",
            "clip" => "Clip",
            "file" => "File",
            "table" => "A table",
            "checklist" => "A checklist",
            "chart" => "A chart",
            _ => return None,
        };
        Some(what.into())
    })
}

/// `[words](address)` and `![words](address)` as their words.
fn links(text: &str) -> String {
    let link = |at: &str| {
        let words = &at[1..at.find([']', '\n'])?];
        let address = at[1 + words.len()..].strip_prefix("](")?;
        let end = address.find(|c: char| c == ')' || c.is_whitespace())?;
        let whole = 1 + words.len() + 2 + end + 1;
        address[end..]
            .starts_with(')')
            .then_some((words.len(), whole))
    };
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('[') {
        match link(&rest[at..]) {
            Some((words, whole)) => {
                let before = &rest[..at];
                out.push_str(before.strip_suffix('!').unwrap_or(before));
                out.push_str(&rest[at + 1..at + 1 + words]);
                rest = &rest[at + whole..];
            }
            None => {
                out.push_str(&rest[..=at]);
                rest = &rest[at + 1..];
            }
        }
    }
    out + rest
}

/// `text` with `each` said of what is code, backticks and all, and of what stands between.
fn around_code(text: &str, each: impl Fn(&mut String, &str, bool)) -> String {
    let mut out = String::with_capacity(text.len());
    let (mut from, mut at) = (0, 0);
    while let Some(found) = text[at..].find('`') {
        let start = at + found;
        let run = |at: usize| text.len() - at - text[at..].trim_start_matches('`').len();
        let open = start + run(start);
        let end = match text[open..].find('`') {
            Some(close) => open + close + run(open + close),
            // Marks that nothing closes are code by themselves, but for a single one.
            None if open - start > 1 => open,
            None => break,
        };
        each(&mut out, &text[from..start], false);
        each(&mut out, &text[start..end], true);
        (from, at) = (end, end);
    }
    each(&mut out, &text[from..], false);
    out
}

/// A line without what makes it a fence, a rule, a quote, a heading, a point of a list or a table's row.
fn bare(out: &mut String, line: &str) {
    if fence(line).is_some() || rule(line) || separator(line) {
        return;
    }
    let mut line = line;
    if let Some(mut rest) = indented(line).filter(|l| l.starts_with('>')) {
        while let Some(inner) = rest.strip_prefix('>') {
            rest = inner.strip_prefix(BLANK).unwrap_or(inner);
        }
        line = rest;
    }
    line = heading(line).unwrap_or(line);
    let start = line.trim_start_matches(BLANK);
    if let Some(rest) = start.strip_prefix(['-', '*', '+'])
        && rest.starts_with(BLANK)
    {
        line = rest.trim_start_matches(BLANK);
        let ticked = ["[ ]", "[x]", "[X]"]
            .iter()
            .find_map(|t| line.strip_prefix(t));
        if let Some(rest) = ticked.filter(|r| r.starts_with(BLANK)) {
            line = rest.trim_start_matches(BLANK);
        }
    }
    let Some(row) = line.trim_start_matches(BLANK).strip_prefix('|') else {
        return out.push_str(line);
    };
    let row = row.trim_end_matches(BLANK);
    let row = row.strip_suffix('|').unwrap_or(row);
    for (i, cell) in row.split('|').enumerate() {
        if i > 0 {
            out.push_str(" · ");
        }
        out.push_str(cell.trim());
    }
}

fn rule(line: &str) -> bool {
    let mark = |c| matches!(c, '-' | '*' | '_');
    indented(line).is_some_and(|l| {
        l.starts_with(mark)
            && l.chars().all(|c| mark(c) || BLANK.contains(&c))
            && l.chars().filter(|c| mark(*c)).count() >= 3
    })
}

fn separator(line: &str) -> bool {
    let line = line.trim_start_matches(BLANK);
    let line = line.strip_prefix('|').unwrap_or(line);
    let cell = |cell: &str| {
        let cell = cell.trim_matches(BLANK);
        let cell = cell.strip_prefix(':').unwrap_or(cell);
        let cell = cell.strip_suffix(':').unwrap_or(cell);
        cell.len() >= 3 && cell.chars().all(|c| c == '-')
    };
    line.rsplit_once('|')
        .is_some_and(|(all, last)| all.split('|').all(cell) && (last.is_empty() || cell(last)))
}

fn heading(line: &str) -> Option<&str> {
    let line = indented(line)?;
    let rest = line.trim_start_matches('#');
    if !(1..=6).contains(&(line.len() - rest.len())) || !rest.starts_with(BLANK) {
        return None;
    }
    let words = rest.trim_matches(BLANK);
    let open = words.trim_end_matches('#');
    match open.len() < words.len() && open.ends_with(BLANK) {
        true => Some(open.trim_end_matches(BLANK)),
        false => Some(words),
    }
}

/// `part` without the marks `pair` finds: it says how long the mark at the front is, and where its words end.
fn unmarked(
    out: &mut String,
    part: &str,
    pair: impl Fn(&str, Option<char>) -> Option<(usize, usize)>,
) {
    let (mut from, mut at, mut before) = (0, 0, None);
    while let Some(c) = part[at..].chars().next() {
        if let Some((mark, end)) = pair(&part[at..], before) {
            out.push_str(&part[from..at]);
            out.push_str(&part[at + mark..at + end]);
            at += end + mark;
            from = at;
            before = part[..at].chars().next_back();
        } else {
            at += c.len_utf8();
            before = Some(c);
        }
    }
    out.push_str(&part[from..]);
}

/// The nearest `mark` that closes the one at the front, with words right inside both and `after` what may follow it.
fn closes(text: &str, mark: &str, after: impl Fn(char) -> bool) -> Option<(usize, usize)> {
    let long = mark.len();
    let inside = text.strip_prefix(mark)?;
    let first = inside.chars().next().filter(|c| !c.is_whitespace())?;
    let mut at = long + first.len_utf8();
    while let Some(found) = text[at..].find(mark) {
        let end = at + found;
        let next = text[end + long..].chars().next();
        if !text[..end].ends_with(char::is_whitespace) && next.is_none_or(&after) {
            return Some((long, end));
        }
        at = end + 1;
    }
    None
}

fn bold(text: &str, before: Option<char>) -> Option<(usize, usize)> {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    closes(text, "**", |_| true).or_else(|| {
        let free = !before.is_some_and(word);
        free.then(|| closes(text, "__", |c| !word(c))).flatten()
    })
}

/// Struck through, or slanted within one line.
fn slight(text: &str, before: Option<char>) -> Option<(usize, usize)> {
    let mark = text.chars().next()?;
    if mark == '~' {
        return closes(text, "~~", |_| true);
    }
    let word = |c: char| c.is_alphanumeric() || c == mark;
    if !matches!(mark, '*' | '_') || before.is_some_and(word) {
        return None;
    }
    let words = text[1..].split([mark, '\n']).next()?;
    let end = 1 + words.len();
    let whole = text[end..].starts_with(mark)
        && !words.is_empty()
        && !words.starts_with(char::is_whitespace)
        && !words.ends_with(char::is_whitespace)
        && !text[end + 1..].starts_with(word);
    whole.then_some((1, end))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each line of `said.jsonl` is a text, then what the hub's `shownText` and `hitText` made of it.
    #[test]
    fn a_text_reads_as_the_hub_reads_it() {
        for line in include_str!("said.jsonl").lines() {
            let all = Json::parse_str(line).unwrap();
            let all: Vec<_> = all.items().unwrap().map(|s| s.str().unwrap()).collect();
            let index = shown(&all[0]);
            assert_eq!(index, all[1], "{:?}", all[0]);
            let words: Vec<_> = plain(&index).split_whitespace().map(String::from).collect();
            assert_eq!(words.join(" "), all[2], "{:?}", all[0]);
        }
    }
}
