//! A message's words read once into blocks, each hashed whole, so that only a block that changed is drawn again.

use std::ops::Range;

use link::calls::plan::refs;
use rune_markdown::{Alignment, CodeBlockKind, Event, OffsetIter, Options, Parser, Tag, TagEnd};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Mark {
    Strong,
    Italic,
    Struck,
    Code,
    /// What an agent's or an order's id is called; its link opens it.
    Name,
}

/// One run of words with its marks and links, by bytes.
#[derive(Clone, Debug, Default, PartialEq, Hash)]
pub struct Words {
    pub text: String,
    pub marks: Vec<(Range<usize>, Mark)>,
    pub links: Vec<(Range<usize>, String)>,
}

impl Words {
    /// Each id that `name` knows, as its name.
    fn name(&mut self, name: &impl Fn(&str) -> Option<String>) {
        let all = &self.text;
        let taken = |r: &Range<usize>| {
            let within = |o: &Range<usize>| o.start < r.end && r.start < o.end;
            let code = self.marks.iter().any(|(o, m)| *m == Mark::Code && within(o));
            code || self.links.iter().any(|(o, _)| within(o))
        };
        let found = refs::split(all).into_iter().filter_map(|part| match part {
            refs::Part::Id(kind, id) if kind.named() => {
                let at = id.as_ptr() as usize - all.as_ptr() as usize;
                let range = at..at + id.len();
                name(id).filter(|_| !taken(&range)).map(|n| (range, n))
            }
            _ => None,
        });
        let found: Vec<(Range<usize>, String)> = found.collect();
        if found.is_empty() {
            return;
        }
        let mut text = String::with_capacity(all.len() + 32 * found.len());
        let (mut from, mut put) = (0, Vec::with_capacity(found.len()));
        for (at, name) in &found {
            text.push_str(&all[from..at.start]);
            let start = text.len();
            text.push_str(name);
            put.push((start..text.len(), all[at.clone()].to_string()));
            from = at.end;
        }
        text.push_str(&all[from..]);
        let moved = |i: usize| {
            let before = found.partition_point(|(r, _)| r.end <= i);
            match found.get(before).filter(|(r, _)| r.start < i) {
                Some(_) => put[before].0.start,
                None if before == 0 => i,
                None => put[before - 1].0.end + (i - found[before - 1].0.end),
            }
        };
        let ranges = self.marks.iter_mut().map(|(r, _)| r);
        for r in ranges.chain(self.links.iter_mut().map(|(r, _)| r)) {
            *r = moved(r.start)..moved(r.end);
        }
        self.marks.extend(put.iter().map(|(r, _)| (r.clone(), Mark::Name)));
        self.links.extend(put);
        self.text = text;
    }
}

/// The agents and orders the words speak of by id, by their names, each a link to its page.
pub fn name(blocks: &mut [Block], by: &impl Fn(&str) -> Option<String>) {
    for block in blocks {
        match block {
            Block::Para(w) | Block::Head(w) => w.name(by),
            Block::List { items, .. } => items.iter_mut().for_each(|i| name(&mut i.blocks, by)),
            Block::Quote(inner) => name(inner, by),
            Block::Table { head, rows, .. } => {
                head.iter_mut().chain(rows.iter_mut().flatten()).for_each(|w| w.name(by));
            }
            Block::Code { .. } | Block::Rule => {}
        }
    }
}

#[derive(Clone, Debug, PartialEq, Hash)]
pub enum Block {
    Para(Words),
    Head(Words),
    Code {
        lang: String,
        code: String,
    },
    List {
        /// The first item's number; none has discs.
        from: Option<u64>,
        items: Vec<Item>,
    },
    Quote(Vec<Block>),
    Table {
        head: Vec<Words>,
        rows: Vec<Vec<Words>>,
        right: Vec<bool>,
    },
    Rule,
}

#[derive(Clone, Debug, PartialEq, Hash)]
pub struct Item {
    pub check: Option<bool>,
    pub blocks: Vec<Block>,
}

pub fn read(text: &str) -> Vec<Block> {
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_AUTOLINKS;
    let mut events = Parser::new_ext(text, options).into_offset_iter();
    blocks(&mut events, None).0
}

/// The blocks up to `end`, and a task's tick met on the way. Words outside a paragraph (a tight list's) make their own.
fn blocks(events: &mut OffsetIter, end: Option<TagEnd>) -> (Vec<Block>, Option<bool>) {
    let mut out = Vec::new();
    let mut loose = Words::default();
    let mut check = None;
    let flush = |loose: &mut Words, out: &mut Vec<Block>| {
        let words = std::mem::take(loose).trimmed();
        if !words.text.is_empty() {
            out.push(Block::Para(words));
        }
    };
    while let Some((event, _)) = events.next() {
        match event {
            Event::End(e) if Some(e) == end => break,
            Event::Start(tag) => {
                let close = tag.to_end();
                match tag {
                    Tag::Emphasis | Tag::Strong | Tag::Strikethrough | Tag::Link { .. } => {
                        span(events, tag, &mut loose);
                        continue;
                    }
                    Tag::Image { ref dest_url, .. } => {
                        let to = dest_url.to_string();
                        picture(events, to, &mut loose);
                        continue;
                    }
                    _ => flush(&mut loose, &mut out),
                }
                match tag {
                    Tag::Paragraph => {
                        let mut words = Words::default();
                        inline_until(events, &close, &mut words, &mut check);
                        let words = words.trimmed();
                        if !words.text.is_empty() {
                            out.push(Block::Para(words));
                        }
                    }
                    Tag::Heading { .. } => {
                        let mut words = Words::default();
                        inline(events, &close, &mut words);
                        out.push(Block::Head(words.trimmed()));
                    }
                    Tag::CodeBlock(kind) => out.push(code(events, kind)),
                    Tag::List(from) => out.push(list(events, from, close)),
                    Tag::BlockQuote(_) => out.push(Block::Quote(blocks(events, Some(close)).0)),
                    Tag::Table(aligns) => out.push(table(events, &aligns)),
                    // HTML is never drawn as such: it is read as the words it is.
                    Tag::HtmlBlock => {
                        let mut words = Words::default();
                        inline(events, &close, &mut words);
                        out.push(Block::Para(words.trimmed()));
                    }
                    _ => out.extend(blocks(events, Some(close)).0),
                }
            }
            Event::Rule => {
                flush(&mut loose, &mut out);
                out.push(Block::Rule);
            }
            Event::TaskListMarker(done) => check = Some(done),
            other => piece(other, &mut loose),
        }
    }
    flush(&mut loose, &mut out);
    (out, check)
}

fn code(events: &mut OffsetIter, kind: CodeBlockKind) -> Block {
    let lang = match kind {
        CodeBlockKind::Fenced(info) => info.split_whitespace().next().unwrap_or("").to_string(),
        CodeBlockKind::Indented => String::new(),
    };
    let mut code = String::new();
    for (event, _) in events.by_ref() {
        match event {
            Event::Text(t) => code.push_str(&t),
            Event::End(TagEnd::CodeBlock) => break,
            _ => {}
        }
    }
    let end = code.trim_end_matches('\n').len();
    code.truncate(end);
    Block::Code { lang, code }
}

fn list(events: &mut OffsetIter, from: Option<u64>, close: TagEnd) -> Block {
    let mut items = Vec::new();
    while let Some((event, _)) = events.next() {
        match event {
            Event::Start(Tag::Item) => {
                let (blocks, check) = blocks(events, Some(TagEnd::Item));
                items.push(Item { check, blocks });
            }
            Event::End(e) if e == close => break,
            _ => {}
        }
    }
    Block::List { from, items }
}

fn table(events: &mut OffsetIter, aligns: &[Alignment]) -> Block {
    let (mut head, mut rows, mut line) = (Vec::new(), Vec::new(), Vec::new());
    while let Some((event, _)) = events.next() {
        match event {
            Event::Start(Tag::TableCell) => {
                let mut words = Words::default();
                inline(events, &TagEnd::TableCell, &mut words);
                line.push(words.trimmed());
            }
            Event::End(TagEnd::TableHead) => head = std::mem::take(&mut line),
            Event::End(TagEnd::TableRow) => rows.push(std::mem::take(&mut line)),
            Event::End(TagEnd::Table) => break,
            _ => {}
        }
    }
    let right = (0..head.len())
        .map(|c| {
            aligns.get(c) == Some(&Alignment::Right)
                || numbers(
                    rows.iter()
                        .map(|r: &Vec<Words>| r.get(c).map_or("", |w| w.text.as_str())),
                )
        })
        .collect();
    Block::Table { head, rows, right }
}

/// Whether a column holds only numbers, with a sign or a unit: it stands at the right. A version or a date with two
/// dots isn't one, thousands with dots are.
pub fn numbers<'a>(cells: impl Iterator<Item = &'a str>) -> bool {
    let mut any = false;
    for cell in cells {
        let cell = cell.trim();
        if cell.is_empty() {
            continue;
        }
        let rest = cell.trim_start_matches(['-', '\u{2212}', '+', '$', '€']);
        let unit = rest.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == ',');
        let count = unit.trim_start().chars().count();
        let fits = unit.trim() == "%"
            || count <= 3 && unit.trim_start().chars().all(|c| c.is_ascii_alphabetic());
        let digits = &rest[..rest.len() - unit.len()];
        let mut dotted = digits.split('.').skip(1);
        let version = digits.matches('.').count() > 1 && !dotted.all(|d| d.len() == 3);
        if digits.is_empty() || version || !fits {
            return false;
        }
        any = true;
    }
    any
}

fn inline(events: &mut OffsetIter, end: &TagEnd, out: &mut Words) {
    inline_until(events, end, out, &mut None);
}

/// As [`inline`], with a loose list's tick, which stands inside its paragraph.
fn inline_until(events: &mut OffsetIter, end: &TagEnd, out: &mut Words, check: &mut Option<bool>) {
    while let Some((event, _)) = events.next() {
        match event {
            Event::End(e) if e == *end => return,
            Event::TaskListMarker(done) => *check = Some(done),
            Event::Start(Tag::Image { dest_url, .. }) => {
                let to = dest_url.to_string();
                picture(events, to, out);
            }
            Event::Start(tag) => span(events, tag, out),
            other => piece(other, out),
        }
    }
}

fn span(events: &mut OffsetIter, tag: Tag, out: &mut Words) {
    let end = tag.to_end();
    let from = out.text.len();
    inline(events, &end, out);
    let range = from..out.text.len();
    if range.is_empty() {
        return;
    }
    match tag {
        Tag::Strong => out.marks.push((range, Mark::Strong)),
        Tag::Emphasis => out.marks.push((range, Mark::Italic)),
        Tag::Strikethrough => out.marks.push((range, Mark::Struck)),
        Tag::Link { dest_url, .. } => {
            // Words only shaped like code read as a link; words written as code stay code.
            let text = &out.text;
            out.marks.retain(|(r, m)| {
                *m != Mark::Code || r.start < range.start || !is_machine(&text[r.clone()])
            });
            out.links.push((range, dest_url.into_owned()));
        }
        _ => {}
    }
}

/// A picture in the words is a link to it, never fetched by itself.
fn picture(events: &mut OffsetIter, to: String, out: &mut Words) {
    let from = out.text.len();
    inline(events, &TagEnd::Image, out);
    if out.text.len() == from {
        out.text.push_str(&to);
    }
    out.links.push((from..out.text.len(), to));
}

fn piece(event: Event, out: &mut Words) {
    match event {
        Event::Text(t) => {
            let from = out.text.len();
            out.text.push_str(&t);
            machine(out, from);
        }
        Event::Code(t) => {
            let from = out.text.len();
            out.text.push_str(&t);
            out.marks.push((from..out.text.len(), Mark::Code));
        }
        Event::Html(t) | Event::InlineHtml(t) => {
            // "<id>" is a placeholder.
            let from = out.text.len();
            let said = matches!(&*t, "<br>" | "<br/>" | "<br />");
            out.text.push_str(if said { "\n" } else { &t });
            if !said {
                out.marks.push((from..out.text.len(), Mark::Code));
            }
        }
        Event::InlineMath(t) | Event::DisplayMath(t) | Event::FootnoteReference(t) => {
            out.text.push_str(&t)
        }
        Event::SoftBreak | Event::HardBreak => out.text.push('\n'),
        _ => {}
    }
}

/// Ids, hashes and keys among the words from `from`, set as code so that they never read as prose.
fn machine(out: &mut Words, from: usize) {
    let part = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let words = &out.text[from..];
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(start) = words[at..].find(part).map(|i| at + i) {
        let end = words[start..]
            .find(|c| !part(c))
            .map_or(words.len(), |i| start + i);
        at = end;
        let outside = |c: Option<char>| c.is_none_or(|c| c != '/' && c != '@' && c != '#');
        let token = words[start..end].trim_end_matches(['.', '-', '_']);
        if outside(words[..start].chars().next_back())
            && outside(words[end..].chars().next())
            && is_machine(token)
        {
            found.push(from + start..from + start + token.len());
        }
    }
    out.marks.extend(found.into_iter().map(|r| (r, Mark::Code)));
}

fn is_machine(t: &str) -> bool {
    const FILE_OR_HOST: [&str; 21] = [
        "json", "md", "ts", "tsx", "js", "rs", "toml", "yaml", "yml", "png", "jpg", "sh", "txt",
        "log", "com", "dev", "io", "org", "net", "app", "local",
    ];
    const HYPHENATED: [&str; 9] = [
        "up-to-date",
        "out-of-date",
        "end-to-end",
        "day-to-day",
        "side-by-side",
        "step-by-step",
        "one-to-one",
        "all-in-one",
        "state-of-the-art",
    ];
    if t.len() < 5 {
        return false;
    }
    let hex = |s: &str| s.bytes().all(|b| b.is_ascii_hexdigit());
    let digit = t.bytes().any(|b| b.is_ascii_digit());
    if t.len() == 36 && t.split('-').map(str::len).eq([8, 4, 4, 4, 12]) {
        return t.split('-').all(hex);
    }
    if t.len() >= 7 && hex(t) {
        return digit && t.bytes().any(|b| b.is_ascii_alphabetic());
    }
    let low = t.starts_with(|c: char| c.is_ascii_lowercase());
    if t.contains('.') {
        let parts: Vec<&str> = t.split('.').collect();
        let last = parts[parts.len() - 1].to_ascii_lowercase();
        let counted = parts[1..]
            .iter()
            .all(|p| p.bytes().all(|b| b.is_ascii_digit()));
        return low
            && !counted
            && parts.iter().all(|p| p.len() > 1)
            && !FILE_OR_HOST.contains(&last.as_str());
    }
    if t.contains('_') {
        return low && t.split('_').all(|p| !p.is_empty());
    }
    let parts = t.split('-').filter(|p| !p.is_empty()).count();
    parts >= 3
        && !t.contains("--")
        && t.bytes().any(|b| b.is_ascii_lowercase())
        && !t.bytes().any(|b| b.is_ascii_uppercase())
        && !HYPHENATED.contains(&t)
}

impl Words {
    fn trimmed(mut self) -> Self {
        let end = self.text.trim_end().len();
        self.text.truncate(end);
        for r in self.marks.iter_mut().map(|m| &mut m.0) {
            r.end = r.end.min(end);
        }
        for r in self.links.iter_mut().map(|l| &mut l.0) {
            r.end = r.end.min(end);
        }
        self.marks.retain(|(r, _)| r.start < r.end);
        self.links.retain(|(r, _)| r.start < r.end);
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_and_dates_are_no_numbers() {
        let one = |cell: &str| numbers([cell].into_iter());
        assert!(["6.19", "1,204", "1.204.000", "−40%", "2,400 ms", "€3"].into_iter().all(one));
        assert!(!["6.19.8", "12.10.2026", "0.7.2", "v2", "3 of 4", "ms"].into_iter().any(one));
        assert!(!numbers(["", " "].into_iter()), "an empty column is none either");
    }

    #[test]
    fn an_agents_name_stands_where_its_id_was() {
        let by = |id: &str| (id == "T5").then(|| "Write the share route".to_string());
        let mut blocks = read("T5 has **all of** it, T9 not, and `T5` is code; T5 [ends](https://x.dev).");
        name(&mut blocks, &by);
        let Block::Para(w) = &blocks[0] else { panic!("{blocks:?}") };
        assert_eq!(
            w.text,
            "Write the share route has all of it, T9 not, and T5 is code; Write the share route ends."
        );
        let names = w.marks.iter().filter(|(_, m)| *m == Mark::Name).map(|(r, _)| &w.text[r.clone()]);
        assert_eq!(names.collect::<Vec<_>>(), ["Write the share route"; 2]);
        // What stood after a name is still what it was.
        let of = |mark: Mark| w.marks.iter().find(|(_, m)| *m == mark).map(|(r, _)| &w.text[r.clone()]);
        assert_eq!((of(Mark::Strong), of(Mark::Code)), (Some("all of"), Some("T5")));
        let links: Vec<_> = w.links.iter().map(|(r, to)| (&w.text[r.clone()], to.as_str())).collect();
        assert!(links.contains(&("ends", "https://x.dev")) && links.contains(&("Write the share route", "T5")));
    }

    #[test]
    fn a_message_is_read_into_its_blocks() {
        let blocks = read(
            "## Plan\nFirst line\nsecond, with `code`, **bold** and [a link](https://x.dev).\n\n- [x] done\n- two\n  1. nested\n\n```rust\nfn main() {}\n```\n\n| a | b |\n|---|---|\n| x | 12% |\n\n> said",
        );
        assert_eq!(blocks.len(), 6, "{blocks:#?}");
        let Block::Para(p) = &blocks[1] else {
            panic!("{:?}", blocks[1])
        };
        assert_eq!(p.text, "First line\nsecond, with code, bold and a link.");
        assert_eq!(p.links[0].1, "https://x.dev");
        assert_eq!(p.marks.len(), 2);
        let Block::List { from: None, items } = &blocks[2] else {
            panic!("{:?}", blocks[2])
        };
        assert_eq!(items[0].check, Some(true));
        assert!(matches!(items[1].blocks[1], Block::List { from: Some(1), .. }));
        assert_eq!(
            blocks[3],
            Block::Code {
                lang: "rust".into(),
                code: "fn main() {}".into()
            }
        );
        let Block::List { items, .. } = &read("- one\n\n- [x] apart")[0] else {
            panic!()
        };
        assert_eq!(items[1].check, Some(true));
        let Block::Table { right, .. } = &blocks[4] else {
            panic!("{:?}", blocks[4])
        };
        assert_eq!(right, &[false, true]);
    }

    #[test]
    fn ids_and_keys_are_code_and_words_are_not() {
        let code = |s: &str| {
            let Block::Para(w) = read(s).remove(0) else {
                panic!()
            };
            let of = |(r, _): &(Range<usize>, Mark)| w.text[r.clone()].to_string();
            w.marks.iter().map(of).collect::<Vec<_>>()
        };
        assert_eq!(code("commit 3f9ab21c, see chat_history."), ["3f9ab21c", "chat_history"]);
        assert_eq!(code("run <id> now"), ["<id>"]);
        assert_eq!(code("[`artifact:a`](artifact:a) [chat_history](https://x.dev)"), ["artifact:a"]);
        assert!(code("up-to-date, README.md, 1.2.3, e.g. e-mail, well-known 1234567").is_empty());
    }
}
