//! A message's words: plain ones for a row or a quote, a reply's quote and body, and what a block that can't be drawn
//! says. The rules are today's app's (`chat/plain.ts`, `chat/bubbles.ts`, `shared/blockText.ts`).
use crate::json::Json;

/// The longest line kept for a row.
const LINE: usize = 160;
const QUOTE: usize = 90;

/// Whitespace to one space, cut to a row's length.
pub fn flat(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(LINE * 2));
    let mut long = 0;
    for word in text.split_whitespace() {
        if long > LINE {
            break;
        }
        if !out.is_empty() {
            out.push(' ');
            long += 1;
        }
        long += word.chars().count();
        out.push_str(word);
    }
    cut(out, LINE)
}

pub fn cut(mut text: String, most: usize) -> String {
    if text.len() > most
        && let Some((at, _)) = text.char_indices().nth(most - 1)
        && text[at..].chars().nth(1).is_some()
    {
        text.truncate(at);
        text.push('…');
    }
    text
}

/// A fence's marker (``` or ~~~, three or more), and what follows it on its line.
fn fence(line: &str) -> Option<(&str, &str)> {
    let trimmed = line.trim_start_matches(' ');
    if line.len() - trimmed.len() > 3 {
        return None;
    }
    let mark = trimmed.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let end = trimmed.len() - trimmed.trim_start_matches(mark).len();
    (end >= 3).then(|| trimmed.split_at(end))
}

/// Markdown as the words it shows: no heading, quote or emphasis marks, links as their words, code as itself.
pub fn plain(markdown: &str) -> String {
    let mut fenced = false;
    let mut out = String::with_capacity(markdown.len());
    for line in markdown.split('\n') {
        if fence(line).is_some() {
            fenced = !fenced;
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        if fenced {
            out.push_str(line);
        } else {
            inline(&mut out, unmarked(line, false));
        }
    }
    out.trim().into()
}

/// `line` past its heading or quote mark, and past a list's too with `lists`.
fn unmarked(line: &str, lists: bool) -> &str {
    let trimmed = line.trim_start();
    if line.len() - trimmed.len() > 3 {
        return line;
    }
    let hashes = trimmed.len() - trimmed.trim_start_matches('#').len();
    if (1..=6).contains(&hashes) && trimmed[hashes..].starts_with(char::is_whitespace) {
        return trimmed[hashes..].trim_start();
    }
    if let Some(rest) = trimmed.strip_prefix('>') {
        return rest.strip_prefix(char::is_whitespace).unwrap_or(rest);
    }
    if lists {
        let digits = trimmed.len()
            - trimmed
                .trim_start_matches(|c: char| c.is_ascii_digit())
                .len();
        let rest = if (1..=2).contains(&digits) {
            trimmed[digits..].strip_prefix(['.', ')'])
        } else {
            trimmed.strip_prefix(['-', '*', '+'])
        };
        if let Some(rest) = rest.filter(|r| r.starts_with(char::is_whitespace)) {
            return rest.trim_start();
        }
    }
    line
}

/// A line's words without the marks around them.
fn inline(out: &mut String, line: &str) {
    if !line.contains(['[', '`', '*', '_', '~']) {
        return out.push_str(line);
    }
    let mut rest = line;
    let mut before = None;
    while let Some(c) = rest.chars().next() {
        let taken = match c {
            '!' if rest[1..].starts_with('[') => link(&rest[1..]).map(|(w, n)| (w, n + 1)),
            '[' => link(rest),
            '`' => rest[1..]
                .find('`')
                .filter(|end| *end > 0)
                .map(|end| (&rest[1..end + 1], end + 2)),
            '*' | '_' | '~' => emphasis(rest, c, before),
            _ => None,
        };
        match taken {
            Some((words, len)) => {
                // Code is as written; a link's words and emphasised ones can hold marks of their own.
                if c == '`' {
                    out.push_str(words);
                } else {
                    inline(out, words);
                }
                before = rest[..len].chars().next_back();
                rest = &rest[len..];
            }
            None => {
                out.push(c);
                before = Some(c);
                rest = &rest[c.len_utf8()..];
            }
        }
    }
}

/// `[words](address)`: the words, and how long all of it is.
fn link(text: &str) -> Option<(&str, usize)> {
    let end = text.find(']')?;
    let after = text[end + 1..].strip_prefix('(')?;
    Some((&text[1..end], end + 3 + after.find(')')?))
}

fn emphasis(text: &str, mark: char, before: Option<char>) -> Option<(&str, usize)> {
    let double = &text[..text.len().min(2)];
    if matches!(double, "**" | "__" | "~~") {
        let end = text[2..].find(double).filter(|end| *end > 0)?;
        return Some((&text[2..end + 2], end + 4));
    }
    // One mark counts only around whole words, so a snake_case name stays.
    let word = |c: char| c.is_alphanumeric() || matches!(c, '_' | '*');
    if mark == '~' || before.is_some_and(word) {
        return None;
    }
    let end = text[1..].find(['*', '_'])? + 1;
    let words = &text[1..end];
    if words.is_empty()
        || words.starts_with(char::is_whitespace)
        || text[end + 1..].starts_with(word)
    {
        return None;
    }
    Some((words, end + 1))
}

/// A bubble's first line as plain words, for its quote.
pub fn quote_of(text: &str) -> String {
    let mut fenced = false;
    for line in text.split('\n') {
        if fence(line).is_some() {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        let mut words = String::new();
        let bare: String = unmarked(line, true)
            .chars()
            .filter(|c| !matches!(c, '*' | '_' | '~' | '`'))
            .collect();
        inline(&mut words, &bare);
        let words = words.trim();
        if !words.is_empty() {
            return cut(words.into(), QUOTE);
        }
    }
    String::new()
}

/// Your words as a reply to a bubble: its quote, a blank line, then what you wrote.
pub fn reply(quote: &str, text: &str) -> String {
    format!("> {}\n\n{text}", quote_of(quote))
}

/// The byte where `units` UTF-16 units of the text end; none inside a character or past its end.
pub fn byte_at(text: &str, units: u32) -> Option<usize> {
    let mut left = units as usize;
    let mut chars = text.char_indices();
    while left > 0 {
        left = left.checked_sub(chars.next()?.1.len_utf16())?;
    }
    Some(chars.next().map_or(text.len(), |(at, _)| at))
}

/// How many UTF-16 units a text has.
pub fn units(text: &str) -> u32 {
    text.encode_utf16().count() as u32
}

/// The quote and the words under it, of a message that replies to a bubble.
pub fn reply_of(text: &str) -> Option<(&str, &str)> {
    let (quote, body) = text.strip_prefix("> ")?.split_once("\n\n")?;
    (!quote.is_empty()
        && !quote.contains('\n')
        && !body.starts_with('>')
        && !body.trim().is_empty())
    .then_some((quote, body))
}

/// `text` with each lead's block that didn't show (a `fleetd-block` fence as written) as the words it holds, or left out
/// with `words` false.
pub fn unfenced(text: &str, words: bool) -> std::borrow::Cow<'_, str> {
    if !text.contains("fleetd-block") {
        return text.into();
    }
    let mut out = String::with_capacity(text.len());
    let mut lines = text.split_inclusive('\n');
    while let Some(line) = lines.next() {
        let Some((mark, _)) =
            fence(line).filter(|(_, name)| name.trim().starts_with("fleetd-block"))
        else {
            out.push_str(line);
            continue;
        };
        let mut body = String::new();
        for line in lines.by_ref() {
            if fence(line).is_some_and(|(m, after)| m == mark && after.trim().is_empty()) {
                break;
            }
            body.push_str(line);
        }
        if let Some(said) = Json::parse_str(&body)
            .and_then(block_words)
            .filter(|_| words)
        {
            out.push_str(&said);
            out.push('\n');
        }
    }
    out.into()
}

/// The words a block holds, one line each: never its JSON. Every field is read warily, as the block failed its checks.
pub fn block_words(block: Json<'_>) -> Option<String> {
    let mut lines = Vec::new();
    let get = |key: &str| block.get(key);
    lines.push(get("title").map(word).unwrap_or_default());
    match get("kind").and_then(Json::str).as_deref() {
        Some("table") => {
            lines.push(get("columns").map(row).unwrap_or_default());
            lines.extend(
                get("rows")
                    .and_then(Json::items)
                    .into_iter()
                    .flatten()
                    .map(row),
            );
        }
        Some("checklist") => {
            for item in get("items").and_then(Json::items).into_iter().flatten() {
                let done = item.get("done").and_then(Json::bool) == Some(true);
                let text = word(item.get("text").unwrap_or(item));
                if !text.is_empty() {
                    lines.push(format!("{} {text}", if done { '☑' } else { '☐' }));
                }
            }
        }
        Some("chart") => {
            let series: Vec<_> = get("series")
                .and_then(Json::items)
                .into_iter()
                .flatten()
                .collect();
            let unit = get("unit").map(word).unwrap_or_default();
            for (i, x) in get("x")
                .and_then(Json::items)
                .into_iter()
                .flatten()
                .enumerate()
            {
                let values: Vec<String> = series
                    .iter()
                    .filter_map(|s| {
                        let value = word(s.get("values")?.items()?.nth(i)?);
                        let name = s.get("name").map(word).filter(|_| series.len() > 1);
                        let said = [name.unwrap_or_default(), value.clone(), unit.clone()];
                        (!value.is_empty()).then(|| said.join(" ").trim().to_owned())
                    })
                    .collect();
                lines.push(format!("{}: {}", word(x), values.join(", ")));
            }
        }
        _ => {
            for (key, field) in block.entries()? {
                if !matches!(key, "v" | "kind" | "title") {
                    lines.push(if field.items().is_some() {
                        row(field)
                    } else {
                        word(field)
                    });
                }
            }
        }
    }
    lines.retain(|l| !l.is_empty());
    if lines.len() > 60 {
        lines.truncate(59);
        lines.push("…".into());
    }
    let lines: Vec<String> = lines.into_iter().map(|l| cut(l, 300)).collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

fn word(v: Json<'_>) -> String {
    match v.str() {
        Some(s) => s.split_whitespace().collect::<Vec<_>>().join(" "),
        None if v.f64().is_some() => v.raw().into(),
        None => String::new(),
    }
}

fn row(cells: Json<'_>) -> String {
    let words: Vec<String> = cells.items().into_iter().flatten().map(word).collect();
    words.join(" · ").trim_matches([' ', '·']).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_words() {
        for (from, to) in [
            ("## Done **now**", "Done now"),
            (
                "see [the *docs*](https://x.y/a_b) and `a_b`",
                "see the docs and a_b",
            ),
            (
                "snake_case_name and *this* one",
                "snake_case_name and this one",
            ),
            ("a\n```rust\nlet **x**;\n```\nb", "a\nlet **x**;\nb"),
            ("> quoted\n- item ~~gone~~", "quoted\n- item gone"),
            ("2 * 3 * 4, **open, é*", "2 * 3 * 4, **open, é*"),
            ("![shot](a.png) [x]", "shot [x]"),
        ] {
            assert_eq!(plain(from), to);
        }
    }

    #[test]
    fn quotes_and_replies() {
        assert_eq!(
            quote_of("```\ncode\n```\n\n- **One** [two](x)\nthree"),
            "One two"
        );
        let long = quote_of(&"é".repeat(200));
        assert_eq!((long.chars().count(), long.ends_with('…')), (90, true));
        let sent = reply("**Ship it?**\nmore", "yes\n\nplease");
        assert_eq!(reply_of(&sent), Some(("Ship it?", "yes\n\nplease")));
        assert_eq!(reply_of("> a\n\n> b"), None);
        assert_eq!(reply_of("> a\nb\n\nc"), None);
    }

    #[test]
    fn a_block_that_didnt_show() {
        let text = "Look:\n```fleetd-block\n{\"v\":2,\"kind\":\"table\",\"columns\":[\"a\",\"b\"],\"rows\":[[1,\"x  y\"]]}\n```\nDone";
        assert_eq!(unfenced(text, true), "Look:\na · b\n1 · x y\nDone");
        assert_eq!(unfenced(text, false), "Look:\nDone");
        assert_eq!(unfenced("~~~fleetd-block\n{oops", true), "");
    }

    #[test]
    fn one_line() {
        assert_eq!(flat("  a \n\n b\t"), "a b");
        assert_eq!(flat(&"ab ".repeat(100)).chars().count(), 160);
    }
}
