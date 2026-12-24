//! Text and code with its lines numbered. A line is a row of its own, built as it comes in sight, and a very long one
//! is several, so that a file of one line costs no more than a book.

use std::cell::RefCell;
use std::ops::Range;
use std::sync::Arc;

use rune::{Cx, El, GrowthSpec, ScrollSpec, Span, TextStyle, col, rich, row, text};

use crate::State as App;
use crate::screens::chat::code;
use crate::theme::{self, Theme};

/// The most of a line one row draws.
const PIECE: usize = 2000;
/// Past this many bytes code stays plain.
const PAINTED: usize = 1024 * 1024;
const LINE: f32 = 20.0;
/// Of a character in the code voice at 13 points.
const WIDTH: f32 = 7.8;

struct Row {
    from: u32,
    to: u32,
    /// Its line's number; 0 for a line's further pieces.
    line: u32,
}

/// The colours of a text, once for each theme: a run is where it begins and ends, and which colour.
struct Paint {
    dark: bool,
    colors: Vec<rune::Color>,
    runs: Vec<(u32, u32, u8)>,
}

pub struct Lines {
    text: Arc<str>,
    lang: &'static str,
    rows: Arc<[Row]>,
    lines: usize,
    /// The longest row, in characters.
    longest: usize,
    paint: RefCell<Option<Paint>>,
}

impl Lines {
    pub fn of(text: &str, lang: &'static str) -> Lines {
        let clean = text.replace("\r\n", "\n").replace('\r', "\n");
        let clean: Arc<str> = clean.strip_suffix('\n').unwrap_or(&clean).into();
        let mut rows = Vec::new();
        let (mut at, mut lines, mut longest) = (0, 0, 0);
        for line in clean.split('\n') {
            lines += 1;
            let mut number = lines as u32;
            let mut rest = line;
            loop {
                let mut cut = rest.len().min(PIECE);
                while !rest.is_char_boundary(cut) {
                    cut += 1;
                }
                rows.push(Row {
                    from: at as u32,
                    to: (at + cut) as u32,
                    line: number,
                });
                let chars = rest[..cut].chars();
                longest = longest.max(chars.map(|c| if c.is_ascii() { 1 } else { 2 }).sum());
                at += cut;
                number = 0;
                rest = &rest[cut..];
                if rest.is_empty() {
                    break;
                }
            }
            at += 1;
        }
        Lines {
            text: clean,
            lang,
            rows: rows.into(),
            lines,
            longest,
            paint: RefCell::default(),
        }
    }

    pub fn is_code(&self) -> bool {
        !self.lang.is_empty()
    }

    fn spans(&self, t: &Theme, of: Range<usize>) -> Vec<Span> {
        if self.lang.is_empty() || self.text.len() > PAINTED {
            return Vec::new();
        }
        let mut paint = self.paint.borrow_mut();
        if paint.as_ref().is_none_or(|p| p.dark != t.dark) {
            *paint = Some(painted(t, self.lang, &self.text));
        }
        let Some(p) = &*paint else {
            return Vec::new();
        };
        let first = p.runs.partition_point(|r| r.1 as usize <= of.start);
        let within = p.runs[first..].iter().take_while(|r| (r.0 as usize) < of.end);
        within
            .map(|&(from, to, c)| {
                let from = (from as usize).max(of.start) - of.start;
                let to = (to as usize).min(of.end) - of.start;
                Span::new(from, to).color(p.colors[usize::from(c)])
            })
            .collect()
    }
}

fn painted(t: &Theme, lang: &str, text: &str) -> Paint {
    let mut colors: Vec<rune::Color> = Vec::new();
    let mut runs = Vec::new();
    for span in code::paint(t, lang, text) {
        let Some(color) = span.color else { continue };
        let at = colors.iter().position(|c| *c == color).unwrap_or_else(|| {
            colors.push(color);
            colors.len() - 1
        });
        runs.push((span.start, span.end, at as u8));
    }
    Paint {
        dark: t.dark,
        colors,
        runs,
    }
}

fn font() -> TextStyle {
    code::style().features("'tnum' 1")
}

fn one(t: &'static Theme, l: &Lines, i: usize, gutter: f32, wrap: bool) -> El {
    let Some(r) = l.rows.get(i) else {
        return row();
    };
    let of = r.from as usize..r.to as usize;
    let spans = l.spans(t, of.clone());
    let number = if r.line == 0 { String::new() } else { r.line.to_string() };
    let number = text(number)
        .font(font())
        .color(t.faint)
        .align(rune::Align::End)
        .w(gutter)
        .pl(16.0)
        .pr(12.0)
        .a11y_hidden();
    let words = rich(l.text[of].to_string(), spans)
        .font(code::style())
        .color(t.text)
        .selectable(true)
        .selection_color(t.focus.alpha(0.24));
    row().w_full().items_start().child(if wrap {
        number
    } else {
        number.h(LINE).sticky_left(0.0).fill(t.panel)
    })
    .child(if wrap {
        words.wrap_anywhere().grow(1.0).min_w(0.0).min_h(LINE).pr(16.0)
    } else {
        words.nowrap().h(LINE).pr(16.0)
    })
}

/// The lines, filling what they are given.
pub fn view(s: &App, cx: &Cx<App>, l: &Lines, key: &str, wrap: bool) -> El {
    let t = theme::of(cx);
    let digits = l.lines.to_string().len() as f32;
    let gutter = (digits * WIDTH).ceil() + 28.0;
    let version = (s.screens.files.version, wrap, t.dark);
    let (text, rows) = (l.text.clone(), l.rows.clone());
    let mut lines = col()
        .key("lines")
        .selection_group(true)
        .growth(GrowthSpec::default())
        .virtual_rows(
            l.rows.len(),
            LINE,
            |_: &App, i| i.to_string().into(),
            move |s: &App, i| match super::shown(s) {
                Some(super::Body::Lines(l)) => one(t, l, i, gutter, wrap),
                _ => row(),
            },
        )
        .virtual_rows_version(version)
        // The rows are one text, which a selection is a piece of, whatever is built of it.
        .virtual_document_copy(s.screens.files.version, move |range| {
            let at = |p: &rune::VirtualDocumentEndpoint| Some(rows.get(p.row_index())?.from as usize + p.byte_offset());
            text.get(at(range.start())?..at(range.end())?).map(str::to_owned)
        });
    if !wrap {
        let wide = gutter + l.longest as f32 * WIDTH + 24.0;
        lines = lines.min_w(wide).virtual_row_heights(|_: &App, _| LINE);
    }
    let page = col().key(format!("lines.{key}.{wrap}")).w_full().grow(1.0).min_h(0.0).pt(12.0).pb(24.0);
    let page = if wrap {
        page.scroll(ScrollSpec::default())
    } else {
        page.scroll_xy()
    };
    page.child(if wrap { lines.w_full() } else { lines })
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_is_a_row_and_a_long_one_several() {
        let l = Lines::of(&format!("one\r\n\n{}\nlast\n", "é".repeat(2500)), "");
        let rows: Vec<_> = l.rows.iter().map(|r| (r.line, r.to - r.from)).collect();
        assert_eq!(rows, [(1, 3), (2, 0), (3, 2000), (0, 2000), (0, 1000), (4, 4)]);
        assert_eq!(l.lines, 4);
        assert_eq!(&l.text[l.rows[5].from as usize..], "last");
    }

    #[test]
    fn a_colour_goes_on_over_lines() {
        let l = Lines::of("let a = 1;\n/* one\ntwo */ let", "rust");
        let t = theme::named(false);
        let of = |i: usize| l.spans(t, l.rows[i].from as usize..l.rows[i].to as usize);
        let has = |i: usize| -> Vec<_> { of(i).iter().map(|s| (s.start, s.end)).collect() };
        assert_eq!(has(0), [(0, 3), (6, 7), (8, 9)]);
        assert_eq!(has(1), [(0, 6)]);
        assert_eq!(has(2), [(0, 6), (7, 10)]);
    }
}
