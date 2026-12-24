//! Usage's one chart: a column a day (a week past a month) on one axis from 0, its series stacked or side by side. The
//! pointer and the arrow keys read a column at a time, on a card that is a small table.

use rune::{Align, Color, El, Key, KeyEvent, PointerEvent, Shape, Side, Tx, col, el, row, text};

use super::model::Column;
use super::{Mine, Paper, tnum};
use crate::State as App;
use crate::screens::factory::plot::{self, Axis, Bars, Plot, Slots};
use crate::theme::{self, Theme, Weight, radius};

pub const TOP: f32 = 8.0;
const BOTTOM: f32 = 22.0;
/// Room for a day's name under the plot.
const NAMED: f32 = 64.0;
/// Of what isn't pointed at, while something is.
const BACK: f32 = 0.18;

/// The column pointed at, and where in the chart's own box.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Over {
    pub chart: &'static str,
    pub i: usize,
    pub at: [f32; 2],
}

/// A line of a column's card.
pub struct Line {
    pub ink: Option<Color>,
    pub name: String,
    pub figures: Vec<String>,
    pub strong: bool,
}

pub fn line(ink: Option<Color>, name: impl Into<String>, figure: String) -> Line {
    let (name, figures) = (name.into(), vec![figure]);
    Line { ink, name, figures, strong: false }
}

pub struct Series {
    pub ink: Color,
    /// It steps back for another that is pointed at.
    pub back: bool,
    pub values: Vec<f64>,
}

/// The lines of a column's card.
pub type Says<'a> = Box<dyn Fn(&Column) -> Vec<Line> + 'a>;

pub struct Chart<'a> {
    pub key: &'static str,
    pub label: String,
    pub series: Vec<Series>,
    pub stacked: bool,
    pub high: f32,
    /// A bar's widest.
    pub most: f32,
    pub ticks: Box<dyn Fn(f64) -> Vec<f64> + 'a>,
    pub tick: Box<dyn Fn(f64) -> String + 'a>,
    /// Over the card's figures, when a line has more than one.
    pub heads: &'static [&'static str],
    pub card: Says<'a>,
}

pub fn draw(p: &Paper, wide: f32, c: Chart) -> El {
    let t = p.t;
    let columns = &p.seen.columns;
    let n = columns.len();
    let of = |s: &Series, i: usize| s.values.get(i).copied().unwrap_or(0.0);
    let height = |i: usize| match c.stacked {
        true => c.series.iter().map(|s| of(s, i)).sum(),
        false => c.series.iter().map(|s| of(s, i)).fold(0.0, f64::max),
    };
    let most = (0..n).map(height).fold(0.0, f64::max);
    let ticks = if most > 0.0 { (c.ticks)(most) } else { vec![0.0] };
    let words: Vec<String> = ticks.iter().map(|v| (c.tick)(*v)).collect();
    let longest = words.iter().map(|w| w.chars().count()).max().unwrap_or(0);
    let left = (longest as f32 * 8.0 + 8.0).max(28.0);
    let long = (wide - left).max(0.0);
    let (slots, foot) = (Slots::columns(left, long, n), TOP + c.high);
    let step = slots.step();
    let axis = Axis::up(Plot { x: left, y: TOP, w: long, h: c.high }, ticks);
    let over = p.mine.over.filter(|o| o.chart == c.key && o.i < n);

    let mut shape = Shape::new();
    if let Some(o) = over {
        shape = shape.rect([slots.start(o.i), TOP, step, c.high], t.hover);
    }
    for v in &axis.ticks {
        let ink = if *v == 0.0 { t.border } else { t.hairline };
        shape = shape.rect([left, axis.at(*v).round() - 0.5, long, 1.0], ink);
    }
    let values: Vec<Vec<Option<f64>>> =
        c.series.iter().map(|s| s.values.iter().map(|v| Some(*v)).collect()).collect();
    let values: Vec<&[Option<f64>]> = values.iter().map(Vec::as_slice).collect();
    let beside = if c.stacked { 1 } else { c.series.len() } as f32;
    let look = Bars {
        most: c.most * beside + 2.0 * (beside - 1.0),
        air: (step * 0.28).max(2.0),
        gap: 2.0,
        round: 4.0,
        stacked: c.stacked,
        sideways: false,
    };
    for b in plot::bars(&values, slots, &axis, &look) {
        let s = &c.series[b.series];
        let ink = if s.back { s.ink.alpha(BACK) } else { s.ink };
        shape = shape.rounded_rect_corners(b.rect, b.corners, ink);
    }

    let mut body = el().w(wide).h(foot + BOTTOM).shape(shape);
    let said = |words: String| text(words).font(tnum(theme::xs())).color(t.quiet).nowrap();
    for (v, words) in axis.ticks.iter().zip(words) {
        let place = row().inert().absolute(0.0, axis.at(*v) - 8.5).w(left - 8.0).justify_end();
        body = body.child(place.child(said(words)));
    }
    let every = ((NAMED / step.max(1.0)).ceil() as usize).max(1);
    for (i, column) in columns.iter().enumerate() {
        // Counted from the last, which is the one that says "today".
        if (n - 1 - i).is_multiple_of(every) && slots.at(i) - left >= NAMED / 2.0 - 8.0 {
            let first = column.label.split(" to ").next().unwrap_or_default();
            let x = slots.at(i).min(wide - 21.0);
            let place = row().inert().absolute(x - 60.0, foot + 3.0).w(120.0).justify_center();
            body = body.child(place.child(said(first.into())));
        }
    }
    if most == 0.0 {
        let place = row().inert().absolute(left, TOP + c.high / 2.0 - 12.0).w(long).justify_center();
        body = body.child(place.child(said("Nothing in this period".into())));
    }

    let label = match over.and_then(|o| columns.get(o.i)) {
        Some(column) => {
            let (name, lines) = (&column.label, (c.card)(column));
            let lines = lines.iter().map(|l| format!("{} {}", l.name, l.figures.join(", ")));
            format!("{name}. {}", lines.collect::<Vec<_>>().join(". "))
        }
        None => c.label,
    };
    reads(body, t, c.key, n, label, foot + BOTTOM, slots)
}

/// The card beside the pointer, over everything else on the page.
pub fn card(p: &Paper, over: Over, c: &Chart) -> Option<El> {
    let column = p.seen.columns.get(over.i)?;
    let place = p.cx.layout(over.chart)?;
    Some(card_of(p.t, place, over.at, &column.label, c.heads, (c.card)(column)))
}

/// The pointer and the arrow keys go through its columns.
fn reads(
    body: El,
    t: &'static Theme,
    key: &'static str,
    n: usize,
    label: String,
    high: f32,
    slots: Slots,
) -> El {
    let point = move |s: &mut App, over: Option<Over>| point(&mut s.screens.admin.usage, key, over);
    let gone = move |s: &mut App, on: bool, _: &mut Tx| {
        if !on {
            point(s, None);
        }
    };
    let edge = slots.from + slots.long;
    body.key(key)
        .role("group")
        .label(label)
        .focusable(true)
        .focus_ring(2.0, 2.0, t.focus)
        .radius(radius::XS)
        .on_pointer_move_local(move |s: &mut App, e: PointerEvent, _: &mut Tx| {
            let inside = (slots.from..edge).contains(&e.x) && (TOP..high).contains(&e.y);
            let i = inside.then(|| slots.under(e.x)).flatten();
            point(s, i.map(|i| Over { chart: key, i, at: [e.x, e.y] }));
        })
        .on_hover_change(gone)
        .on_focus_change(gone)
        .on_key(move |s: &mut App, e: &KeyEvent, _: &mut Tx| {
            let from = s.screens.admin.usage.over.filter(|o| o.chart == key).map(|o| o.i);
            let last = n.saturating_sub(1);
            let to = match e.key {
                Key::Escape if from.is_some() => {
                    point(s, None);
                    return true;
                }
                Key::Left => from.map_or(last, |i| i.saturating_sub(1)),
                Key::Right => from.map_or(0, |i| (i + 1).min(last)),
                Key::Home => 0,
                Key::End => last,
                _ => return false,
            };
            if n > 0 {
                let at = [slots.start(to) + slots.step(), TOP];
                point(s, Some(Over { chart: key, i: to, at }));
            }
            n > 0
        })
}

/// One chart's pointer leaving doesn't take the card another one has by now.
fn point(mine: &mut Mine, chart: &str, over: Option<Over>) {
    if over.is_some() || mine.over.is_some_and(|o| o.chart == chart) {
        mine.over = over;
    }
}

fn card_of(
    t: &'static Theme,
    [x, y, ..]: [f32; 4],
    at: [f32; 2],
    name: &str,
    heads: &[&str],
    lines: Vec<Line>,
) -> El {
    let xs = tnum(theme::xs());
    let cell = |end: bool| {
        let out = row().h(24.0).gap(8.0).items_center();
        if end { out.justify_end() } else { out }
    };
    let top = |end: bool| cell(end).h(26.0).pb(1.0);
    let names = lines.iter().map(|l| {
        let font = if l.strong { xs.strong() } else { xs };
        cell(false)
            .children(l.ink.map(dot))
            .child(text(l.name.clone()).font(font).color(t.text).nowrap())
    });
    let title = text(name.to_string()).font(theme::md().strong()).color(t.text).nowrap();
    let count = lines.iter().map(|l| l.figures.len()).max().unwrap_or(0);
    let columns = (0..count).map(|k| {
        let head = heads.get(k).map(|h| text(h.to_string()).font(xs).color(t.quiet).nowrap());
        let figures = lines.iter().map(|l| {
            let font = if l.strong { xs.strong() } else { xs };
            let figure = l.figures.get(k).cloned().unwrap_or_default();
            cell(true).child(text(figure).font(font).color(t.text).nowrap())
        });
        col().child(top(true).children(head)).children(figures)
    });
    let card = row()
        .key("usage.card")
        .role("status")
        .gap(20.0)
        .py(8.0)
        .px(12.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .inert()
        .child(col().child(top(false).child(title)).children(names))
        .children(columns);
    let place = [x + at[0], y + at[1] + 16.0, 0.0, 0.0];
    t.menu_lift(card).anchored_rect(place, Side::Right, Align::Start, 14.0)
}

/// A model's mark, or a series'.
pub fn dot(ink: Color) -> El {
    el().size(9.0, 9.0).radius(2.0).fill(ink)
}

/// The names of a chart's series beside its title.
pub fn keys(t: &Theme, all: &[(&str, Color)]) -> El {
    let one = |(name, ink): &(&str, Color)| {
        let name = text(name.to_string()).font(theme::xs()).color(t.quiet).nowrap();
        row().items_center().gap(6.0).child(dot(*ink)).child(name)
    };
    row().gap(16.0).children(all.iter().map(one))
}
