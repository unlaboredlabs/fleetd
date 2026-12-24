//! A pull request's changes as rows: files, hunks and lines. Files come a page at a time and each file's lines too; a
//! page that isn't here yet stands as a row per line it will hold, so the length is right from the start and nothing
//! moves when it lands. Only counts are laid out: a row is found from its index, so 20,000 lines cost what 40 do.

use std::cell::{OnceCell, RefCell};
use std::fmt::Write;
use std::ops::Range;

use link::calls::pulls::{Answer, DIFF_PAGE, Diff, File, Files, Kind, Line, Page};
use rune::Span;

use crate::screens::chat::code;
use crate::theme::Theme;

const PAGE: usize = DIFF_PAGE as usize;
/// Rows before and after those on screen whose pages are read too: scrolling on finds its lines there.
const AHEAD: usize = 100;

/// Lines of a file that came together.
pub struct Sheet {
    pub page: Page,
    /// Side by side: which lines stand next to each other. One that has nothing beside it is `NONE` there.
    pairs: OnceCell<Vec<[u16; 2]>>,
    /// Each line's colours, for the theme they were made in.
    paint: RefCell<Option<(bool, Vec<Vec<Span>>)>>,
}

pub const NONE: u16 = u16::MAX;

impl Sheet {
    fn new(page: Page) -> Self {
        Self {
            page,
            pairs: OnceCell::new(),
            paint: RefCell::default(),
        }
    }

    pub fn pairs(&self) -> &[[u16; 2]] {
        self.pairs.get_or_init(|| pairs(&self.page.lines))
    }

    /// A line's colours: each side of the page is read as one text, so a comment of many lines stays one.
    pub fn colours(&self, t: &Theme, lang: &str, line: usize) -> Vec<Span> {
        let mut paint = self.paint.borrow_mut();
        if paint.as_ref().is_none_or(|p| p.0 != t.dark) {
            *paint = Some((t.dark, colours(t, lang, &self.page)));
        }
        paint.as_ref().expect("just made").1[line].clone()
    }
}

/// Runs of removed lines beside the added ones that follow them, so a changed line reads across.
fn pairs(lines: &[Line]) -> Vec<[u16; 2]> {
    let mut all = Vec::with_capacity(lines.len());
    let run = |from: usize, kind: Kind| {
        let more = lines[from..].iter().take_while(|l| l.kind == kind);
        from + more.count()
    };
    let mut i = 0;
    while i < lines.len() {
        if matches!(lines[i].kind, Kind::Same | Kind::Hunk) {
            all.push([i as u16; 2]);
            i += 1;
            continue;
        }
        let gone = run(i, Kind::Removed);
        let end = run(gone, Kind::Added);
        let at = |k: usize, to: usize| if k < to { k as u16 } else { NONE };
        for k in 0..(gone - i).max(end - gone) {
            all.push([at(i + k, gone), at(gone + k, end)]);
        }
        i = end;
    }
    all
}

pub(crate) fn colours(t: &Theme, lang: &str, page: &Page) -> Vec<Vec<Span>> {
    let mut all = vec![Vec::new(); page.lines.len()];
    for of in [Kind::Removed, Kind::Added] {
        let (mut words, mut lines) = (String::new(), Vec::new());
        for (i, line) in page.lines.iter().enumerate() {
            if line.kind == of || line.kind == Kind::Same {
                lines.push((i, words.len()));
                words.push_str(page.words(i));
                words.push('\n');
            }
        }
        let mut at = 0;
        for span in code::paint(t, lang, &words) {
            let (from, to) = (span.start as usize, span.end as usize);
            while at + 1 < lines.len() && lines[at + 1].1 <= from {
                at += 1;
            }
            // Over the end of its line it goes on in the next.
            for (n, &(line, start)) in lines.iter().enumerate().skip(at) {
                if start >= to {
                    break;
                }
                let end = lines.get(n + 1).map_or(words.len(), |l| l.1) - 1;
                let kept = page.lines[line].kind;
                // A line on both sides has the new one's.
                if kept == of || of == Kind::Added {
                    let (a, b) = (from.max(start), to.min(end));
                    if a < b {
                        let mut part = span.clone();
                        part.start = (a - start) as u32;
                        part.end = (b - start) as u32;
                        all[line].push(part);
                    }
                }
            }
        }
    }
    all
}

/// A page's place in its file.
#[derive(Default)]
struct Slot {
    sheet: Option<Sheet>,
    /// On its way.
    asked: bool,
    failed: bool,
    /// The change moved since: shown until the new one is here.
    old: bool,
}

impl Slot {
    fn wanted(&self) -> bool {
        (self.sheet.is_none() || self.old) && !self.asked && !self.failed
    }
}

/// A file and what is here of its diff.
pub struct Open {
    pub file: File,
    pub folded: bool,
    slots: Vec<Slot>,
    /// Where each page's rows end, counted from the file's first line.
    ends: Vec<u32>,
}

impl Open {
    fn new(file: File) -> Self {
        let mut open = Self {
            file,
            folded: false,
            slots: Vec::new(),
            ends: Vec::new(),
        };
        open.fit();
        open
    }

    fn lines(&self) -> usize {
        self.file.lines.unwrap_or(0) as usize
    }

    fn fit(&mut self) {
        let pages = self.lines().div_ceil(PAGE);
        self.slots.resize_with(pages, Slot::default);
    }

    /// Its rows under its head.
    fn lay(&mut self, side: bool) -> u32 {
        self.ends.clear();
        if self.folded {
            return 0;
        }
        if self.slots.is_empty() {
            return 1; // a word on why there is nothing
        }
        let (mut end, lines) = (0, self.lines());
        for (i, slot) in self.slots.iter().enumerate() {
            end += match &slot.sheet {
                Some(sheet) if side => sheet.pairs().len(),
                Some(sheet) => sheet.page.lines.len(),
                None => PAGE.min(lines - i * PAGE),
            };
            self.ends.push(end as u32);
        }
        end as u32
    }
}

/// What stands in a row.
pub enum At<'a> {
    Head(usize, &'a Open),
    /// Why a file has no lines.
    Nothing(&'a Open),
    Line(&'a Open, &'a Sheet, usize),
    Pair(&'a Open, &'a Sheet, [u16; 2]),
    Pending,
    /// The first line of a page that couldn't be read.
    Failed(&'a Open, u32),
    /// So many files are still to come, or couldn't be read.
    More(u32, bool),
}

#[derive(Default)]
pub struct Changes {
    /// One file without its head, for somebody else's page.
    bare: Option<String>,
    pub read: bool,
    pub failed: bool,
    head: Option<String>,
    pub files: Vec<Open>,
    pub total: u32,
    next: Option<u32>,
    more: bool,
    more_failed: bool,
    /// Side by side.
    pub side: bool,
    /// Where each file's rows end.
    ends: Vec<u32>,
    /// The rows on screen.
    pub seen: Range<usize>,
    /// Grows with whatever a row shows.
    pub version: u64,
}

/// Something of it to read.
#[derive(Debug, PartialEq)]
pub enum Want {
    Files(u32),
    Lines(String, u32),
}

impl Changes {
    pub fn bare(path: &str) -> Self {
        Self {
            bare: Some(path.into()),
            total: 1,
            ..Self::default()
        }
    }

    pub fn is_bare(&self, path: &str) -> bool {
        self.bare.as_deref() == Some(path)
    }

    pub fn lay(&mut self, side: bool) {
        self.side = side;
        let head = u32::from(self.bare.is_none());
        self.ends.clear();
        let mut end = 0;
        for file in &mut self.files {
            end += head + file.lay(side);
            self.ends.push(end);
        }
        self.version += 1;
    }

    pub fn len(&self) -> usize {
        let more = (self.files.len() as u32) < self.total;
        self.ends.last().map_or(0, |e| *e as usize) + usize::from(more)
    }

    /// The row of a file's head.
    pub fn head(&self, file: usize) -> usize {
        file.checked_sub(1).map_or(0, |f| self.ends[f] as usize)
    }

    pub fn heads(&self) -> impl Iterator<Item = usize> + '_ {
        (0..self.files.len()).map(|f| self.head(f))
    }

    /// Which file a row is of, and which of its rows: its head is none.
    fn file(&self, row: usize) -> Option<(usize, Option<usize>)> {
        let f = self.ends.partition_point(|e| *e as usize <= row);
        self.files.get(f)?;
        let at = row - self.head(f);
        Some((f, if self.bare.is_some() { Some(at) } else { at.checked_sub(1) }))
    }

    pub fn at(&self, row: usize) -> At<'_> {
        let Some((f, at)) = self.file(row) else {
            return At::More(self.total.saturating_sub(self.files.len() as u32), self.more_failed);
        };
        let open = &self.files[f];
        let Some(at) = at else {
            return At::Head(f, open);
        };
        let Some((page, line)) = open.page(at) else {
            return At::Nothing(open);
        };
        let slot = &open.slots[page];
        match &slot.sheet {
            Some(sheet) if self.side => At::Pair(open, sheet, sheet.pairs()[line]),
            Some(sheet) => At::Line(open, sheet, line),
            None if slot.failed && line == 0 => At::Failed(open, (page * PAGE) as u32),
            None => At::Pending,
        }
    }

    /// A row's name, the same for a line before it is here, after, and side by side.
    pub fn key(&self, row: usize, put: &mut dyn FnMut(&str)) {
        let mut name = Name::default();
        let _ = match self.file(row) {
            None => write!(name, "pd.more"),
            Some((f, None)) => write!(name, "pd.{f}"),
            Some((f, Some(at))) => match self.files[f].page(at) {
                None => write!(name, "pd.{f}.none"),
                Some((page, line)) => {
                    let line = match &self.files[f].slots[page].sheet {
                        Some(sheet) if self.side => match sheet.pairs()[line] {
                            [NONE, right] => right as usize,
                            [left, _] => left as usize,
                        },
                        _ => line,
                    };
                    write!(name, "pd.{f}.{}", page * PAGE + line)
                }
            },
        };
        put(std::str::from_utf8(&name.0[..name.1]).unwrap_or_default());
    }

    /// What the rows on screen and those near them need, each asked for once.
    pub fn want(&mut self) -> Vec<Want> {
        let mut all = Vec::new();
        let near = self.seen.start.saturating_sub(AHEAD)..self.seen.end + AHEAD;
        let mut from = 0;
        for (file, end) in self.files.iter_mut().zip(&self.ends) {
            let (start, end) = (from, *end as usize);
            from = end;
            let on = start < near.end && end > near.start;
            let first = start + usize::from(self.bare.is_none());
            let mut top = first;
            for (i, slot) in file.slots.iter_mut().enumerate() {
                let bottom = file.ends.get(i).map_or(first, |e| first + *e as usize);
                if on && top < near.end && bottom > near.start && !file.folded {
                    if slot.wanted() {
                        slot.asked = true;
                        all.push(Want::Lines(file.file.path.clone(), (i * PAGE) as u32));
                    }
                } else if let Some(sheet) = &mut slot.sheet {
                    // Colours weigh more than the words: made again when it is back.
                    *sheet.paint.get_mut() = None;
                }
                top = bottom;
            }
        }
        if self.seen.end > from {
            all.extend(self.want_files());
        }
        all
    }

    /// The next files, unless they are on their way.
    pub fn want_files(&mut self) -> Option<Want> {
        let next = self.next.filter(|_| !self.more && !self.more_failed)?;
        self.more = true;
        Some(Want::Files(next))
    }

    pub fn again(&mut self) {
        (self.failed, self.more_failed) = (false, false);
        for slot in self.files.iter_mut().flat_map(|f| &mut f.slots) {
            slot.failed = false;
        }
        self.version += 1;
    }

    /// Everything here may have moved: it is read again as it is looked at.
    pub fn stale(&mut self) {
        for slot in self.files.iter_mut().flat_map(|f| &mut f.slots) {
            (slot.old, slot.failed) = (true, false);
        }
    }

    pub fn fold(&mut self, path: &str) {
        for f in self.files.iter_mut().filter(|f| f.file.path == path) {
            f.folded = !f.folded;
        }
        self.lay(self.side);
    }

    /// Files from this one on. While the change stands at the same commit, what was read of it stays.
    pub fn files(&mut self, from: u32, answer: Answer<Files>) {
        if from > 0 {
            self.more = false;
        }
        let files = match answer {
            Ok(files) => files,
            Err(_) => {
                if from > 0 {
                    self.more_failed = true;
                } else {
                    self.failed = true;
                }
                self.version += 1;
                return;
            }
        };
        let moved = self.head.is_none() || self.head != files.head;
        if from == 0 && self.read {
            self.again();
            if !moved {
                return;
            }
            self.stale();
        }
        let from = from as usize;
        for (i, file) in files.files.into_iter().enumerate() {
            let same = |f: &Open| f.file.path == file.path;
            // Where it stood, or where it moved to.
            let mut open = match self.files.iter().skip(from + i).position(same) {
                Some(at) => self.files.remove(from + i + at),
                None => Open::new(file.clone()),
            };
            open.file = file;
            open.fit();
            self.files.insert((from + i).min(self.files.len()), open);
        }
        (self.read, self.failed, self.more_failed) = (true, false, false);
        (self.head, self.total, self.next) = (files.head, files.total, files.next);
        // Those that were read before stand until their page is here again.
        self.files.truncate(self.total as usize);
        self.lay(self.side);
    }

    /// Files that were read before and stand past the next page: it is read without waiting to be scrolled to.
    pub fn behind(&self) -> bool {
        self.next.is_some_and(|n| (n as usize) < self.files.len())
    }

    /// A page of a file's lines.
    pub fn lines(&mut self, path: &str, from: u32, answer: &Answer<Diff>) {
        if self.is_bare(path) {
            self.alone(path, from, answer);
        }
        let at = from as usize / PAGE;
        for file in self.files.iter_mut().filter(|f| f.file.path == path) {
            let Some(slot) = file.slots.get_mut(at) else {
                continue;
            };
            slot.asked = false;
            match answer {
                Ok(diff) => {
                    slot.sheet = Some(Sheet::new(diff.page.clone()));
                    (slot.old, slot.failed) = (false, false);
                }
                Err(_) => slot.failed = true,
            }
        }
        self.lay(self.side);
    }

    /// The file by itself: its first page says how long it is.
    fn alone(&mut self, path: &str, from: u32, answer: &Answer<Diff>) {
        let Ok(diff) = answer else {
            self.failed = !self.read;
            return;
        };
        if from == 0 || self.head != diff.head {
            let file = File {
                path: path.into(),
                was: None,
                status: String::new(),
                added: 0,
                removed: 0,
                lines: (!diff.none).then_some(diff.total),
            };
            if self.head != diff.head {
                self.stale();
            }
            match self.files.first_mut() {
                Some(open) => {
                    open.file = file;
                    open.fit();
                }
                None => self.files.push(Open::new(file)),
            }
            self.head = diff.head.clone();
            (self.read, self.failed) = (true, false);
        }
    }
}

impl Open {
    /// The page a row under its head is of, and the row's place there.
    fn page(&self, at: usize) -> Option<(usize, usize)> {
        let page = self.ends.partition_point(|e| *e as usize <= at);
        self.slots.get(page)?;
        let start = page.checked_sub(1).map_or(0, |p| self.ends[p] as usize);
        Some((page, at - start))
    }
}

/// A row's name while it is written: a list of thousands of lines asks for all of them, so none is a text of its own.
#[derive(Default)]
struct Name([u8; 32], usize);

impl Write for Name {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        let end = self.1 + s.len();
        let room = self.0.get_mut(self.1..end).ok_or(std::fmt::Error)?;
        room.copy_from_slice(s.as_bytes());
        self.1 = end;
        Ok(())
    }
}

pub fn head_key(file: usize) -> String {
    format!("pd.{file}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(c: &Changes, row: usize) -> String {
        let mut key = String::new();
        c.key(row, &mut |k| key = k.into());
        key
    }

    fn file(path: &str, lines: Option<u32>) -> File {
        File {
            path: path.into(),
            was: None,
            status: "modified".into(),
            added: 1,
            removed: 1,
            lines,
        }
    }

    fn files(head: &str, files: Vec<File>, total: u32, next: Option<u32>) -> Answer<Files> {
        Ok(Files {
            head: Some(head.into()),
            files,
            total,
            next,
        })
    }

    fn diff(kinds: &str, words: &[&str]) -> Answer<Diff> {
        let mut page = Page::default();
        for (i, k) in kinds.chars().enumerate() {
            let kind = match k {
                '+' => Kind::Added,
                '-' => Kind::Removed,
                '@' => Kind::Hunk,
                _ => Kind::Same,
            };
            page.push(kind, 1, 1, words.get(i).unwrap_or(&"x"), false);
        }
        Ok(Diff {
            head: Some("a".into()),
            total: page.lines.len() as u32,
            page,
            none: false,
        })
    }

    #[test]
    fn a_page_is_asked_for_once_when_it_is_looked_at_and_moves_nothing_when_it_lands() {
        let mut c = Changes::default();
        let big = vec![file("a.rs", Some(20_000)), file("b.png", None), file("c.rs", Some(3))];
        c.files(0, files("a", big, 60, Some(3)));
        assert_eq!(c.len(), 1 + 20_000 + 2 + 4 + 1);
        c.seen = 0..40;
        assert_eq!(c.want(), [Want::Lines("a.rs".into(), 0)]);
        assert_eq!(c.want(), []);
        // Far down, the end of the file and what is after it.
        c.seen = 19_990..20_008;
        let want = c.want();
        assert_eq!(want[0], Want::Lines("a.rs".into(), 19_800));
        assert_eq!(want[1..], [Want::Lines("c.rs".into(), 0), Want::Files(3)]);
        let page = " ".repeat(200);
        let (len, was) = (c.len(), key(&c, 19_900));
        c.lines("a.rs", 19_800, &diff(&page, &[]));
        assert_eq!((c.len(), key(&c, 19_900)), (len, was));
        assert!(matches!(c.at(19_900), At::Line(_, _, 99)));
        assert!(matches!(c.at(20_001), At::Head(1, _)));
        assert!(matches!(c.at(20_002), At::Nothing(_)));
        // A page that failed says so once, and is asked for again only when told to.
        c.lines("c.rs", 0, &Err("no".into()));
        assert!(matches!(c.at(20_004), At::Failed(_, 0)));
        assert!(matches!(c.at(20_005), At::Pending));
        assert_eq!(c.want(), []);
        c.again();
        assert_eq!(c.want(), [Want::Lines("c.rs".into(), 0)]);
    }

    #[test]
    fn removed_lines_stand_beside_the_added_ones_that_follow() {
        let mut c = Changes::default();
        c.files(0, files("a", vec![file("a.rs", Some(8))], 1, None));
        c.lines("a.rs", 0, &diff("@ --+ ++", &[]));
        c.lay(true);
        let Ok(d) = diff("@ --+ ++", &[]) else { panic!() };
        let all = [[0, 0], [1, 1], [2, 4], [3, NONE], [5, 5], [NONE, 6], [NONE, 7]];
        assert_eq!(pairs(&d.page.lines), all);
        assert_eq!(c.len(), 1 + all.len());
        // A line keeps its name on either layout, so the reader's place holds.
        assert_eq!((key(&c, 3), key(&c, 7)), ("pd.0.2".into(), "pd.0.7".into()));
        c.lay(false);
        assert_eq!((key(&c, 3), key(&c, 8)), ("pd.0.2".into(), "pd.0.7".into()));
    }

    #[test]
    fn the_same_commit_keeps_its_lines_and_another_reads_them_again() {
        let mut c = Changes::default();
        let two = || vec![file("a.rs", Some(2)), file("b.rs", Some(1))];
        c.files(0, files("a", two(), 2, None));
        c.lines("a.rs", 0, &diff("+-", &[]));
        c.fold("b.rs");
        c.seen = 0..4;
        c.files(0, files("a", two(), 2, None));
        assert_eq!(c.want(), []);
        // Moved: the lines stay on show while the new ones are read, and what was folded stays so.
        let moved = vec![file("0.rs", Some(1)), file("a.rs", Some(3)), file("b.rs", Some(1))];
        c.files(0, files("b", moved, 3, None));
        assert!(matches!(c.at(3), At::Line(_, _, 0)));
        assert!(c.files[2].folded);
        let want = ["0.rs", "a.rs"].map(|p| Want::Lines(p.into(), 0));
        assert_eq!(c.want(), want);
        c.files(0, files("c", vec![file("a.rs", Some(3))], 1, None));
        assert_eq!(c.files.len(), 1);
    }

    #[test]
    fn a_line_has_its_own_part_of_a_comment_over_many() {
        let t = crate::theme::named(false);
        let words = ["let a = 1; /* one", "two", "é */ let b", "gone \"é\"", "fn x"];
        let Ok(d) = diff("  +-@", &words) else { panic!() };
        let all = colours(t, "rs", &d.page);
        let said = |i: usize| -> Vec<&str> {
            let of = |s: &Span| &d.page.words(i)[s.start as usize..s.end as usize];
            all[i].iter().map(of).collect()
        };
        assert_eq!(said(0), ["let", "=", "1", "/* one"]);
        assert_eq!(said(1), ["two"]);
        assert_eq!(said(2), ["é */", "let"]);
        assert_eq!(said(3), ["gone \"é\""]);
        assert_eq!(said(4), Vec::<&str>::new());
    }

    #[test]
    fn a_file_by_itself_learns_its_length_from_its_first_page() {
        let mut c = Changes::bare("a.rs");
        assert_eq!((c.read, c.len()), (false, 1));
        c.lines("a.rs", 0, &diff("@+", &[]));
        assert_eq!((c.read, c.len()), (true, 2));
        assert!(matches!(c.at(1), At::Line(_, _, 1)));
        c.seen = 0..2;
        assert_eq!(c.want(), []);
    }
}
