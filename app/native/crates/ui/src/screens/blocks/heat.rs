//! A grid of values, each a step of one blue; the pointer and the arrow keys read a cell.

use rune::{Color, El, Key, Shape, TextStyle, el, row, text};

use super::chart::{Plotted, plotted};
use super::format;
use super::pen::{self, Anchor, CARD, Pen, Said, long, put, tick};
use super::spec::{Heat, Head};

const GAP: f32 = 2.0;
const HEAD: f32 = 22.0;

/// From little to much.
const LIGHT: [u32; 8] = [0xe3effd, 0xb6d5f8, 0x84b9f3, 0x519ced, 0x2a78d6, 0x1b64be, 0x0f4a96, 0x0e3d7e];
const DARK: [u32; 8] = [0x16304f, 0x0f4a96, 0x1b64be, 0x2a78d6, 0x519ced, 0x84b9f3, 0xb6d5f8, 0xdcebfd];

fn parts(c: u32) -> [f32; 3] {
    [16, 8, 0].map(|s| (c >> s & 0xff) as f32)
}

/// The colour at `v` of the way from little to much.
fn shade(dark: bool, v: f32) -> [f32; 3] {
    let steps = if dark { DARK } else { LIGHT };
    let at = v.clamp(0.0, 1.0) * 7.0;
    let i = (at as usize).min(6);
    let (a, b) = (parts(steps[i]), parts(steps[i + 1]));
    [0, 1, 2].map(|k| (a[k] + (b[k] - a[k]) * (at - i as f32)).round())
}

fn color(c: [f32; 3]) -> Color {
    let [r, g, b] = c.map(|v| v as u32);
    Color::srgb(r << 16 | g << 8 | b)
}

/// What can be read on it.
fn on(c: [f32; 3]) -> Color {
    let [r, g, b] = c.map(|v| {
        let v = v / 255.0;
        if v <= 0.03928 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
    });
    Color::srgb(if 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.36 { 0x0b0d10 } else { 0xffffff })
}

pub fn draw(p: Pen, head: &Head, h: &Heat) -> El {
    let t = p.t;
    let wide = (p.wide - 2.0 * CARD).max(1.0);
    let (nr, nc) = (h.rows.len(), h.columns.len());
    let all = || h.values.iter().flatten().flatten().copied();
    let (lo, hi) = all().fold((f64::MAX, f64::MIN), |(lo, hi), v| (lo.min(v), hi.max(v)));
    let part = |v: f64| if hi > lo { ((v - lo) / (hi - lo)) as f32 } else { 0.6 };
    let name = TextStyle::new(13.0, 400.0).lh(18.0);
    let names = pen::longest(&h.rows, name).min(wide * 0.3);
    let left = names.ceil() + 12.0;
    let w = ((wide - left) / nc.max(1) as f32).max(6.0);
    let tall = (w * 0.62).clamp(20.0, 32.0).round();
    let every = ((pen::longest(&h.columns, tick()) + 10.0) / w).ceil().max(1.0) as usize;
    let inside = tall >= 22.0 && all().all(|v| long(&format::short(v, &h.unit), tick()) <= w - GAP - 8.0);
    let at = p.s.at(p.id).filter(|(r, c)| *r < nr && *c < nc);
    let spot = |r: usize, c: usize| [left + c as f32 * w, HEAD + r as f32 * tall];
    let mut shape = Shape::new();
    let mut words = Vec::new();
    for (c, said) in h.columns.iter().enumerate() {
        // From the last, as many as have room; the first unless it would run into the next.
        let from_last = (nc - 1 - c).is_multiple_of(every);
        let clear = c == 0 && long(said, tick()) + 10.0 <= ((nc - 1) % every) as f32 * w + (w - GAP) / 2.0 - long_half(h, every);
        if !from_last && !clear {
            continue;
        }
        let mid = spot(0, c)[0] + (w - GAP) / 2.0;
        let start = every > 1 && c == 0;
        let (x, anchor) = if start { (spot(0, c)[0], Anchor::Start) } else { (mid, Anchor::Middle) };
        let said = if every > 1 { said.clone() } else { pen::fit(said, w - 2.0, tick()) };
        words.push(put(said, tick(), t.quiet, [x, HEAD - 12.0], anchor));
    }
    for (r, said) in h.rows.iter().enumerate() {
        let mid = spot(r, 0)[1] + (tall - GAP) / 2.0;
        words.push(put(pen::fit(said, names + 0.5, name), name, t.text, [0.0, mid], Anchor::Start));
        for c in 0..nc {
            let [x, y] = spot(r, c);
            let v = h.values.get(r).and_then(|v| v.get(c)).copied().flatten();
            let ink = v.map(|v| shade(t.dark, part(v)));
            shape = shape.rounded_rect([x, y, w - GAP, tall - GAP], 3.0, ink.map_or(t.text.alpha(0.05), color));
            if let (true, Some(v), Some(ink)) = (inside, v, ink) {
                words.push(put(format::short(v, &h.unit), tick(), on(ink), [x + (w - GAP) / 2.0, mid], Anchor::Middle));
            }
        }
    }
    let ring = at.map(|(r, c)| {
        let [x, y] = spot(r, c);
        el().absolute(x - 1.5, y - 1.5).size(w - GAP + 3.0, tall - GAP + 3.0).radius(4.5).border(1.5, t.text).inert()
    });
    let tip = at.map(|(r, c)| {
        let v = h.values.get(r).and_then(|v| v.get(c)).copied().flatten();
        let value = v.map_or_else(|| "No data".into(), |v| format::full(v, &h.unit));
        let line = [Said { name: String::new(), value, key: None }];
        let [x, y] = spot(r + 1, c + 1);
        pen::readout(p, &format!("{} · {}", h.rows[r], h.columns[c]), &line, true, pen::beside(x, wide, y + 4.0))
    });
    let end = |said: &String, v: f64| if said.is_empty() { format::short(v, &h.unit) } else { said.clone() };
    let (low, high) = (end(&h.low, lo), end(&h.high, hi));
    let title = if head.title.is_empty() { "Heatmap" } else { &head.title };
    let said = format!("{title}: {nr} rows by {nc} columns, from {low} to {high}. Arrow keys read the cells.");
    let plot = Plotted { tall: HEAD + nr as f32 * tall, said, first: (0, 0), rows: nr, columns: nc };
    let pick = move |x: f32, y: f32| {
        let (c, r) = ((x - left) / w, (y - HEAD) / tall);
        (c >= 0.0 && r >= 0.0 && (c as usize) < nc && (r as usize) < nr).then_some((r as usize, c as usize))
    };
    let small = |s: String| text(s).font(tick()).color(t.quiet).nowrap();
    let steps = [0, 1, 2, 3, 4, 5, 6, 7].map(|i| (i as f32 / 7.0, color(parts(if t.dark { DARK } else { LIGHT }[i]))));
    let bar = el().size(120.0, 8.0).radius(2.0).linear_gradient(std::f32::consts::FRAC_PI_2, steps);
    let scale = row().items_center().gap(8.0).label(format!("Scale from {low} to {high}"));
    let inner = Pen { wide, ..p };
    pen::card(t)
        .children(pen::heading(t, head, vec![]))
        .child(plotted(inner, plot, [Key::Up, Key::Down], pick).shape(shape).children(words).children(ring).children(tip.into_iter().flatten()))
        .child(scale.child(small(low)).child(bar).child(small(high)))
}

/// Half of the label that stands next to the first column's.
fn long_half(h: &Heat, every: usize) -> f32 {
    let next = (h.columns.len() - 1) % every;
    if next == 0 { 0.0 } else { long(&h.columns[next], tick()) / 2.0 }
}
