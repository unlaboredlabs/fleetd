//! An Excel workbook's sheets as rows of text, read from its zip by range: the list of sheets, the shared strings and
//! the styles that are dates or percentages, then one sheet's rows as they inflate, up to the cap. A cell shows its value
//! as Excel last saved it (a formula's result, not the formula) (app/desktop: files/xlsx.ts).

use std::borrow::Cow;
use std::collections::BTreeMap;

use super::source::{Fault, Ranged};
use super::table::{MAX_COLUMNS, Table};
use super::zip::{self, Entry};

pub struct Sheet {
    pub name: String,
    entry: usize,
}

/// How a style shows a number, where that isn't as it is.
#[derive(Clone, Copy)]
enum Style {
    Plain,
    Date,
    /// With so many decimals.
    Percent(usize),
}

pub struct Workbook {
    pub sheets: Vec<Sheet>,
    entries: Vec<Entry>,
    /// The shared strings, one after the other, and where each ends.
    strings: (String, Vec<u32>),
    styles: Vec<Style>,
    /// How many days after 1899-12-30 its dates are counted from: 1904-01-01 in some.
    first_day: f64,
}

/// A workbook with more shared words than this shows the cells it has them for.
const STRINGS_MOST: usize = 32 * 1024 * 1024;
const PART_MOST: usize = 8 * 1024 * 1024;
/// A table's words, however few its rows: past this it is cut.
const WORDS_MOST: usize = 64 * 1024 * 1024;

/// A tag and the text after it, up to the next one; one that is `alone` has none.
struct Tag<'a> {
    /// Without its prefix; `/` before a closing one's.
    name: &'a str,
    end: bool,
    attrs: &'a str,
    /// `<it/>`: it opens and closes.
    alone: bool,
    text: &'a str,
}

/// Where what begins here with `<` ends, for the two that aren't tags: a comment, and text that is as it stands.
fn aside(xml: &str) -> Option<Option<usize>> {
    [("<!--", "-->"), (PLAIN.0, PLAIN.1)]
        .into_iter()
        .find(|(open, _)| xml.starts_with(open))
        .map(|(_, shut)| xml.find(shut).map(|at| at + shut.len()))
}

const PLAIN: (&str, &str) = ("<![CDATA[", "]]>");

struct Tags<'a> {
    /// What isn't read yet, from the start of a tag.
    rest: &'a str,
    /// Nothing comes after it. Without that, a tag whose text may go on is left for later.
    whole: bool,
}

fn tags(xml: &str) -> Tags<'_> {
    Tags {
        rest: xml,
        whole: true,
    }
}

impl<'a> Iterator for Tags<'a> {
    type Item = Tag<'a>;

    fn next(&mut self) -> Option<Tag<'a>> {
        loop {
            self.rest = &self.rest[self.rest.find('<').unwrap_or(self.rest.len())..];
            match aside(self.rest) {
                Some(end) => self.rest = &self.rest[end?..],
                None => break,
            }
        }
        let inner = self.rest.strip_prefix('<')?;
        // A `>` in an attribute's quotes ends nothing.
        let mut quote = 0;
        let close = inner.bytes().position(|c| {
            match c {
                b'"' | b'\'' if quote == 0 => quote = c,
                _ if c == quote => quote = 0,
                b'>' => return quote == 0,
                _ => {}
            }
            false
        })?;
        let (tag, after) = (&inner[..close], &inner[close + 1..]);
        let mut next = 0;
        loop {
            let on = &after[next..];
            let Some(at) = on.find('<') else {
                next = after.len();
                break;
            };
            next += at;
            match aside(&on[at..]) {
                Some(Some(end)) => next += end,
                Some(None) => {
                    next = after.len();
                    break;
                }
                // Too short to tell yet.
                None if !self.whole && PLAIN.0.starts_with(&on[at..]) => {
                    next = after.len();
                    break;
                }
                None => break,
            }
        }
        if next == after.len() && !self.whole {
            return None;
        }
        self.rest = &after[next..];
        let alone = tag.ends_with('/');
        let tag = tag.strip_suffix('/').unwrap_or(tag);
        let end = tag.starts_with('/');
        let tag = tag.strip_prefix('/').unwrap_or(tag);
        let cut = tag.find(|c: char| c.is_ascii_whitespace());
        let (name, attrs) = tag.split_at(cut.unwrap_or(tag.len()));
        Some(Tag {
            name: name.rsplit(':').next().unwrap_or(name),
            end,
            attrs,
            alone,
            text: if alone { "" } else { &after[..next] },
        })
    }
}

impl<'a> Tag<'a> {
    fn opens(&self, name: &str) -> bool {
        !self.end && self.name == name
    }

    /// The attribute of this name; `:id` is an `id` with any prefix.
    fn raw(&self, key: &str) -> Option<&'a str> {
        let mut rest = self.attrs;
        loop {
            let (name, after) = rest.split_once('=')?;
            let after = after.trim_start();
            let quote = after.chars().next().filter(|c| matches!(c, '"' | '\''))?;
            let (value, more) = after[1..].split_once(quote)?;
            let name = name.trim();
            if name == key || key.starts_with(':') && name.ends_with(key) {
                return Some(value);
            }
            rest = more;
        }
    }

    fn get(&self, key: &str) -> Option<Cow<'a, str>> {
        self.raw(key).map(words)
    }

    /// Its text as it reads, without the comments in it.
    fn words(&self) -> Cow<'a, str> {
        let Some(mut at) = self.text.find("<!") else {
            return words(self.text);
        };
        let (mut out, mut rest) = (String::new(), self.text);
        loop {
            out.push_str(&words(&rest[..at]));
            rest = &rest[at..];
            if rest.is_empty() {
                return out.into();
            }
            let end = aside(rest).flatten().unwrap_or(rest.len());
            let plain = rest[..end].strip_prefix(PLAIN.0);
            out.push_str(plain.map_or("", |p| p.strip_suffix(PLAIN.1).unwrap_or(p)));
            rest = &rest[end..];
            at = rest.find("<!").unwrap_or(rest.len());
        }
    }
}

/// XML's text as it reads: its entities, and a workbook's own `_x000D_`.
fn words(s: &str) -> Cow<'_, str> {
    if !s.contains('&') && !s.contains("_x") {
        return Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(at) = rest.find(['&', '_']) {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let (read, long) = if let Some(rest) = rest.strip_prefix('&') {
            let name = rest.split_once(';').map_or("", |(n, _)| n);
            let code = |hex: &str, of| u32::from_str_radix(hex, of).ok().and_then(char::from_u32);
            let read = match name {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                n => match n.strip_prefix('#') {
                    Some(n) => match n.strip_prefix(['x', 'X']) {
                        Some(hex) => code(hex, 16),
                        None => code(n, 10),
                    },
                    None => None,
                },
            };
            (read, name.len() + 2)
        } else {
            let hex = rest
                .strip_prefix("_x")
                .and_then(|r| r.get(..5))
                .and_then(|r| r.strip_suffix('_'));
            let read = hex.and_then(|h| u32::from_str_radix(h, 16).ok());
            (read.and_then(char::from_u32), 7)
        };
        match read {
            Some(c) => {
                out.push(c);
                rest = &rest[long..];
            }
            None => {
                out.push_str(&rest[..1]);
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

/// A format's code without its quoted words, its colours and conditions, its escaped letters, and those it only leaves
/// room for or fills with.
fn bare(code: &str) -> String {
    let mut out = String::new();
    let mut chars = code.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => drop(chars.by_ref().find(|c| *c == '"')),
            '[' => drop(chars.by_ref().find(|c| *c == ']')),
            '\\' | '_' | '*' => drop(chars.next()),
            c => out.push(c),
        }
    }
    out
}

/// What the built-in formats (ECMA-376 18.8.30) and a workbook's own show.
fn style(id: u32, own: Option<&str>) -> Style {
    let Some(code) = own else {
        return match id {
            9 => Style::Percent(0),
            10 => Style::Percent(2),
            14..=22 | 45..=47 => Style::Date,
            _ => Style::Plain,
        };
    };
    let code = bare(code);
    let first = code.split(';').next().unwrap_or_default();
    if first.contains('%') {
        let decimals = first.split_once('.').map_or(0, |(_, d)| {
            d.bytes().take_while(|c| matches!(c, b'0' | b'#')).count()
        });
        Style::Percent(decimals)
    } else if first.contains(['n', 'r', 'l', 'N', 'R', 'L']) {
        // "General", which some programs write in their own language ("Standard"): no date's code has these letters.
        Style::Plain
    } else if first.contains(['d', 'm', 'y', 'h', 's', 'D', 'M', 'Y', 'H', 'S']) {
        Style::Date
    } else {
        Style::Plain
    }
}

/// A part's name as it is looked up: `to` seen from the folder `from`, whatever the case and the slashes.
fn path(from: &str, to: &str) -> String {
    let to = crate::calls::approvals::login::decoded(&to.replace('\\', "/"));
    let from = if to.starts_with('/') { "" } else { from };
    let mut parts = Vec::new();
    for part in from.split('/').chain(to.split('/')) {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    parts.join("/").to_ascii_lowercase()
}

impl Workbook {
    pub fn open(file: &impl Ranged) -> Result<Workbook, Fault> {
        let entries = zip::entries(file)?;
        let names: BTreeMap<_, _> = entries.iter().enumerate().map(|(i, e)| (path("", &e.name), i)).collect();
        // Some write a target as if they stood at the top.
        let named = |to: &str| names.get(&path("xl", to)).or_else(|| names.get(&path("", to))).copied();
        let part = |entry: Option<usize>, most: usize| zip::text(file, entry.map(|i| &entries[i]), most);
        let Some(book) = named("workbook.xml") else {
            return Err(Fault::Says("This isn’t a spreadsheet fleetd can read."));
        };
        let book = part(Some(book), PART_MOST)?;
        let links = part(named("_rels/workbook.xml.rels"), PART_MOST)?;
        let links: Vec<_> = tags(&links)
            .filter(|t| t.opens("Relationship"))
            .filter_map(|t| Some((t.get("Id"), t.get("Type").unwrap_or_default(), t.get("Target")?)))
            .collect();
        let of = |kind: &str| links.iter().find(|(_, k, _)| k.ends_with(kind)).and_then(|l| named(&l.2));
        let styles = part(of("/styles").or_else(|| named("styles.xml")), PART_MOST)?;
        let shared = part(of("/sharedStrings").or_else(|| named("sharedStrings.xml")), STRINGS_MOST)?;
        let mut sheets = Vec::new();
        for (n, tag) in tags(&book).filter(|t| t.opens("sheet")).enumerate() {
            let hidden = matches!(tag.raw("state"), Some("hidden" | "veryHidden"));
            let link = tag.get(":id").and_then(|id| links.iter().find(|l| l.0.as_ref() == Some(&id)));
            let entry = match link {
                Some(link) => named(&link.2),
                None => named(&format!("worksheets/sheet{}.xml", n + 1)),
            };
            if let (false, Some(entry)) = (hidden, entry) {
                let name = tag.get("name").map(Cow::into_owned);
                let name = name.unwrap_or_else(|| format!("Sheet {}", sheets.len() + 1));
                sheets.push(Sheet { name, entry });
            }
        }
        let mac = tags(&book)
            .find(|t| t.opens("workbookPr"))
            .is_some_and(|t| matches!(t.raw("date1904"), Some("1" | "true")));
        Ok(Workbook {
            sheets,
            strings: strings(&shared),
            styles: formats(&styles),
            first_day: if mac { 1462.0 } else { 0.0 },
            entries,
        })
    }

    fn string(&self, n: usize) -> &str {
        let (text, ends) = &self.strings;
        let start = n.checked_sub(1).and_then(|p| ends.get(p)).copied();
        ends.get(n)
            .map_or("", |end| &text[start.unwrap_or(0) as usize..*end as usize])
    }

    /// A value as the cell shows it.
    fn shown<'a>(&'a self, kind: &str, style: usize, value: &'a str) -> Cow<'a, str> {
        match kind {
            "s" => return value.trim().parse().map_or("", |n| self.string(n)).into(),
            "b" => return if value == "1" { "TRUE" } else { "FALSE" }.into(),
            "str" | "e" | "d" => return value.into(),
            _ => {}
        }
        let Some(n) = value.trim().parse::<f64>().ok().filter(|n| n.is_finite()) else {
            return value.into();
        };
        match self.styles.get(style) {
            Some(Style::Percent(decimals)) => format!("{:.*}%", *decimals, n * 100.0).into(),
            Some(Style::Date) => date(n, self.first_day).into(),
            _ => number(n).into(),
        }
    }

    /// A sheet's first `most` rows, read no further than those: blank rows between them kept, blank ones at the end not.
    pub fn read(
        &self,
        file: &impl Ranged,
        sheet: usize,
        most: usize,
    ) -> Result<Table, Fault> {
        let Some(sheet) = self.sheets.get(sheet) else {
            return Err(Fault::Says("This workbook has no such sheet."));
        };
        let mut rows = Rows {
            book: self,
            most,
            table: Table::default(),
            row: None,
            cell: None,
            next: 0,
            guide: false,
        };
        // What isn't read yet: whole letters, and the bytes of one that may not be.
        let (mut left, mut bytes) = (String::new(), Vec::new());
        zip::read(file, &self.entries[sheet.entry], |part| {
            bytes.extend_from_slice(part);
            let whole = bytes.iter().rposition(u8::is_ascii).map_or(0, |at| at + 1);
            left.push_str(&String::from_utf8_lossy(&bytes[..whole]));
            bytes.drain(..whole);
            let mut tags = Tags {
                rest: &left,
                whole: false,
            };
            let on = rows.take(&mut tags);
            let read = left.len() - tags.rest.len();
            left.drain(..read);
            on
        })?;
        rows.take(&mut tags(&left));
        rows.end();
        rows.table.shrink();
        Ok(rows.table)
    }
}

/// A sheet as far as it is read.
struct Rows<'a> {
    book: &'a Workbook,
    most: usize,
    table: Table,
    /// The row being read, by its number from 0.
    row: Option<usize>,
    cell: Option<Cell>,
    /// The column of the row's next cell, where it doesn't say.
    next: usize,
    /// In a phonetic guide, which isn't the cell's text.
    guide: bool,
}

struct Cell {
    column: usize,
    kind: String,
    style: usize,
    value: String,
}

impl Rows<'_> {
    /// `false`: there are enough.
    fn take(&mut self, tags: &mut Tags) -> bool {
        for tag in tags {
            match (tag.name, tag.end) {
                ("row", false) => {
                    self.end();
                    let next = self.table.rows();
                    let row = tag.raw("r").and_then(|r| r.parse::<usize>().ok());
                    // A row before the last one read is no row of ours.
                    let row = row.map_or(next, |r| r.saturating_sub(1)).max(next);
                    if row >= self.most || self.table.long(WORDS_MOST) {
                        self.table.more = true;
                        return false;
                    }
                    (next..row).for_each(|_| self.table.end_row());
                    self.row = Some(row);
                    self.next = 0;
                }
                ("row", true) => self.end(),
                ("c", false) if self.row.is_some() => {
                    self.put();
                    let column = tag.raw("r").and_then(column_of).unwrap_or(self.next);
                    self.next = column + 1;
                    self.cell = Some(Cell {
                        column,
                        kind: tag.raw("t").unwrap_or_default().into(),
                        style: tag.raw("s").and_then(|s| s.parse().ok()).unwrap_or(0),
                        value: String::new(),
                    });
                }
                ("c", true) => self.put(),
                ("rPh", end) => self.guide = !end && !tag.alone,
                ("v", false) => {
                    if let Some(cell) = &mut self.cell {
                        cell.value.push_str(&tag.words());
                    }
                }
                ("t", false) if !self.guide => {
                    if let Some(cell) = self.cell.as_mut().filter(|c| c.kind == "inlineStr") {
                        cell.value.push_str(&tag.words());
                    }
                }
                _ => {}
            }
        }
        true
    }

    fn put(&mut self) {
        let Some(cell) = self.cell.take() else { return };
        let text = match &*cell.kind {
            "inlineStr" => Cow::Borrowed(&*cell.value),
            _ if cell.value.is_empty() => return,
            kind => self.book.shown(kind, cell.style, &cell.value),
        };
        if text.is_empty() || cell.column >= MAX_COLUMNS || cell.column < self.table.open() {
            return;
        }
        while self.table.open() < cell.column {
            self.table.end_cell();
        }
        self.table.put(&text);
        self.table.end_cell();
    }

    fn end(&mut self) {
        self.put();
        if self.row.take().is_some() {
            self.table.end_row();
        }
    }
}

fn strings(xml: &str) -> (String, Vec<u32>) {
    let (mut text, mut ends) = (String::new(), Vec::new());
    let mut guide = false;
    for tag in tags(xml) {
        match (tag.name, tag.end) {
            ("si", end) if end || tag.alone => ends.push(text.len() as u32),
            ("rPh", end) => guide = !end && !tag.alone,
            ("t", false) if !guide => text.push_str(&tag.words()),
            _ => {}
        }
    }
    text.shrink_to_fit();
    (text, ends)
}

/// How each of the cells' styles shows a number.
fn formats(xml: &str) -> Vec<Style> {
    let (mut own, mut styles, mut cells) = (BTreeMap::new(), Vec::new(), false);
    for tag in tags(xml) {
        let id = || tag.raw("numFmtId").and_then(|n| n.parse().ok()).unwrap_or(0);
        match tag.name {
            "numFmt" => drop(own.insert(id(), tag.get("formatCode").unwrap_or_default())),
            "cellXfs" => cells = !tag.end && !tag.alone,
            "xf" if cells && !tag.end => {
                let id = id();
                styles.push(style(id, own.get(&id).map(|c| &**c)));
            }
            _ => {}
        }
    }
    styles
}

/// A column's letters as its number: A is 0, AA 26.
fn column_of(cell: &str) -> Option<usize> {
    let letters = cell.bytes().take_while(u8::is_ascii_uppercase).take(4);
    letters
        .fold(0, |n, c| n * 26 + usize::from(c - b'A') + 1)
        .checked_sub(1)
}

/// A number as Excel shows it in a plain cell: 0.1 + 0.2 reads 0.3.
fn number(n: f64) -> String {
    let n = format!("{n:.14e}").parse().unwrap_or(n);
    if n != 0.0 && !(1e-6..1e21).contains(&f64::abs(n)) {
        let text = format!("{n:e}");
        return if text.contains("e-") { text } else { text.replace('e', "e+") };
    }
    // Never `-0`.
    format!("{}", n + 0.0)
}

/// Days since the workbook's first, the time their fraction: the date, the time, or both.
fn date(serial: f64, first_day: f64) -> String {
    let minutes = ((serial + first_day) * 1440.0 * 60.0).round() / 60.0;
    let days = (minutes / 1440.0).floor();
    if !(-700_000.0..=3_000_000.0).contains(&days) {
        return number(serial);
    }
    let minute = (minutes - days * 1440.0) as u32;
    let time = format!("{:02}:{:02}", minute / 60, minute % 60);
    if (0.0..1.0).contains(&serial) {
        return time;
    }
    // The civil date of a day (Howard Hinnant's civil_from_days).
    let z = days as i64 - 25_569 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let day = format!("{year}-{month:02}-{day:02}");
    if serial.fract() == 0.0 {
        day
    } else {
        format!("{day} {time}")
    }
}
