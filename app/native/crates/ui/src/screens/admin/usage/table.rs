//! Usage's tables: a name, then figures at the right, each column as wide as its widest figure. Rows past the first five
//! wait behind "Show all"; a row can open onto rows of its own.

use rune::{Cx, El, TextStyle, Tx, col, el, row, text};

use super::{Mine, Paper, tnum};
use crate::State as App;
use crate::icons::{self, icon};
use crate::screens::settings::parts::{Tone, words_button};
use crate::theme::{self, Weight};

/// Rows come largest first: the top five are the ones that matter.
const FOLDED: usize = 5;
/// A narrower table leaves the parts in per cent out, and stands closer.
const CLOSE: f32 = 600.0;
/// The least room for a name beside its figures.
const NAMED: f32 = 120.0;

pub struct Head {
    pub label: &'static str,
    pub hint: &'static str,
    /// Real money stands apart from the rest.
    pub apart: bool,
}

pub fn head(label: &'static str, hint: &'static str) -> Head {
    Head { label, hint, apart: false }
}

#[derive(Default)]
pub struct Cell {
    pub words: String,
    /// Its part of the whole, before it.
    pub part: Option<String>,
    pub under: Option<String>,
    pub hint: Option<String>,
}

pub fn cell(words: String) -> Cell {
    Cell { words, ..Cell::default() }
}

impl Cell {
    fn font(&self) -> TextStyle {
        let font = tnum(theme::md());
        if self.part.is_some() { font.medium() } else { font }
    }
}

pub struct Row {
    pub key: String,
    /// In words, for who can't see `head`.
    pub name: String,
    pub head: El,
    pub cells: Vec<Cell>,
    pub quiet: bool,
    /// The colour in the chart that pointing at it lights.
    pub lights: Option<u8>,
    /// What it opens onto.
    pub under: Vec<Row>,
}

/// Whether a table shows all its rows, and the button for it when it has more than the first few.
pub fn fold(mine: &Mine, cx: &Cx<App>, key: &str, rows: usize) -> (usize, Option<El>) {
    if rows <= FOLDED {
        return (rows, None);
    }
    let id = format!("usage.all.{key}");
    let all = mine.open.contains(&id);
    let words = if all { "Show fewer".into() } else { format!("Show all {rows}") };
    let press = { let id = id.clone(); move |s: &mut App| flip(s, &id) };
    let button = words_button(cx, id, words, Tone::Quiet, true, press).expanded(all).mr(-10.0);
    (if all { rows } else { FOLDED }, Some(button))
}

fn flip(s: &mut App, key: &str) {
    let open = &mut s.screens.admin.usage.open;
    if !open.remove(key) {
        open.insert(key.into());
    }
}

pub fn draw(p: &Paper, wide: f32, label: &str, heads: &[Head], rows: Vec<Row>) -> El {
    let t = p.t;
    let close = wide <= CLOSE;
    let open: Vec<bool> = rows.iter().map(|r| p.mine.open.contains(&r.key)).collect();
    let shown = || rows.iter().zip(&open).flat_map(|(r, open)| {
        std::iter::once(r).chain(r.under.iter().filter(|_| *open))
    });
    let long = |words: &str, font: TextStyle| rune::text::measure(words, &[], font, None).0;
    let xs = tnum(theme::xs());
    let widths: Vec<f32> = heads.iter().enumerate().map(|(i, h)| {
        let cells = shown().filter_map(|r| r.cells.get(i)).map(|c| {
            let part = c.part.as_deref().filter(|part| !close && !part.is_empty());
            let line = long(&c.words, c.font()) + part.map_or(0.0, |part| long(part, xs) + 8.0);
            line.max(c.under.as_deref().map_or(0.0, |under| long(under, xs)))
        });
        cells.fold(long(h.label, xs), f32::max).ceil()
    }).collect();
    let apart = |h: &Head| match (h.apart, close) {
        (true, false) => 32.0,
        (true, true) => 24.0,
        (false, false) => 20.0,
        (false, true) => 12.0,
    };
    let place = |i: usize| {
        row().w(widths[i]).ml(apart(&heads[i])).items_baseline().justify_end()
    };
    let line = || row().w_full().role("row").items_center();
    let names = || row().grow(1.0).min_w(0.0);

    let top = line().pt(12.0).pb(4.0).child(names()).children(heads.iter().enumerate().map(|(i, h)| {
        let words = text(h.label).font(xs).color(t.quiet).nowrap();
        place(i).role("columnheader").label(h.label).child(words).help(h.hint)
    }));
    // Where the figures leave a name no room to be read, it stands over them.
    let figures: f32 = widths.iter().zip(heads).map(|(w, h)| w + apart(h)).sum();
    let above = wide - figures < NAMED;
    let one = |r: Row, open: Option<bool>, inner: bool| {
        let quiet = r.quiet || inner;
        let name = match open {
            None => r.head,
            Some(open) => {
                let id = r.key.clone();
                let turn = if open { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT };
                row()
                    .key(r.key.clone())
                    .role("button")
                    .label(r.name.clone())
                    .focusable(true)
                    .expanded(open)
                    .focus_ring(2.0, 2.0, t.focus)
                    .radius(4.0)
                    .items_center()
                    .gap(4.0)
                    .min_w(0.0)
                    .on_press(move |s: &mut App| flip(s, &id))
                    .child(r.head)
                    .child(icon(turn, 14.0, t.quiet))
            }
        };
        let cells = r.cells.into_iter().enumerate().map(|(i, c)| {
            let color = if quiet { t.quiet } else { t.text };
            let font = c.font();
            let part = c.part.filter(|part| !close && !part.is_empty());
            let part = part.map(|part| text(part).font(xs).color(t.quiet).nowrap());
            let words = text(c.words).font(font.lh(20.0)).color(color).nowrap();
            let first = row().items_baseline().gap(8.0).children(part).child(words);
            let under = c.under.map(|u| text(u).font(xs).color(t.quiet).nowrap());
            let out = place(i).role("cell").child(col().items_end().child(first).children(under));
            match c.hint {
                Some(hint) => out.help(hint),
                None => out,
            }
        });
        let name = names().child(name);
        let (high, air) = if inner { (32.0, 5.0) } else { (44.0, 8.0) };
        let name = if inner { name.pl(16.0) } else { name };
        let out = if above {
            let figures = row().w_full().items_center().justify_end().children(cells);
            col().w_full().role("row").gap(4.0).child(name.w_full()).child(figures)
        } else {
            line().child(name).children(cells)
        };
        let out = out.key(format!("{label}/{}", r.key)).label(r.name).min_h(high).py(air);
        let Some(ink) = r.lights else { return out };
        out.on_hover_change(move |s: &mut App, on: bool, _: &mut Tx| {
            let lit = &mut s.screens.admin.usage.lit;
            if on {
                *lit = Some(ink);
            } else if *lit == Some(ink) {
                *lit = None;
            }
        })
    };
    let mut out = col().w_full().role("table").label(label.to_string()).child(top);
    out = out.child(el().w_full().h(1.0).fill(t.hairline));
    for (r, open) in rows.into_iter().zip(open) {
        let mut r = r;
        let under = std::mem::take(&mut r.under);
        let opens = (!under.is_empty()).then_some(open);
        out = out.child(one(r, opens, false));
        if open {
            out = out.children(under.into_iter().map(|r| one(r, None, true)));
        }
    }
    out
}
