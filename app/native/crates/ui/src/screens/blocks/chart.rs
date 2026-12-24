//! A chart: lines, areas and bars, standing or lying. The pointer and the arrow keys read every series at one place;
//! dates offer spans of time, and the same rows are one press away as a table.

use link::model::ChartKind;
use rune::{El, Key, LineCap, Shape, TextStyle, el};

use super::format::{self, dates};
use super::pen::{self, Anchor, CARD, Pen, Said, long, put, series, tick};
use super::plot::{self, Axis, Bars, Plot, Slots};
use super::spec::{Chart, Head};
use super::table::{self, By, Cell};
use crate::State;
use crate::kit::segmented;
use crate::theme::radius;

const FOOT: f32 = 24.0;
/// From the plot to the names at its end, and between two of them.
const END: f32 = 10.0;
const PITCH: f32 = 16.0;

pub fn draw(p: Pen, head: &Head, chart: &Chart) -> El {
    let t = p.t;
    let inner = Pen { wide: (p.wide - 2.0 * CARD).max(1.0), ..p };
    let dated = dates(&chart.x);
    let spans = format::ranges(dated.as_ref());
    let view = p.s.view(p.id).cloned().unwrap_or_default();
    let span = spans.iter().find(|(name, _)| Some(name) == view.range.as_ref()).or(spans.last());
    let from = chart.x.len() - span.map_or(chart.x.len(), |(_, n)| *n).min(chart.x.len());
    let short = &dated.as_ref().map_or(&chart.x, |d| &d.short)[from..];
    let long = &dated.as_ref().map_or(&chart.x, |d| &d.long)[from..];
    let shown = Shown {
        c: chart,
        lines: chart.series.iter().map(|(_, v)| v.get(from..).unwrap_or(&[])).collect(),
        x: short,
        read: long,
        stacked: chart.stacked && chart.series.len() > 1,
        titled: !head.title.is_empty(),
    };
    let ranges = (spans.len() > 1).then(|| {
        let id = p.id.to_string();
        let options: Vec<(&str, &str)> = spans.iter().map(|(s, _)| (s.as_str(), s.as_str())).collect();
        let on = span.map_or("", |(s, _)| s.as_str());
        segmented(t, &format!("{id}/range"), "Range", &options, on, move |s, to, _| {
            let b = &mut s.screens.blocks;
            b.look(&id).range = Some(to.into());
            b.point(&id, None);
        })
    });
    let id = p.id.to_string();
    let views = [("chart", "Chart"), ("table", "Table")];
    let on = views[usize::from(view.table)].0;
    let views = segmented(t, &format!("{id}/view"), "Show as", &views, on, move |s, to, _| {
        s.screens.blocks.look(&id).table = to == "table";
    });
    let body = if view.table {
        let (columns, rows) = rows(&shown, &chart.x[from..], dated.is_some());
        vec![table::draw(inner, if shown.titled { &head.title } else { "Chart data" }, &columns, &rows, true)]
    } else {
        let names: Vec<&str> = chart.series.iter().map(|(n, _)| n.as_str()).collect();
        let plot = if chart.sideways { lying(inner, head, &shown) } else { standing(inner, head, &shown) };
        pen::legend(t, &names, chart.kind == ChartKind::Line).into_iter().chain([plot]).collect()
    };
    pen::card(t).children(pen::heading(t, head, ranges.into_iter().chain([views]).collect())).children(body)
}

/// The span of a chart in view.
struct Shown<'a> {
    c: &'a Chart,
    lines: Vec<&'a [Option<f64>]>,
    x: &'a [String],
    read: &'a [String],
    stacked: bool,
    titled: bool,
}

impl Shown<'_> {
    fn value(&self, k: usize, i: usize) -> Option<f64> {
        self.lines[k].get(i).copied().flatten()
    }

    fn total(&self, i: usize) -> f64 {
        (0..self.lines.len()).filter_map(|k| self.value(k, i)).sum()
    }

    fn full(&self, v: Option<f64>) -> String {
        v.map_or_else(|| "No data".into(), |v| format::full(v, &self.c.unit))
    }

    /// What is read at one place: the top of a stack first, then what it comes to.
    fn said(&self, i: usize) -> Vec<Said> {
        if self.lines.len() == 1 && self.titled {
            return vec![Said { name: String::new(), value: self.full(self.value(0, i)), key: None }];
        }
        let one = |(k, (name, _)): (usize, &(String, _))| Said {
            name: name.clone(),
            value: self.full(self.value(k, i)),
            key: Some(k),
        };
        let mut out: Vec<Said> = self.c.series.iter().enumerate().map(one).collect();
        if self.stacked {
            out.reverse();
            out.push(Said { name: "Total".into(), value: self.full(Some(self.total(i))), key: None });
        }
        out
    }

    fn spoken(&self, head: &Head) -> String {
        let name = match self.c.kind {
            ChartKind::Line => "line",
            ChartKind::Area => "area",
            ChartKind::Bar => "bar",
        };
        let kind = match (self.c.sideways, self.stacked) {
            (true, _) => "sideways bar".into(),
            (_, true) => format!("stacked {name}"),
            _ => name.to_string(),
        };
        let names: Vec<&str> = self.c.series.iter().map(|(n, _)| n.as_str()).collect();
        let title = if self.titled { &head.title } else { "Chart" };
        format!("{title}: {kind} chart of {}. Arrow keys read the values.", names.join(", "))
    }
}

fn rows(c: &Shown, raw: &[String], dated: bool) -> (Vec<String>, Vec<Vec<Cell>>) {
    let first = if dated { "Date" } else { "" };
    let mut columns = vec![first.to_string()];
    columns.extend(c.c.series.iter().map(|(n, _)| n.clone()));
    if c.stacked {
        columns.push("Total".into());
    }
    let cell = |v: Option<f64>| match v {
        Some(v) => Cell { said: format::full(v, &c.c.unit), by: By::Number(v) },
        None => Cell { said: String::new(), by: By::Words },
    };
    let row = |(i, x): (usize, &String)| {
        let mut out = vec![Cell { said: c.read.get(i).unwrap_or(x).clone(), by: By::Key(x.clone()) }];
        out.extend((0..c.lines.len()).map(|k| cell(c.value(k, i))));
        if c.stacked {
            out.push(cell(Some(c.total(i))));
        }
        out
    };
    (columns, raw.iter().enumerate().map(row).collect())
}

/// Labels at least `pitch` apart, in the order of what they label, as near to it as they can be inside `lo` and `hi`.
/// None if they can't all fit.
fn spread(wanted: &[f32], pitch: f32, lo: f32, hi: f32) -> Option<Vec<f32>> {
    if wanted.len() as f32 * pitch > hi - lo + pitch {
        return None;
    }
    let mut order: Vec<usize> = (0..wanted.len()).collect();
    order.sort_by(|a, b| wanted[*a].total_cmp(&wanted[*b]));
    let mut out: Vec<f32> = order.iter().map(|i| wanted[*i].clamp(lo, hi)).collect();
    for _ in 0..20 {
        let mut moved = false;
        for k in 1..out.len() {
            let push = (pitch - (out[k] - out[k - 1])) / 2.0;
            if push > 0.005 {
                out[k - 1] -= push;
                out[k] += push;
                moved = true;
            }
        }
        let over = (lo - out[0]).max(0.0) - (out[out.len() - 1] - hi).max(0.0);
        out.iter_mut().for_each(|y| *y += over);
        if !moved {
            break;
        }
    }
    let mut back = vec![0.0; wanted.len()];
    order.iter().zip(out).for_each(|(i, y)| back[*i] = y);
    Some(back)
}

struct Name {
    k: usize,
    name: String,
    value: String,
    y: f32,
    point: f32,
}

fn standing(p: Pen, head: &Head, c: &Shown) -> El {
    let (t, wide, n) = (p.t, p.wide, c.x.len());
    let unit = c.c.unit.as_str();
    let bar = c.c.kind == ChartKind::Bar;
    let tall = if wide < 420.0 { 190.0 } else { 230.0 };
    let spans = plot::spans(&c.lines, n, c.stacked);
    let ends = || spans.iter().flatten().flatten().map(|(_, v)| *v);
    let (lo, hi) = (ends().fold(f64::MAX, f64::min), ends().fold(f64::MIN, f64::max));
    let about = if tall < 200.0 { 3 } else { 4 };
    // A line far from zero is drawn from just under it: from zero it would be flat.
    let far = c.c.kind == ChartKind::Line && !c.stacked && lo > 0.0 && lo > hi * 0.55;
    let ticks = match lo <= hi {
        false => vec![0.0, 1.0],
        true if far => plot::steps(lo, hi, about),
        true => plot::ticks(lo, hi, about),
    };
    let most = ticks.iter().fold(0.0, |m: f64, v| m.max(v.abs()));
    let names: Vec<String> = ticks.iter().map(|v| format::tick(*v, unit, most)).collect();
    let apart = format::unit_apart(unit);
    let left = pen::longest(&names, tick()).max(if apart { long(unit, tick()) } else { 0.0 }).ceil() + 10.0;
    let top = if apart { 22.0 } else { 8.0 };
    let mut area = Plot { x: left, y: top, w: (wide - left - if bar { 2.0 } else { 6.0 }).max(1.0), h: tall - FOOT - top };
    let axis = Axis::up(area, ticks);

    // Up to four lines are named at their last value, in place of a look at the legend.
    let strong = TextStyle { weight: 600.0, ..tick() };
    let mut named: Vec<Name> = Vec::new();
    if !bar && c.lines.len() <= 4 {
        // Drawn from just under it, a line says what a round number would hide: 99.99%, not 100%.
        let said = |v| if far { format::full(v, unit) } else { format::short(v, unit) };
        named = (0..c.lines.len())
            .filter_map(|k| {
                let v = c.value(k, n.checked_sub(1)?)?;
                let y = axis.at(spans[k][n - 1]?.1);
                let name = if c.lines.len() == 1 { String::new() } else { c.c.series[k].0.clone() };
                Some(Name { k, name, value: said(v), y, point: y })
            })
            .collect();
        let ends = |e: &Name| long(&e.value, tick()) + if e.name.is_empty() { 0.0 } else { long(&e.name, strong) + 5.0 };
        let need = named.iter().map(ends).fold(0.0, f32::max).ceil() + END + 4.0;
        let wanted: Vec<f32> = named.iter().map(|e| e.y).collect();
        match spread(&wanted, PITCH, top + 4.0, area.foot() - 4.0) {
            Some(ys) if need <= wide * 0.35 && !named.is_empty() => {
                area.w = (wide - need - left).max(1.0);
                named.iter_mut().zip(ys).for_each(|(e, y)| e.y = y);
            }
            _ => named.clear(),
        }
    }
    let slots = if bar { Slots::columns(left, area.w, n) } else { Slots::points(left, area.w, n) };
    let over = p.s.at(p.id).map(|(i, _)| i).filter(|i| *i < n);

    let mut shape = Shape::new();
    let mut words = Vec::new();
    if apart {
        words.push(put(unit, tick(), t.faint, [0.0, top - 16.0], Anchor::Start));
    }
    for (v, name) in axis.ticks.iter().zip(names) {
        let y = axis.at(*v);
        shape = shape.rect([left, y.round(), area.w, 1.0], if *v == 0.0 { t.border } else { t.hairline });
        words.push(put(name, tick(), t.quiet, [left - 8.0, y], Anchor::End));
    }
    // As many labels as have room between them, always the last; a line's first and last stay inside.
    let every = ((pen::longest(c.x, tick()) + 14.0) / slots.step().max(1.0)).ceil().max(1.0) as usize;
    let mut clear = f32::MAX;
    for i in (0..n).rev().step_by(every) {
        let (x, half) = (slots.at(i), long(&c.x[i], tick()) / 2.0);
        let anchor = match () {
            () if !bar && x - half < left - 4.0 => Anchor::Start,
            () if !bar && x + half > wide => Anchor::End,
            () => Anchor::Middle,
        };
        // Pushed inside, the first can come to stand on the second.
        if anchor == Anchor::Start && x + 2.0 * half + 8.0 > clear {
            continue;
        }
        clear = x - half;
        words.push(put(c.x[i].clone(), tick(), t.quiet, [x, area.foot() + 12.8], anchor));
    }
    if bar {
        if let Some(i) = over {
            shape = shape.rounded_rect([slots.start(i), top, slots.step(), area.h], radius::XS, t.hover);
        }
        let k = c.lines.len();
        let most = if c.stacked { 24.0 } else { 26.0 * k as f32 - 2.0 };
        let look = Bars { most, air: slots.step() * 0.32, gap: 2.0, round: 4.0, stacked: c.stacked, sideways: false };
        for b in plot::bars(&c.lines, slots, &axis, &look) {
            shape = shape.rounded_rect_corners(b.rect, b.corners, series(t, b.series));
        }
        let said = |i: usize| c.value(0, i).map(|v| (v, format::short(v, unit)));
        let fits = |i: usize| said(i).is_none_or(|(_, s)| long(&s, tick()) <= slots.step() - 4.0);
        if k == 1 && n <= 14 && (0..n).all(fits) {
            for (i, (v, said)) in (0..n).filter_map(|i| Some((i, said(i)?))) {
                let y = axis.at(v);
                // Under a bar below zero, unless that is in the labels: then over its foot.
                let y = match () {
                    () if v >= 0.0 => y - 10.0,
                    () if y + 14.0 <= area.foot() - 3.0 => y + 10.0,
                    () => axis.at(0.0) - 10.0,
                };
                words.push(put(said, tick(), t.quiet, [slots.at(i), y], Anchor::Middle));
            }
        }
    } else {
        if let Some(i) = over {
            shape = shape.rect([slots.at(i).round(), top, 1.0, area.h], t.border);
        }
        for (k, line) in spans.iter().enumerate() {
            let ink = series(t, k);
            let upper: Vec<Option<f64>> = line.iter().map(|s| s.map(|(_, v)| v)).collect();
            let lower: Vec<Option<f64>> = line.iter().map(|s| s.map(|(v, _)| v)).collect();
            let run = |v: &[Option<f64>]| plot::runs(v, |i| slots.at(i), |v| axis.at(v));
            let runs = run(&upper);
            if c.c.kind == ChartKind::Area {
                for (up, down) in runs.iter().zip(run(&lower)).filter(|(up, _)| up.len() > 1) {
                    let edge: Vec<[f32; 2]> = up.iter().copied().chain(down.into_iter().rev()).collect();
                    shape = shape.fill(edge, ink.alpha(if c.stacked { 0.2 } else { 0.1 }));
                }
            }
            for run in runs {
                shape = match run[..] {
                    [[x, y]] => shape.line([x, y], [x + 0.01, y], 4.0, LineCap::Round, ink),
                    _ => shape.stroke(run, 2.0, ink),
                };
            }
        }
        for (k, line) in spans.iter().enumerate() {
            let i = over.unwrap_or(n.saturating_sub(1));
            if let Some(Some((_, v))) = line.get(i) {
                shape = pen::dot(shape, [slots.at(i), axis.at(*v)], 4.0, series(t, k), t.raised);
            }
        }
    }
    for e in named {
        let x = area.right() + END;
        if (e.y - e.point).abs() > 3.0 {
            shape = shape.line([area.right() + 5.0, e.point], [x - 2.0, e.y], 1.0, LineCap::Butt, t.hairline);
        }
        let after = if e.name.is_empty() { 0.0 } else { long(&e.name, strong) + 5.0 };
        if !e.name.is_empty() {
            words.push(put(e.name, strong, t.text, [x, e.y], Anchor::Start).key(format!("end{}", e.k)));
        }
        words.push(put(e.value, tick(), t.quiet, [x + after, e.y], Anchor::Start));
    }
    let tip = over.map(|i| {
        let at = pen::beside(slots.at(i), wide, top);
        pen::readout(p, &c.read[i], &c.said(i), c.c.kind != ChartKind::Line, at)
    });
    let plot = Plotted { tall, said: c.spoken(head), first: (n.saturating_sub(1), 0), rows: n, columns: 1 };
    let pick = move |x: f32, _| slots.under(x).map(|i| (i, 0));
    plotted(p, plot, [Key::Left, Key::Right], pick).shape(shape).children(words).children(tip.into_iter().flatten())
}

/// Bars lying down: the names at the left, each value at its bar's end, no axis.
fn lying(p: Pen, head: &Head, c: &Shown) -> El {
    let (t, wide, n, k) = (p.t, p.wide, c.x.len(), c.lines.len());
    let unit = c.c.unit.as_str();
    let spans = plot::spans(&c.lines, n, c.stacked);
    let ends = || spans.iter().flatten().flatten().map(|(_, v)| *v);
    let (lo, hi) = (ends().fold(0.0, f64::min), ends().fold(0.0, f64::max));
    let name = TextStyle::new(13.0, 400.0).lh(18.0);
    let names = pen::longest(c.x, name).min(wide * 0.34);
    let tips: Vec<(usize, usize, f64)> = match c.stacked {
        true => (0..n).map(|i| (i, 0, c.total(i))).collect(),
        false => (0..n).flat_map(|i| (0..k).filter_map(move |k| Some((i, k, c.value(k, i)?)))).collect(),
    };
    let said = |v: f64| format::short(v, unit);
    let room = tips.iter().map(|(.., v)| long(&said(*v), tick())).fold(0.0, f32::max);
    let one = c.stacked || k == 1;
    let each = if one { 18.0 } else { (40.0 / k as f32).clamp(8.0, 14.0) };
    let group = if one { each } else { k as f32 * (each + 2.0) - 2.0 };
    let pitch = group + 14.0;
    let tall = pitch * n as f32;
    let x0 = names.ceil() + 14.0;
    let below = if lo < 0.0 { room + 8.0 } else { 0.0 };
    let x1 = (wide - room - 10.0).max(x0 + 40.0);
    let area = Plot { x: x0 + below, y: 0.0, w: (x1 - x0 - below).max(1.0), h: tall };
    let axis = Axis::along(area, vec![lo, if hi > lo { hi } else { lo + 1.0 }]);
    let slots = Slots::columns(0.0, tall, n);
    let over = p.s.at(p.id).map(|(i, _)| i).filter(|i| *i < n);
    let mut shape = Shape::new();
    if let Some(i) = over {
        shape = shape.rounded_rect([0.0, slots.start(i) + 1.0, wide, pitch - 2.0], radius::XS, t.hover);
    }
    shape = shape.rect([axis.at(0.0).round(), 2.0, 1.0, tall - 4.0], t.border);
    let look = Bars { most: group, air: 0.0, gap: 2.0, round: 4.0, stacked: c.stacked, sideways: true };
    for b in plot::bars(&c.lines, slots, &axis, &look) {
        shape = shape.rounded_rect_corners(b.rect, b.corners, series(t, b.series));
    }
    let names = c.x.iter().enumerate().map(|(i, x)| {
        put(pen::fit(x, names + 0.5, name), name, t.text, [x0 - 10.0, slots.at(i)], Anchor::End)
    });
    let tips = tips.iter().map(|(i, k, v)| {
        let y = slots.at(*i) + if one { 0.0 } else { (each - group) / 2.0 + *k as f32 * (each + 2.0) };
        let (x, anchor) = if *v < 0.0 { (axis.at(*v) - 6.0, Anchor::End) } else { (axis.at(*v) + 6.0, Anchor::Start) };
        put(said(*v), tick(), t.quiet, [x, y], anchor)
    });
    let words: Vec<El> = names.chain(tips).collect();
    let tip = over.map(|i| {
        let lines = c.said(i);
        let under = i < n / 2 || n < 3;
        let y = if under { slots.start(i + 1) } else { slots.start(i) - pen::tall(&c.read[i], &lines) };
        pen::readout(p, &c.read[i], &lines, true, (x0, y, false))
    });
    let plot = Plotted { tall, said: c.spoken(head), first: (0, 0), rows: n, columns: 1 };
    let pick = move |_, y: f32| (y >= 0.0 && y < tall).then(|| slots.under(y)).flatten().map(|i| (i, 0));
    plotted(p, plot, [Key::Up, Key::Down], pick).shape(shape).children(words).children(tip.into_iter().flatten())
}

pub struct Plotted {
    pub tall: f32,
    pub said: String,
    /// What the keyboard reads first.
    pub first: (usize, usize),
    pub rows: usize,
    pub columns: usize,
}

/// A drawing that says its values: under the pointer, and from the keyboard once it has focus. `by` steps through the
/// rows; more than one column takes the keys across.
pub fn plotted(p: Pen, plot: Plotted, by: [Key; 2], pick: impl Fn(f32, f32) -> Option<(usize, usize)> + 'static) -> El {
    let Plotted { tall, said, first, rows, columns } = plot;
    let id = p.id.to_string();
    let (moved, left, focused, typed) = (id.clone(), id.clone(), id.clone(), id.clone());
    let step = move |now: Option<(usize, usize)>, key: &Key| -> Option<Option<(usize, usize)>> {
        let (r, c) = now.unwrap_or(first);
        let on = |v: usize, up: bool, n: usize| match (now, up) {
            (None, _) => v,
            (_, true) => (v + 1).min(n.saturating_sub(1)),
            _ => v.saturating_sub(1),
        };
        Some(match key {
            Key::Escape if now.is_none() => return None,
            Key::Escape => None,
            Key::Left if columns > 1 => Some((r, on(c, false, columns))),
            Key::Right if columns > 1 => Some((r, on(c, true, columns))),
            Key::Home if columns > 1 => Some((r, 0)),
            Key::End if columns > 1 => Some((r, columns - 1)),
            Key::Home => Some((0, 0)),
            Key::End => Some((rows.saturating_sub(1), 0)),
            k if *k == by[0] => Some((on(r, false, rows), c)),
            k if *k == by[1] => Some((on(r, true, rows), c)),
            _ => return None,
        })
    };
    el().key(format!("{id}/plot"))
        .w(p.wide)
        .h(tall)
        .radius(radius::SM)
        .role("figure")
        .label(said)
        .focusable(true)
        .focus_ring(2.0, 4.0, p.t.focus)
        .on_pointer_move_local(move |s: &mut State, e, _| {
            let at = pick(e.x, e.y);
            s.screens.blocks.point(&moved, at);
        })
        .on_hover_change(move |s: &mut State, on, _| {
            if !on {
                s.screens.blocks.point(&left, None);
            }
        })
        .on_focus_change(move |s: &mut State, on, _| {
            let at = s.screens.blocks.at(&focused).or(Some(first));
            s.screens.blocks.point(&focused, if on { at } else { None });
        })
        .on_key(move |s: &mut State, e, _| match step(s.screens.blocks.at(&typed), &e.key) {
            Some(at) => {
                s.screens.blocks.point(&typed, at);
                true
            }
            None => false,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_beside_a_chart_keep_apart_and_inside() {
        assert_eq!(spread(&[50.0, 20.0], 16.0, 0.0, 100.0), Some(vec![50.0, 20.0]));
        let near = spread(&[50.0, 52.0, 51.0], 16.0, 0.0, 100.0).unwrap();
        assert!(near[0] < near[2] && near[2] < near[1] && near[1] - near[2] >= 15.9);
        let foot = spread(&[99.0, 100.0], 16.0, 0.0, 100.0).unwrap();
        assert!(foot[1] <= 100.01 && foot[1] - foot[0] >= 15.9);
        assert_eq!(spread(&[1.0; 5], 16.0, 0.0, 60.0), None);
    }
}
