//! A chart in a message: lines, areas and bars with the values under the pointer said over them.

use link::model::ChartKind;
use rune::{Color, El, LineCap, PointerEvent, Shape, TextStyle, col, el, row, text};

use super::Look;
use crate::State;
use crate::theme::{self, Theme};

type Series = [(String, Vec<Option<f64>>)];

pub struct Chart<'a> {
    pub kind: ChartKind,
    pub unit: &'a str,
    pub x: &'a [String],
    pub series: &'a Series,
    pub stacked: bool,
}

const TALL: f32 = 200.0;
const TOP: f32 = 8.0;
const FOOT: f32 = 24.0;

fn color(t: &Theme, i: usize) -> Color {
    [t.series_1, t.series_2, t.series_3, t.series_4, t.series_5][i % 5]
}

fn small() -> TextStyle {
    TextStyle::new(12.0, 400.0).lh(16.0).features("'tnum' 1")
}

/// 1,240 · 12.4k · 3.1M, with no more places than say something.
fn number(v: f64) -> String {
    let (v, end) = match v.abs() {
        a if a >= 1e9 => (v / 1e9, "B"),
        a if a >= 1e6 => (v / 1e6, "M"),
        a if a >= 1e4 => (v / 1e3, "k"),
        _ => (v, ""),
    };
    let places = if v.abs() >= 100.0 || v.fract().abs() < 0.005 { 0 } else { 1 };
    let said = format!("{v:.places$}");
    let said = if places == 0 { said } else { said.trim_end_matches(".0").into() };
    // 1240 → 1,240: only a number under 10,000 has four digits here.
    let said = match said.len() - usize::from(v < 0.0) {
        4 if places == 0 => format!("{},{}", &said[..said.len() - 3], &said[said.len() - 3..]),
        _ => said,
    };
    match said.strip_prefix('-') {
        Some(rest) => format!("−{rest}{end}"),
        None => format!("{said}{end}"),
    }
}

fn unit(v: f64, unit: &str) -> String {
    match unit {
        "" => number(v),
        "$" | "€" | "£" => format!("{unit}{}", number(v)),
        "%" => format!("{}%", number(v)),
        _ => format!("{} {unit}", number(v)),
    }
}

/// Round steps that hold every value, zero among them.
fn ticks(lo: f64, hi: f64) -> Vec<f64> {
    let (lo, hi) = (lo.min(0.0), if hi > lo { hi } else { lo + 1.0 });
    let raw = (hi - lo) / 3.0;
    let ten = 10f64.powf(raw.log10().floor());
    let step = [1.0, 2.0, 2.5, 5.0, 10.0]
        .map(|k| k * ten)
        .into_iter()
        .find(|s| *s >= raw)
        .unwrap_or(raw);
    let from = (lo / step).floor() as i64;
    let to = (hi / step).ceil() as i64;
    (from..=to).map(|i| i as f64 * step).collect()
}

/// Where each value ends once those under it are counted: (from, to).
fn spans(c: &Chart) -> Vec<Vec<Option<(f64, f64)>>> {
    let mut base = vec![(0.0, 0.0); c.x.len()];
    let one = |(_, values): &(String, Vec<Option<f64>>)| {
        let of = |(i, base): (usize, &mut (f64, f64))| {
            let v = values.get(i).copied().flatten().filter(|v| v.is_finite())?;
            if !c.stacked {
                return Some((0.0, v));
            }
            let side = if v < 0.0 { &mut base.0 } else { &mut base.1 };
            let from = *side;
            *side += v;
            Some((from, *side))
        };
        base.iter_mut().enumerate().map(of).collect()
    };
    c.series.iter().map(one).collect()
}

pub fn draw(c: &Chart, id: &str, l: &Look, wide: f32, over: Option<usize>) -> El {
    let t = l.t;
    let n = c.x.len();
    let bars = c.kind == ChartKind::Bar;
    let spans = spans(c);
    let all = spans.iter().flatten().flatten();
    let (lo, hi) = all.fold((0f64, 0f64), |(lo, hi), (_, v)| (lo.min(*v), hi.max(*v)));
    let ticks = ticks(lo, hi);
    let (lo, hi) = (ticks[0], ticks[ticks.len() - 1]);
    let names: Vec<String> = ticks.iter().map(|v| number(*v)).collect();
    let longest = names.iter().map(|n| n.chars().count()).max().unwrap_or(1);
    let left = longest as f32 * 7.0 + 10.0;
    let plot = (wide - left - 6.0).max(1.0);
    let foot = TALL - FOOT;
    let y = move |v: f64| foot - ((v - lo) / (hi - lo)) as f32 * (foot - TOP);
    let band = plot / n.max(1) as f32;
    let at = move |i: usize| match (bars, n) {
        (true, _) | (_, 1) => left + band * (i as f32 + 0.5),
        _ => left + plot * i as f32 / (n - 1) as f32,
    };
    let mut shape = Shape::new();
    for v in &ticks {
        let ink = if *v == 0.0 { t.border } else { t.hairline };
        shape = shape.rect([left, y(*v).round(), plot, 1.0], ink);
    }
    if let Some(i) = over.filter(|_| !bars) {
        shape = shape.rect([at(i).round(), TOP, 1.0, foot - TOP], t.border);
    }
    let count = c.series.len().max(1) as f32;
    for (k, line) in spans.iter().enumerate() {
        let ink = color(t, k);
        if bars {
            let group = (band * 0.68).min(if c.stacked { 40.0 } else { 32.0 * count });
            let each = if c.stacked { group } else { group / count };
            for (i, span) in line.iter().enumerate() {
                let Some((a, b)) = span else { continue };
                let x = at(i) - group / 2.0 + if c.stacked { 0.0 } else { each * k as f32 };
                let (top, end) = (y(a.max(*b)), y(a.min(*b)));
                let round = if c.stacked { 1.0 } else { 3f32.min(each / 3.0) };
                let ink = if over.is_some_and(|o| o != i) { ink.alpha(0.45) } else { ink };
                let gap = if c.stacked { 0.0 } else { 1.0 };
                let tall = (end - top).max(1.0);
                let corners = if *b >= *a { [round, round, 0.0, 0.0] } else { [0.0, 0.0, round, round] };
                shape = shape.rounded_rect_corners([x + gap, top, each - 2.0 * gap, tall], corners, ink);
            }
            continue;
        }
        // A missing value breaks the line.
        for run in line.iter().enumerate().collect::<Vec<_>>().split(|(_, v)| v.is_none()) {
            let points: Vec<[f32; 2]> = run
                .iter()
                .filter_map(|(i, v)| v.map(|(_, v)| [at(*i), y(v)]))
                .collect();
            if c.kind == ChartKind::Area && points.len() > 1 {
                let under = run.iter().rev().filter_map(|(i, v)| v.map(|(b, _)| [at(*i), y(b)]));
                let area: Vec<_> = points.iter().copied().chain(under).collect();
                shape = shape.fill(area, ink.alpha(0.16));
            }
            if let [one] = points[..] {
                shape = dot(shape, one, ink, 3.0);
            } else {
                shape = shape.stroke(points, 2.0, ink);
            }
        }
        if let Some((_, v)) = over.and_then(|i| line.get(i).copied().flatten())
            && let Some(i) = over
        {
            shape = dot(shape, [at(i), y(v)], t.raised, 5.0);
            shape = dot(shape, [at(i), y(v)], ink, 3.5);
        }
    }
    let mut body = el().w(wide).h(TALL).shape(shape);
    for (v, name) in ticks.iter().zip(names) {
        body = body.child(
            row().absolute(0.0, y(*v) - 8.0).w(left - 8.0).justify_end().child(
                text(name).font(small()).color(t.quiet).nowrap(),
            ),
        );
    }
    // As many labels under it as stand apart.
    let most = c.x.iter().map(|x| x.chars().count()).max().unwrap_or(1) as f32 * 7.0 + 16.0;
    let step = ((n as f32 * most / plot).ceil() as usize).max(1);
    for (i, x) in c.x.iter().enumerate().step_by(step) {
        let x0 = (at(i) - most / 2.0).clamp(0.0, (wide - most).max(0.0));
        body = body.child(
            row().absolute(x0, foot + 7.0).w(most).justify_center().child(
                text(x.clone()).font(small()).color(t.quiet).nowrap(),
            ),
        );
    }
    let hover = format!("{id}/at");
    let leave = hover.clone();
    let body = body
        .key(hover.clone())
        .role("img")
        .label(spoken(c))
        .on_pointer_move_local(move |s: &mut State, p: PointerEvent, _: &mut rune::Tx| {
            let i = if bars || n < 2 {
                ((p.x - left) / band).floor()
            } else {
                ((p.x - left) / plot * (n - 1) as f32).round()
            };
            let i = (i.max(0.0) as usize).min(n.saturating_sub(1));
            let now = Some((hover.clone(), i));
            if s.screens.chat.reading != now {
                s.screens.chat.reading = now;
            }
        })
        .on_hover_change(move |s: &mut State, on: bool, _: &mut rune::Tx| {
            let mine = s.screens.chat.reading.as_ref().is_some_and(|(k, _)| *k == leave);
            if !on && mine {
                s.screens.chat.reading = None;
            }
        });
    // The key says the values under the pointer, or the last ones: it keeps its height, nothing moves.
    let i = over.unwrap_or(n.saturating_sub(1));
    let keys = c.series.iter().enumerate().map(|(k, (name, values))| {
        let v = values.get(i).copied().flatten();
        row()
            .items_center()
            .gap(6.0)
            .child(el().size(8.0, 8.0).radius(2.0).fill(color(t, k)))
            .child(text(name.clone()).font(theme::xs()).color(t.text).nowrap())
            .child(
                text(v.map_or("–".into(), |v| unit(v, c.unit)))
                    .font(theme::xs().features("'tnum' 1"))
                    .color(t.quiet)
                    .nowrap(),
            )
    });
    let when = text(c.x.get(i).cloned().unwrap_or_default())
        .font(theme::xs())
        .color(t.faint)
        .nowrap();
    col()
        .w_full()
        .gap(8.0)
        .child(row().w_full().flex_wrap().gap(16.0).items_center().children(keys).child(when))
        .child(body)
}

fn dot(shape: Shape, [x, y]: [f32; 2], ink: Color, r: f32) -> Shape {
    shape.line([x, y], [x + 0.01, y], 2.0 * r, LineCap::Round, ink)
}

/// Sideways bars: a name, its bar, its value. Long names have room here.
pub fn sideways(c: &Chart, l: &Look, wide: f32) -> El {
    let t = l.t;
    let most = c.series.iter().flat_map(|(_, v)| v.iter().flatten());
    let most = most.fold(0f64, |m, v| m.max(v.abs())).max(f64::MIN_POSITIVE);
    let name = (wide * 0.32).min(180.0);
    let room = (wide - name - 90.0).max(20.0);
    let mut out = col().w_full().gap(8.0).role("img").label(spoken(c));
    for (i, x) in c.x.iter().enumerate() {
        let mut bars = col().gap(2.0).grow(1.0);
        for (k, (_, values)) in c.series.iter().enumerate() {
            let v = values.get(i).copied().flatten().unwrap_or(0.0);
            let w = ((v.abs() / most) as f32 * room).max(2.0);
            bars = bars.child(
                row()
                    .items_center()
                    .gap(8.0)
                    .child(el().w(w).h(16.0).corners([0.0, 3.0, 3.0, 0.0]).fill(color(t, k)))
                    .child(text(unit(v, c.unit)).font(small()).color(t.quiet).nowrap()),
            );
        }
        let said = text(x.clone()).font(theme::sm()).color(t.text).truncate();
        out = out.child(
            row()
                .w_full()
                .items_center()
                .gap(10.0)
                .child(row().w(name).justify_end().child(said))
                .child(bars),
        );
    }
    out
}

fn spoken(c: &Chart) -> String {
    let one = |(name, values): &(String, Vec<Option<f64>>)| {
        let of = |(x, v): (&String, &Option<f64>)| v.map(|v| format!("{x} {}", unit(v, c.unit)));
        let said: Vec<_> = c.x.iter().zip(values).filter_map(of).collect();
        format!("{name}: {}", said.join(", "))
    };
    c.series.iter().map(one).collect::<Vec<_>>().join(". ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_are_round_and_hold_every_value() {
        assert_eq!(ticks(0.0, 87.0), [0.0, 50.0, 100.0]);
        assert_eq!(ticks(-3.0, 10.0), [-5.0, 0.0, 5.0, 10.0]);
        assert_eq!(ticks(0.0, 0.0), [0.0, 0.5, 1.0]);
        assert_eq!(number(12_400.0), "12.4k");
        assert_eq!(number(-3.0), "−3");
        assert_eq!(number(-1_240.0), "−1,240");
    }
}
