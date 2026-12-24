//! A table: a chart's or a bot's rows, numbers at the right in figures of one width, sorted from its header.

use std::cmp::Ordering;

use rune::{Cursor, El, TextStyle, Tx, col, row, text};

use super::pen::{Pen, long};
use crate::State;
use crate::screens::chat::markdown;
use crate::theme::{self, Theme, Weight, radius};

#[derive(Clone, Debug, PartialEq)]
pub struct Cell {
    pub said: String,
    pub by: By,
}

/// What a cell sorts by.
#[derive(Clone, Debug, PartialEq)]
pub enum By {
    Words,
    Number(f64),
    /// Not what it says: a date's own day.
    Key(String),
}

impl Cell {
    /// Words that read as a number ("1,204", "−3.5", "12%") are one.
    pub fn read(said: &str) -> Cell {
        let bare = said.strip_prefix(['-', '−', '+']).unwrap_or(said);
        let bare = bare.strip_suffix('%').unwrap_or(bare);
        let (whole, part) = bare.split_once('.').unwrap_or((bare, ""));
        let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
        let ends = if bare.contains('.') { part } else { whole }.ends_with(|c: char| c.is_ascii_digit());
        let good = ends && digits(part) && whole.bytes().all(|b| b.is_ascii_digit() || b == b',');
        let number = good.then(|| bare.replace(',', "").parse::<f64>().ok()).flatten();
        let minus = said.starts_with(['-', '−']);
        let by = number.map_or(By::Words, |n| By::Number(if minus { -n } else { n }));
        Cell { said: said.into(), by }
    }

    fn key(&self) -> &str {
        if let By::Key(k) = &self.by { k } else { &self.said }
    }
}

/// Words in order, the numbers in them by their size, a capital beside its small letter.
fn natural(a: &str, b: &str) -> Ordering {
    let (mut a, mut b) = (a, b);
    loop {
        let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
        let (n, m) = (digits(a), digits(b));
        let step = if n > 0 && m > 0 {
            let (x, y) = (a[..n].trim_start_matches('0'), b[..m].trim_start_matches('0'));
            let order = x.len().cmp(&y.len()).then_with(|| x.cmp(y));
            (a, b) = (&a[n..], &b[m..]);
            order
        } else {
            let (mut x, mut y) = (a.chars(), b.chars());
            let order = match (x.next(), y.next()) {
                (None, None) => return Ordering::Equal,
                (c, d) => c.map(|c| c.to_lowercase().to_string()).cmp(&d.map(|d| d.to_lowercase().to_string())),
            };
            (a, b) = (x.as_str(), y.as_str());
            order
        };
        if step != Ordering::Equal {
            return step;
        }
    }
}

fn order(rows: &[Vec<Cell>], column: usize, down: bool) -> Vec<usize> {
    let mut out: Vec<usize> = (0..rows.len()).collect();
    let cell = |r: usize| rows[r].get(column);
    out.sort_by(|a, b| {
        let said = match (cell(*a), cell(*b)) {
            (Some(Cell { by: By::Number(x), .. }), Some(Cell { by: By::Number(y), .. })) => x.total_cmp(y),
            (x, y) => natural(x.map_or("", Cell::key), y.map_or("", Cell::key)),
        };
        if down { said.reverse() } else { said }
    });
    out
}

/// A third press on a header gives the rows their own order again.
fn press(now: Option<(usize, bool)>, column: usize, number: bool) -> Option<(usize, bool)> {
    match now {
        Some((c, down)) if c == column => (down == number).then_some((c, !down)),
        _ => Some((column, number)),
    }
}

const PAD: f32 = 12.0;
/// The first column's least width: its words wrap.
const FIRST: f32 = 96.0;

fn style(number: bool) -> TextStyle {
    if number { theme::sm().features("'tnum' 1") } else { theme::sm() }
}

/// Each column's width: its longest words, with what is over shared among them as a browser does; a table too wide for
/// its place wraps the first, then scrolls.
fn widths(natural: Vec<f32>, wide: f32) -> Vec<f32> {
    let mut out = natural;
    if let Some(first) = out.first_mut() {
        *first = first.max(FIRST);
    }
    let all: f32 = out.iter().sum();
    if all < wide {
        return out.iter().map(|w| w * wide / all.max(1.0)).collect();
    }
    if let Some(first) = out.first_mut() {
        *first = (*first - (all - wide)).max(FIRST);
    }
    out
}

pub fn draw(p: Pen, label: &str, columns: &[String], rows: &[Vec<Cell>], sortable: bool) -> El {
    let t = p.t;
    let n = columns.len();
    let number = |c: usize| {
        let is = |r: &Vec<Cell>| r.get(c).is_none_or(|x| x.said.is_empty() || matches!(x.by, By::Number(_)));
        !rows.is_empty() && rows.iter().all(is)
    };
    let numbers: Vec<bool> = (0..n).map(number).collect();
    let mark = if sortable { 4.0 + long("↓", theme::xs().medium()) } else { 0.0 };
    let natural = |c: usize| {
        let cells = rows.iter().filter_map(|r| r.get(c)).map(|x| long(&x.said, style(numbers[c])));
        let said = cells.fold(long(&columns[c], theme::xs().medium()) + mark, f32::max);
        said.ceil() + if c + 1 == n { 0.0 } else { PAD }
    };
    let widths = widths((0..n).map(natural).collect(), p.wide);
    let sort = p.s.view(p.id).and_then(|v| v.sort).filter(|_| sortable);
    let place = |c: usize, cell: El, last: bool| {
        let out = row().w(widths[c]).pt(6.0).pb(if last { 6.0 } else { 7.0 }).pr(if c + 1 == n { 0.0 } else { PAD }).items_start();
        let out = if last { out } else { out.border_sides([0.0, 0.0, 1.0, 0.0], t.hairline) };
        if numbers[c] { out.justify_end().child(cell) } else { out.child(cell) }
    };
    let header = columns.iter().enumerate().map(|(c, name)| {
        let words = text(name.clone()).font(theme::xs().medium()).color(t.quiet).nowrap();
        if !sortable || name.is_empty() {
            return place(c, words.selectable(true), false);
        }
        let on = sort.filter(|(k, _)| *k == c);
        let arrow = if on.is_some_and(|(_, down)| !down) { "↑" } else { "↓" };
        let arrow = text(arrow).font(theme::xs().medium()).color(if on.is_some() { t.text } else { t.faint });
        let arrow = if on.is_some() { arrow } else { arrow.group_opacity(0.0, 1.0) };
        let (id, number) = (p.id.to_string(), numbers[c]);
        let head = row()
            .key(format!("{}/by{c}", p.id))
            .gap(4.0)
            .items_center()
            .radius(radius::XS)
            .hover_group()
            .role("button")
            .label(match on {
                Some((_, true)) => format!("{name}, largest first"),
                Some(_) => format!("{name}, smallest first"),
                None => format!("Sort by {name}"),
            })
            .focusable(true)
            .focus_ring(2.0, 2.0, t.focus)
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut State, _: &mut Tx| {
                let view = s.screens.blocks.look(&id);
                view.sort = press(view.sort, c, number);
            });
        let words = words.group_color(t.text);
        place(c, if numbers[c] { head.child(arrow).child(words) } else { head.child(words).child(arrow) }, false)
    });
    let order = match sort {
        Some((c, down)) => order(rows, c, down),
        None => (0..rows.len()).collect(),
    };
    let last = rows.len().saturating_sub(1);
    let lines = order.iter().enumerate().map(|(i, r)| {
        let cells = (0..n).map(|c| {
            let said = rows[*r].get(c).map_or("", |x| &x.said);
            let words = text(said.to_string()).font(style(numbers[c])).color(t.text).selectable(true);
            let words = words.selection_color(t.focus.alpha(0.24));
            place(c, if c == 0 { words.wrap().min_w(0.0).grow(1.0) } else { words.nowrap() }, i == last)
        });
        row().role("row").children(cells.collect::<Vec<_>>())
    });
    let table = col().role("table").label(label.to_string()).child(row().role("row").children(header)).children(lines);
    row().key(format!("{}/table", p.id)).w_full().scroll_x().child(table)
}

/// Columns of words that wrap, as a browser gives them their room: from each one's longest word to its longest cell.
fn share(least: &[f32], most: &[f32], wide: f32) -> Vec<f32> {
    let (low, high): (f32, f32) = (least.iter().sum(), most.iter().sum());
    if high <= wide {
        return most.iter().map(|w| w * wide / high.max(1.0)).collect();
    }
    let part = ((wide - low) / (high - low).max(1.0)).max(0.0);
    least.iter().zip(most).map(|(l, m)| l + (m - l) * part).collect()
}

/// A bot's table in a chat: every cell wraps, and only one with no room for its words scrolls.
pub fn plain(t: &Theme, id: &str, columns: &[String], rows: &[Vec<String>], wide: f32) -> El {
    let head = theme::xs().strong();
    let cells = |c: usize| rows.iter().filter_map(move |r| r.get(c)).map(String::as_str);
    let numbers: Vec<bool> = (0..columns.len()).map(|c| markdown::numbers(cells(c))).collect();
    let most = |c: usize, words: bool| {
        let width = |said: &str, style: TextStyle| match words {
            true => said.split_whitespace().map(|w| long(w, style)).fold(0.0, f32::max),
            false => long(said, style),
        };
        let cells = cells(c).map(|x| if numbers[c] { long(x, style(true)) } else { width(x, style(false)) });
        cells.fold(width(&columns[c], head), f32::max).ceil() + PAD
    };
    let all = |words| (0..columns.len()).map(|c| most(c, words)).collect::<Vec<_>>();
    let widths = share(&all(true), &all(false), wide);
    let line = |cells: &[String], style: &dyn Fn(bool) -> TextStyle, ink, last: bool| {
        let cell = |c: usize| {
            let said = cells.get(c).map_or("", String::as_str);
            let words = text(said.to_string()).font(style(numbers[c])).color(ink).selectable(true);
            let words = words.selection_color(t.focus.alpha(0.24));
            let out = row().w(widths[c]).pt(4.0).pb(if last { 4.0 } else { 5.0 }).pr(PAD).items_start();
            let out = if last { out } else { out.border_sides([0.0, 0.0, 1.0, 0.0], t.hairline) };
            if numbers[c] { out.justify_end().child(words.nowrap()) } else { out.child(words.wrap().min_w(0.0).grow(1.0)) }
        };
        row().role("row").children((0..widths.len()).map(cell).collect::<Vec<_>>())
    };
    let end = rows.len().saturating_sub(1);
    let lines = rows.iter().enumerate().map(|(i, r)| line(r, &style, t.text, i == end));
    let table = col().role("table").child(line(columns, &|_| head, t.quiet, false)).children(lines);
    row().key(format!("{id}/table")).w_full().scroll_x().child(table)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cell_that_reads_as_a_number_is_one() {
        let by = |s| match Cell::read(s).by {
            By::Number(n) => Some(n),
            _ => None,
        };
        assert_eq!(["1,204", "−3.5", "12%", "+4", ".5"].map(by), [1204.0, -3.5, 12.0, 4.0, 0.5].map(Some));
        assert_eq!(["", "-", "5.", "1 204", "v1.2", "3 ms", "1.2.3"].map(by), [None; 7]);
    }

    #[test]
    fn a_header_sorts_numbers_down_first_and_the_third_press_lets_go() {
        let rows: Vec<Vec<Cell>> = ["9", "10", "2"].iter().map(|s| vec![Cell::read(s)]).collect();
        let one = press(None, 0, true);
        let two = press(one, 0, true);
        assert_eq!((one, two, press(two, 0, true)), (Some((0, true)), Some((0, false)), None));
        assert_eq!(press(one, 1, false), Some((1, false)));
        assert_eq!((order(&rows, 0, true), order(&rows, 0, false)), (vec![1, 0, 2], vec![2, 0, 1]));
        let words: Vec<Vec<Cell>> = ["v10", "V9", "a", ""].iter().map(|s| vec![Cell::read(s)]).collect();
        assert_eq!(order(&words, 0, false), [3, 2, 1, 0]);
    }

    #[test]
    fn words_give_way_down_to_the_longest_one() {
        assert_eq!(share(&[20.0, 40.0], &[50.0, 100.0], 300.0), [100.0, 200.0]);
        assert_eq!(share(&[20.0, 40.0], &[60.0, 200.0], 160.0), [40.0, 120.0]);
        assert_eq!(share(&[20.0, 40.0], &[60.0, 200.0], 30.0), [20.0, 40.0]);
    }

    #[test]
    fn a_narrow_table_wraps_its_first_column_then_scrolls() {
        assert_eq!(widths(vec![100.0, 50.0], 300.0), [200.0, 100.0]);
        assert_eq!(widths(vec![300.0, 50.0], 250.0), [200.0, 50.0]);
        assert_eq!(widths(vec![300.0, 150.0], 200.0), [96.0, 150.0]);
        assert_eq!(widths(vec![60.0, 250.0], 200.0), [96.0, 250.0]);
    }
}
