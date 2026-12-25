//! A message's words read once into blocks, each hashed whole, so that only a block that changed is drawn again.

use std::ops::Range;

use link::calls::plan::refs;
use link::model::{Chip, Mention, Named};
use rune_markdown::{Alignment, CodeBlockKind, Event, OffsetIter, Options, Parser, Tag, TagEnd};

use super::names;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Mark {
    Strong,
    Italic,
    Struck,
    Code,
    /// Someone the message names, or me.
    Named,
    Me,
    /// What an agent's or an order's id or a file's is called; its link opens it.
    Name,
    /// A decision's id: a word like the others until the pointer is on it.
    Word,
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
        // An id that is all of a code span is that id; within longer code it is code.
        let taken = |r: &Range<usize>| {
            let within = |o: &Range<usize>| o.start < r.end && r.start < o.end;
            let code = self.marks.iter().any(|(o, m)| *m == Mark::Code && o != r && within(o));
            code || self.links.iter().any(|(o, _)| within(o))
        };
        let found = refs::split(all).into_iter().filter_map(|part| match part {
            refs::Part::Id(kind, id) if kind.named() || kind.owned() => {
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
        // A decision keeps its id, and so the look of code it was written in.
        let renamed = |o: &Range<usize>| found.iter().any(|(r, n)| r == o && all[r.clone()] != **n);
        self.marks.retain(|(o, m)| *m != Mark::Code || !renamed(o));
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
        // A decision goes by its id alone, so it stays a word.
        let mark = |id: &str| if id.starts_with('D') { Mark::Word } else { Mark::Name };
        self.marks.extend(put.iter().map(|(r, id)| (r.clone(), mark(id))));
        self.links.extend(put);
        self.text = text;
    }
}

/// The agents and orders the words speak of by id, by their names, each a link to its page.
pub fn name(blocks: &mut [Block], by: &impl Fn(&str) -> Option<String>) {
    blocks.iter_mut().for_each(|b| b.each(&mut |w| w.name(by)));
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

/// A message of a chat: as [`read`], and "#9" and "PR #9" lead to that pull request of the bot's, as `#9`.
pub fn said(text: &str) -> Vec<Block> {
    let mut out = read(text);
    if text.contains('#') {
        out.iter_mut().for_each(|b| b.each(&mut Words::pulls));
    }
    out
}

/// Those the message names, as chips: a bot's leads to its chat.
pub fn named(blocks: &mut [Block], all: &[Mention], me: &str) {
    if !all.is_empty() {
        blocks.iter_mut().for_each(|b| b.each(&mut |w| w.named(all, me)));
    }
}

/// The models the words pick: each is that name's place in the words, counted from their start.
pub fn picked(blocks: &mut [Block], source: &str, chips: &[Chip]) {
    for chip in chips {
        let Some(name) = source.get(chip.at.clone()).filter(|n| !n.is_empty()) else {
            continue;
        };
        // The same words may stand before it, unpicked.
        let mut before = Some(source[..chip.at.start].matches(name).count());
        blocks.iter_mut().for_each(|b| {
            b.each(&mut |w| {
                let Some(n) = before else { return };
                let here = w.text.match_indices(name).nth(n).map(|(at, _)| at..at + name.len());
                before = if here.is_some() { None } else { Some(n - w.text.matches(name).count()) };
                if let Some(at) = here.filter(|at| w.bare(at)) {
                    w.marks.push((at, Mark::Named));
                }
            });
        });
    }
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

impl Block {
    /// Each run of words in it, none of its code.
    fn each(&mut self, run: &mut dyn FnMut(&mut Words)) {
        match self {
            Block::Para(w) | Block::Head(w) => run(w),
            Block::List { items, .. } => {
                items.iter_mut().flat_map(|i| &mut i.blocks).for_each(|b| b.each(run));
            }
            Block::Quote(inner) => inner.iter_mut().for_each(|b| b.each(run)),
            Block::Table { head, rows, .. } => {
                head.iter_mut().chain(rows.iter_mut().flatten()).for_each(run);
            }
            Block::Code { .. } | Block::Rule => {}
        }
    }
}

impl Words {
    /// Neither code nor a link.
    fn bare(&self, range: &Range<usize>) -> bool {
        let taken = |r: &Range<usize>| r.start < range.end && range.start < r.end;
        let coded = self.marks.iter().any(|(r, m)| *m == Mark::Code && taken(r));
        !coded && !self.links.iter().any(|(r, _)| taken(r))
    }

    fn named(&mut self, all: &[Mention], me: &str) {
        for (at, i) in names::runs(&self.text, all) {
            if !self.bare(&at) {
                continue;
            }
            let who = &all[i].who;
            let mark = if *who == Named::Person(me.into()) { Mark::Me } else { Mark::Named };
            if let Named::Bot(_) = who {
                self.links.push((at.clone(), names::id(who)));
            }
            self.marks.push((at, mark));
        }
    }

    fn pulls(&mut self) {
        let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
        for (at, _) in self.text.match_indices('#') {
            let rest = &self.text[at + 1..];
            let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
            let whole = (1..=6).contains(&digits)
                && !rest.starts_with('0')
                && !rest[digits..].starts_with(word);
            let free = |upto: usize| {
                let before = self.text[..upto].chars().next_back();
                !before.is_some_and(|c| word(c) || matches!(c, '/' | '&' | '#'))
            };
            let named = at.saturating_sub("PR ".len());
            let from = if self.text[..at].ends_with("PR ") && free(named) { named } else { at };
            let range = from..at + 1 + digits;
            if whole && free(from) && self.bare(&range) {
                self.links.push((range, self.text[at..at + 1 + digits].to_string()));
            }
        }
    }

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
        let mut blocks = read("T5 has **all of** it, T9 not, and `T5 x` is code; `T5` [ends](https://x.dev).");
        name(&mut blocks, &by);
        let Block::Para(w) = &blocks[0] else { panic!("{blocks:?}") };
        assert_eq!(
            w.text,
            "Write the share route has all of it, T9 not, and T5 x is code; Write the share route ends."
        );
        let names = w.marks.iter().filter(|(_, m)| *m == Mark::Name).map(|(r, _)| &w.text[r.clone()]);
        assert_eq!(names.collect::<Vec<_>>(), ["Write the share route"; 2]);
        // What stood after a name is still what it was.
        let of = |mark: Mark| w.marks.iter().find(|(_, m)| *m == mark).map(|(r, _)| &w.text[r.clone()]);
        assert_eq!((of(Mark::Strong), of(Mark::Code)), (Some("all of"), Some("T5 x")));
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
    fn a_pull_request_said_by_its_number_is_a_link() {
        let links = |s: &str| {
            let of = |(r, to): &(Range<usize>, String), w: &Words| (w.text[r.clone()].to_string(), to.clone());
            let Block::Para(w) = said(s).remove(0) else {
                panic!()
            };
            w.links.iter().map(|l| of(l, &w)).collect::<Vec<_>>()
        };
        let two = [("#230".into(), "#230".into()), ("PR #9".into(), "#9".into())];
        assert_eq!(links("**#230** is up, 界 PR #9."), two);
        assert_eq!(links("[see #4](https://x.dev)"), [("see #4".into(), "https://x.dev".into())]);
        assert!(links("a#7 `#8` #0 #12ab #1234567 ##3 x/#5").is_empty());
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
