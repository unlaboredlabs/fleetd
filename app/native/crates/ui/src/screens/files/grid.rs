//! A table as a spreadsheet shows it: letters over its columns, numbers beside its rows, a first row that names the
//! columns held at the top. Only the rows and the columns in sight are drawn. Cells are picked as in a spreadsheet:
//! a press, a drag, Shift, the arrows; a letter or a number takes its column or row, the corner everything.
//!
//! What is picked is drawn over the cells, as one shape: picking builds no cell again.

use std::ops::Range;
use std::sync::Arc;

use link::calls::files::Table;
use rune::{Cx, Drag, DragAutoScroll, El, GrowthSpec, Key, KeyEvent, Phase, ScrollPos, Tx, col, el, row, text};

use super::say;
use crate::State as App;
use crate::icons;
use crate::kit::{Kind, button};
use crate::theme::{self, Theme, Weight, radius};

const ROW: f32 = 26.0;
/// How far past both edges columns are built, so that a scroll meets them ready.
const OVER: f32 = 400.0;

pub struct Grid {
    table: Arc<Table>,
    /// Where each column begins, and the last one ends.
    lefts: Arc<[f32]>,
    gutter: f32,
    /// The first row names the columns.
    header: bool,
    /// The one pressed first, and the one the pointer or the arrows are at.
    picked: Option<[Cell; 2]>,
    /// What is picked in words; made as it changes, for it reads every cell of it.
    says: String,
    columns: Range<usize>,
    offset: [f32; 2],
    viewport: [f32; 2],
    drag: Way,
}

type Cell = (usize, usize);

#[derive(Clone, Copy, PartialEq)]
enum Way {
    Cells,
    Columns,
    Rows,
    None,
}

/// A column's letters: 0 is A, 26 AA.
fn letters(column: usize) -> String {
    let mut out = Vec::new();
    let mut n = column + 1;
    while n > 0 {
        out.push(b'A' + ((n - 1) % 26) as u8);
        n = (n - 1) / 26;
    }
    out.iter().rev().map(|b| char::from(*b)).collect()
}

fn number(cell: &str) -> Option<f64> {
    let cell = cell.trim();
    let first = cell.as_bytes().first()?;
    if !(first.is_ascii_digit() || matches!(first, b'-' | b'+' | b'.')) {
        return None;
    }
    let n: f64 = if cell.contains(',') {
        cell.replace(',', "").parse().ok()?
    } else {
        cell.parse().ok()?
    };
    n.is_finite().then_some(n)
}

/// Set at its cell's right, as a figure is: "-1,204.50", "12%".
fn is_figure(cell: &str) -> bool {
    let digits = cell.strip_suffix('%').unwrap_or(cell);
    let digits = digits.strip_prefix('-').unwrap_or(digits);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit() || matches!(b, b',' | b'.'))
}

/// All words, none a number, over rows that hold some, or each another word.
fn has_header(t: &Table) -> bool {
    if t.rows() < 2 || t.row(0).len() == 0 {
        return false;
    }
    if !t.row(0).all(|c| !c.trim().is_empty() && number(c).is_none()) {
        return false;
    }
    let mut first: Vec<&str> = t.row(0).collect();
    let all = first.len();
    first.sort_unstable();
    first.dedup();
    let some = (1..t.rows().min(51)).any(|r| t.row(r).any(|c| number(c).is_some()));
    some || first.len() == all
}

/// "1,204.5": four places at most.
fn figure(n: f64) -> String {
    let fixed = format!("{:.4}", n.abs());
    let (whole, rest) = fixed.split_once('.').unwrap_or((&fixed, ""));
    let rest = rest.trim_end_matches('0');
    let mut out = String::new();
    if n < 0.0 && (whole != "0" || !rest.is_empty()) {
        out.push('-');
    }
    for (i, c) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if !rest.is_empty() {
        out.push('.');
        out.push_str(rest);
    }
    out
}

impl Grid {
    pub fn of(table: &Arc<Table>) -> Grid {
        let columns = table.columns().max(1);
        let mut chars = vec![0; columns];
        for r in 0..table.rows().min(300) {
            for (c, cell) in table.row(r).enumerate() {
                chars[c] = chars[c].max(cell.chars().take(48).count());
            }
        }
        let mut lefts = vec![0.0];
        let mut at = 0.0;
        for n in chars {
            at += (n as f32 * 7.2 + 20.0).clamp(64.0, 360.0).round();
            lefts.push(at);
        }
        Grid {
            header: has_header(table),
            table: table.clone(),
            gutter: (table.rows().to_string().len() as f32 * 8.0 + 16.0).max(44.0),
            lefts: lefts.into(),
            picked: None,
            says: String::new(),
            columns: 0..columns.min(12),
            offset: [0.0; 2],
            viewport: [0.0; 2],
            drag: Way::None,
        }
    }

    fn width(&self) -> f32 {
        self.gutter + self.lefts.last().copied().unwrap_or(0.0)
    }

    fn last(&self) -> Cell {
        (self.table.rows().saturating_sub(1), self.lefts.len() - 2)
    }

    /// The columns that cross these points.
    fn across(&self, from: f32, to: f32) -> Range<usize> {
        let first = self.lefts.partition_point(|x| *x <= from).saturating_sub(1);
        let end = self.lefts.partition_point(|x| *x < to);
        let end = end.clamp(1, self.lefts.len() - 1);
        first.min(end - 1)..end
    }

    /// The view moved: true when other columns have to be built.
    fn moved(&mut self, at: ScrollPos) -> bool {
        self.offset = at.offset;
        self.viewport = at.viewport;
        let (from, to) = (at.offset[0], at.offset[0] + at.viewport[0]);
        let seen = self.across(from, to);
        if self.columns.start <= seen.start && seen.end <= self.columns.end {
            return false;
        }
        self.columns = self.across((from - OVER).max(0.0), to + OVER);
        true
    }

    /// The rows from the top to the bottom one, and the columns from the left to the right one.
    fn bounds(&self) -> Option<(Cell, Cell)> {
        let [a, b] = self.picked?;
        Some(((a.0.min(b.0), a.1.min(b.1)), (a.0.max(b.0), a.1.max(b.1))))
    }

    fn pick(&mut self, picked: Option<[Cell; 2]>) {
        if self.picked == picked {
            return;
        }
        self.picked = picked;
        self.says = self.summary().unwrap_or_default();
    }

    fn name(&self) -> Option<String> {
        let (from, to) = self.bounds()?;
        let one = |c: Cell| format!("{}{}", letters(c.1), c.0 + 1);
        Some(if from == to { one(from) } else { format!("{}:{}", one(from), one(to)) })
    }

    fn summary(&self) -> Option<String> {
        let (from, to) = self.bounds()?;
        let cells = (to.0 - from.0 + 1) * (to.1 - from.1 + 1);
        let (mut sum, mut n) = (0.0, 0u32);
        for r in from.0..=to.0 {
            let row = self.table.row(r).take(to.1 + 1).skip(from.1);
            for v in row.filter_map(number) {
                sum += v;
                n += 1;
            }
        }
        let mut out = format!("{} {}", say::count(cells), if cells == 1 { "cell" } else { "cells" });
        if n > 0 && cells > 1 {
            out += &format!(" · Sum {} · Average {}", figure(sum), figure(sum / f64::from(n)));
        }
        Some(out)
    }

    /// The picked cells as a spreadsheet takes them.
    fn copied(&self) -> Option<String> {
        let (from, to) = self.bounds()?;
        let mut out = String::new();
        for r in from.0..=to.0 {
            if r > from.0 {
                out.push('\n');
            }
            for c in from.1..=to.1 {
                if c > from.1 {
                    out.push('\t');
                }
                let cell = self.table.cell(r, c);
                if cell.contains(['\t', '\n', '\r', '"']) {
                    out.push('"');
                    out.push_str(&cell.replace('"', "\"\""));
                    out.push('"');
                } else {
                    out.push_str(cell);
                }
            }
        }
        Some(out)
    }

    fn cell_at(&self, x: f32, y: f32) -> Cell {
        let held = if self.header { 2.0 } else { 1.0 } * ROW;
        // The names stand over the rows that went under them.
        let row = if self.header && y - self.offset[1] < held && y - self.offset[1] >= ROW {
            0
        } else {
            ((y - ROW) / ROW).max(0.0) as usize
        };
        let last = self.last();
        let x = x - self.gutter;
        let column = self.lefts.partition_point(|l| *l <= x).saturating_sub(1);
        (row.min(last.0), column.min(last.1))
    }

    fn dragged(&mut self, d: &Drag, cancelled: bool) {
        let at = self.cell_at(d.x, d.y);
        let last = self.last();
        match d.phase {
            Phase::Down => {
                let over = d.y - self.offset[1] < ROW;
                let beside = d.x - self.offset[0] < self.gutter;
                self.drag = match (over, beside) {
                    (true, true) => {
                        self.pick(Some([(0, 0), last]));
                        self.drag = Way::None;
                        return;
                    }
                    (true, false) => Way::Columns,
                    (false, true) => Way::Rows,
                    (false, false) => Way::Cells,
                };
                let first = self.picked.filter(|_| d.press_mods().shift).map(|p| p[0]);
                self.pick(Some(match self.drag {
                    Way::Columns => [(0, first.unwrap_or(at).1), (last.0, at.1)],
                    Way::Rows => [(first.unwrap_or(at).0, 0), (at.0, last.1)],
                    _ => [first.unwrap_or(at), at],
                }));
            }
            _ if cancelled => self.drag = Way::None,
            _ => {
                let Some([first, _]) = self.picked else { return };
                match self.drag {
                    Way::Cells => self.pick(Some([first, at])),
                    Way::Columns => self.pick(Some([first, (last.0, at.1)])),
                    Way::Rows => self.pick(Some([first, (at.0, last.1)])),
                    Way::None => {}
                }
            }
        }
    }

    /// Where a key goes from the cell it is at.
    fn step(&self, e: &KeyEvent) -> Option<Cell> {
        let (r, c) = self.picked.map_or((0, 0), |p| p[1]);
        let last = self.last();
        let page = ((self.viewport[1] / ROW) as usize).saturating_sub(3).max(1);
        let far = e.mods.cmd;
        Some(match e.key {
            Key::Up if far => (0, c),
            Key::Down if far => (last.0, c),
            Key::Left if far => (r, 0),
            Key::Right if far => (r, last.1),
            Key::Up => (r.saturating_sub(1), c),
            Key::Down => ((r + 1).min(last.0), c),
            Key::Left => (r, c.saturating_sub(1)),
            Key::Right => (r, (c + 1).min(last.1)),
            Key::PageUp => (r.saturating_sub(page), c),
            Key::PageDown => ((r + page).min(last.0), c),
            Key::Home if far => (0, 0),
            Key::End if far => last,
            Key::Home => (r, 0),
            Key::End => (r, last.1),
            _ => return None,
        })
    }

    /// Where the view has to stand for a cell to be in it, when it isn't.
    fn reveal(&self, at: Cell) -> Option<(f32, f32)> {
        let held = if self.header { 2.0 } else { 1.0 } * ROW;
        let [mut x, mut y] = self.offset;
        let top = ROW + at.0 as f32 * ROW;
        if !(self.header && at.0 == 0) {
            if top < y + held {
                y = top - held;
            } else if top + ROW > y + self.viewport[1] {
                y = top + ROW - self.viewport[1];
            }
        } else {
            y = 0.0;
        }
        let (left, right) = (self.lefts[at.1], self.lefts[at.1 + 1]);
        if left < x {
            x = left;
        } else if right + self.gutter > x + self.viewport[0] {
            x = (right + self.gutter - self.viewport[0]).min(left);
        }
        ([x, y] != self.offset).then_some((x, y))
    }
}

fn mine(s: &mut App) -> Option<&mut Grid> {
    match super::shown_mut(s) {
        Some(super::Body::Grid(grid)) => Some(grid),
        _ => None,
    }
}

const VIEW: &str = "files.grid";

fn on_key(s: &mut App, e: &KeyEvent, tx: &mut Tx) -> bool {
    let Some(grid) = mine(s) else { return false };
    if e.is_command('a') {
        let last = grid.last();
        grid.pick(Some([(0, 0), last]));
        return true;
    }
    if e.is_command('c') {
        let Some(copied) = grid.copied() else { return false };
        tx.copy(copied);
        return true;
    }
    if e.key == Key::Escape && grid.picked.is_some() {
        grid.pick(None);
        return true;
    }
    let Some(to) = grid.step(e) else { return false };
    let first = grid.picked.filter(|_| e.mods.shift).map_or(to, |p| p[0]);
    grid.pick(Some([first, to]));
    if let Some((x, y)) = grid.reveal(to) {
        tx.scroll_to_instant(VIEW, x, y);
    }
    true
}

fn cells(t: &'static Theme, g: &Grid, r: usize) -> El {
    let head = g.header && r == 0;
    let ground = if head { t.field_border } else { t.hairline };
    let gutter = text(say::count(r + 1).replace(',', ""))
        .font(theme::xs().lh(25.0).features("'tnum' 1"))
        .color(t.faint)
        .align(rune::Align::End)
        .size(g.gutter, ROW)
        .px(8.0)
        .fill(t.panel)
        .border_sides([0.0, 1.0, 1.0, 0.0], t.hairline)
        .sticky_left(0.0);
    let mut line = row().w(g.width()).h(ROW).child(gutter);
    if head {
        line = line.fill(t.panel);
    }
    let from = g.lefts[g.columns.start];
    if from > 0.0 {
        line = line.child(el().w(from).h(ROW));
    }
    for c in g.columns.clone() {
        let whole = g.table.cell(r, c);
        let mut font = theme::xs().lh(25.0).features("'tnum' 1");
        if head {
            font = font.medium();
        }
        // What a cell can't show isn't laid out for it.
        let cut = whole.char_indices().nth(80).map_or(whole.len(), |(i, _)| i);
        let shown = whole[..cut].replace(['\n', '\r', '\t'], " ");
        let mut cell = text(shown)
            .font(font)
            .color(t.text)
            .truncate()
            .size(g.lefts[c + 1] - g.lefts[c], ROW)
            
            .px(8.0)
            .border_sides([0.0, 1.0, 1.0, 0.0], ground)
            .role("gridcell");
        if is_figure(whole) {
            cell = cell.align(rune::Align::End);
        }
        if cut < whole.len() || whole.chars().count() > 40 {
            let most = whole.char_indices().nth(1000).map_or(whole.len(), |(i, _)| i);
            cell = cell.help(whole[..most].to_string());
        }
        line = line.child(cell);
    }
    line
}

fn heads(t: &'static Theme, g: &Grid) -> El {
    let marked = g.bounds().map(|(a, b)| a.1..b.1 + 1).unwrap_or_default();
    let cell = |says: String, on: bool| {
        text(says)
            .font(theme::xs().lh(25.0))
            .color(if on { t.text } else { t.faint })
            .align(rune::Align::Center)
            .h(ROW)
            
            .fill(if on { t.selected } else { t.panel })
            .border_sides([0.0, 1.0, 1.0, 0.0], t.hairline)
    };
    let corner = cell(String::new(), false).w(g.gutter).label("Select all").sticky_left(0.0);
    let mut line = row().w(g.width()).h(ROW).fill(t.panel).child(corner);
    let from = g.lefts[g.columns.start];
    if from > 0.0 {
        line = line.child(el().w(from).h(ROW));
    }
    for c in g.columns.clone() {
        line = line.child(cell(letters(c), marked.contains(&c)).w(g.lefts[c + 1] - g.lefts[c]));
    }
    line
}

/// What is picked, over the cells: a tint, and a ring at the cell the arrows go from.
fn picked(t: &'static Theme, g: &Grid) -> Option<[El; 2]> {
    let (a, b) = g.bounds()?;
    let at = g.picked?[1];
    let shape = |a: Cell, b: Cell| {
        el().absolute(g.gutter + g.lefts[a.1], ROW + a.0 as f32 * ROW)
            .size(g.lefts[b.1 + 1] - g.lefts[a.1] - 1.0, (b.0 - a.0 + 1) as f32 * ROW - 1.0)
            .inert()
            .a11y_hidden()
    };
    Some([shape(a, b).fill(t.focus.alpha(0.12)), shape(at, at).border(1.5, t.focus)])
}

/// The table and its line, filling what they are given. `tabs` are a workbook's sheets.
pub fn view(s: &App, cx: &Cx<App>, g: &Grid, id: &str, tabs: Option<El>, note: Option<String>) -> El {
    let t = theme::of(cx);
    let from = usize::from(g.header);
    let version = (s.screens.files.version, t.dark, g.columns.start, g.columns.end);
    let rows = col()
        .key("rows")
        .w(g.width())
        .growth(GrowthSpec::default())
        .virtual_rows(
            g.table.rows() - from,
            ROW,
            |_: &App, i| i.to_string().into(),
            move |s: &App, i| match super::shown(s) {
                Some(super::Body::Grid(g)) => cells(t, g, i + from),
                _ => row(),
            },
        )
        .virtual_row_heights(|_: &App, _| ROW)
        .virtual_rows_version(version);
    let sheet = col()
        .key("sheet")
        .w(g.width())
        .cursor(rune::Cursor::Default)
        .on_drag(|s: &mut App, d: &mut Drag, tx: &mut Tx| {
            if d.phase == Phase::Down {
                tx.focus(VIEW, false);
            }
            let cancelled = d.cancelled();
            if let Some(grid) = mine(s) {
                grid.dragged(d, cancelled);
            }
        })
        .child(heads(t, g).sticky_top(0.0))
        .children(g.header.then(|| cells(t, g, 0).sticky_top(ROW)))
        .child(rows)
        .children(picked(t, g).into_iter().flatten());
    let sheet = col()
        .key(VIEW)
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll_xy()
        .scroll_drag_auto_scroll(DragAutoScroll::default().on_pointer_drag(true))
        .on_scroll_offset_state(|s: &mut App, at: ScrollPos, tx: &mut Tx| {
            if !mine(s).is_some_and(|g| g.moved(at)) {
                tx.live_only();
            }
        })
        .focusable(true)
        .no_focus_ring()
        .on_key(on_key)
        .role("grid")
        .label("Table")
        .child(sheet);
    col().key(format!("table.{id}")).w_full().grow(1.0).min_h(0.0).child(sheet).child(foot(cx, g, tabs, note))
}

fn foot(cx: &Cx<App>, g: &Grid, tabs: Option<El>, note: Option<String>) -> El {
    let t = theme::of(cx);
    let say = |words: String, color| {
        text(words).font(theme::xs().features("'tnum' 1")).color(color).nowrap()
    };
    let mut line = row()
        .w_full()
        .min_h(32.0)
        .pl(16.0)
        .pr(12.0)
        .gap(12.0)
        .items_center()
        .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
        .children(tabs);
    if let Some(name) = g.name() {
        let copy = |s: &mut App, tx: &mut Tx| {
            if let Some(copied) = mine(s).and_then(|g| g.copied()) {
                tx.copy(copied);
            }
        };
        line = line
            .child(say(name, t.text))
            .child(say(g.says.clone(), t.quiet))
            .child(button(cx, "grid.copy", "Copy", Kind::Quiet, copy).icon(&icons::COPY).build());
    } else {
        let more = if g.table.more { "+" } else { "" };
        let columns = g.lefts.len() - 1;
        let what = if columns == 1 { "column" } else { "columns" };
        let rows = say::count(g.table.rows());
        line = line.child(say(format!("{rows}{more} rows · {} {what}", say::count(columns)), t.quiet));
    }
    line.children(note.map(|n| {
        let words = text(n.clone()).font(theme::xs()).color(t.quiet).align(rune::Align::End);
        words.truncate().help(n).grow(1.0).min_w(0.0)
    }))
}

/// A workbook's sheets, along the grid's foot.
pub fn sheets(t: &'static Theme, names: &[String], at: usize) -> El {
    let tabs = names.iter().enumerate().map(|(i, name)| {
        let on = i == at;
        let font = if on { theme::xs().medium() } else { theme::xs() };
        row()
            .key(format!("sheet.{i}"))
            .h(24.0)
            .px(8.0)
            .items_center()
            
            .radius(radius::SM)
            .fill(if on { t.selected } else { t.selected.alpha(0.0) })
            .hover_fill(if on { t.selected } else { t.hover })
            .cursor(rune::Cursor::Pointer)
            .role("tab")
            .label(name.clone())
            .checked(on)
            .focusable(true)
            .on_press(move |s: &mut App, _: &mut Tx| super::sheet(s, i))
            .child(text(name.clone()).font(font).color(if on { t.text } else { t.quiet }).nowrap())
    });
    row()
        .key("sheets")
        .ml(-8.0)
        .gap(2.0)
        .min_w(0.0)
        .shrink()
        .scroll_x()
        .role("tablist")
        .label("Sheets")
        .children(tabs.collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use super::*;
    
    fn grid(csv: &str) -> Grid {
        Grid::of(&Arc::new(Table::delimited(csv, b',', 10_000, false)))
    }

    #[test]
    fn a_first_row_of_words_names_the_columns() {
        assert!(grid("city,stock\nOslo,12\nBergen,9").header);
        assert!(!grid("1,2\n3,4").header);
        assert!(!grid("a,a\nb,c").header);
        assert!(!grid("a,\nb,1").header);
    }

    #[test]
    fn columns_have_letters() {
        let of: Vec<_> = [0, 25, 26, 701, 702].into_iter().map(letters).collect();
        assert_eq!(of, ["A", "Z", "AA", "ZZ", "AAA"]);
    }

    #[test]
    fn what_is_picked_is_summed_and_copied() {
        let mut g = grid("city,stock,note\nOslo,\"1,200\",\"a \"\"b\"\"\"\nBergen,9.5,x\nVoss,,y");
        g.pick(Some([(3, 1), (1, 1)]));
        assert_eq!(g.name().as_deref(), Some("B2:B4"));
        assert_eq!(g.says, "3 cells · Sum 1,209.5 · Average 604.75");
        g.pick(Some([(1, 0), (1, 2)]));
        assert_eq!(g.copied().as_deref(), Some("Oslo\t1,200\t\"a \"\"b\"\"\""));
        g.pick(Some([(1, 0), (1, 0)]));
        assert_eq!((g.name().as_deref(), &*g.says), (Some("A2"), "1 cell"));
        assert_eq!(figure(-0.00001), "0");
        assert_eq!(figure(-1234567.125), "-1,234,567.125");
    }

    #[test]
    fn only_columns_in_sight_are_built() {
        let wide: Vec<String> = (0..400).map(|n| format!("column {n}")).collect();
        let g = grid(&wide.join(","));
        let across = g.across(10_000.0, 10_800.0);
        assert!(across.len() < 14, "{across:?}");
        assert!(g.lefts[across.start] <= 10_000.0 && g.lefts[across.end] >= 10_800.0);
        assert_eq!(g.across(0.0, 0.0), 0..1);
    }
}
