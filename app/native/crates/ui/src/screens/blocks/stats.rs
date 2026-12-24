//! A row of figures: what each is, how much, how it changed and whether that is good, and where it came from.

use rune::{El, LineCap, Path, Shape, TextStyle, col, el, row, text};

use super::pen::{self, Pen};
use super::spec::{Delta, Head, Tile, Way};
use crate::kit::Selects;
use crate::theme::{self, Weight};

const LEAST: f32 = 160.0;
const GAP: f32 = 12.0;
const SPARK: f32 = 28.0;

pub fn draw(p: Pen, head: &Head, tiles: &[Tile]) -> El {
    let fit = ((p.wide + GAP) / (LEAST + GAP)).floor().max(1.0) as usize;
    let across = fit.min(tiles.len()).max(1);
    let each = (p.wide - GAP * (across - 1) as f32) / across as f32;
    let rows = tiles.chunks(across).map(|tiles| row().gap(GAP).children(tiles.iter().map(|x| tile(p, x, each))));
    col().w_full().gap(GAP).children(pen::heading(p.t, head, vec![])).children(rows)
}

fn tile(p: Pen, tile: &Tile, wide: f32) -> El {
    let t = p.t;
    let foot = (tile.delta.is_some() || !tile.note.is_empty()).then(|| {
        let note = text(tile.note.clone()).font(theme::sm()).color(t.quiet).wrap();
        let note = (!tile.note.is_empty()).then(|| note.selects(t).copy_breaks(1, 1));
        row().w_full().flex_wrap().gaps(2.0, 8.0).children(tile.delta.as_ref().map(|d| delta(p, d))).children(note)
    });
    let label = text(tile.label.clone()).font(theme::sm()).color(t.quiet).wrap().max_lines(2);
    let value = TextStyle::new(24.0, 600.0).lh(30.0).tracking(-0.24);
    let value = text(tile.value.clone()).font(value).color(t.text).wrap().mt(2.0);
    let line = (tile.spark.len() > 1).then(|| el().grow(1.0).min_h(0.0)).into_iter();
    let line = line.chain((tile.spark.len() > 1).then(|| spark(p, &tile.spark, wide - 2.0 * pen::CARD)));
    pen::card(t)
        .w(wide)
        .pt(13.0)
        .gap(2.0)
        .role("group")
        .label(tile.label.clone())
        .child(label.selects(t).copy_breaks(1, 1))
        .child(value.selects(t).copy_breaks(1, 1))
        .children(foot)
        .children(line)
}

fn delta(p: Pen, d: &Delta) -> El {
    let t = p.t;
    let ink = match d.good {
        Some(true) => t.success,
        Some(false) => t.danger,
        None => t.quiet,
    };
    let bare = d.said.trim_start_matches(['+', '−']);
    let (way, said) = match d.way {
        Way::Up => ("up ", bare),
        Way::Down => ("down ", bare),
        Way::Flat => ("", d.said.as_str()),
    };
    let mood = d.good.map_or("", |g| if g { ", better" } else { ", worse" });
    let arrow = match d.way {
        Way::Up => Some([[4.0, 0.8], [7.6, 6.8], [0.4, 6.8]]),
        Way::Down => Some([[4.0, 7.2], [0.4, 1.2], [7.6, 1.2]]),
        Way::Flat => None,
    };
    let arrow = arrow.map(|[a, b, c]| {
        let path = Path::new().move_to(a).line_to(b).line_to(c).close();
        el().size(8.0, 8.0).shape(Shape::new().fill_path(&path, ink))
    });
    let words = text(said.to_string()).font(theme::sm().medium().features("'tnum' 1")).color(ink).nowrap();
    row().items_center().gap(3.0).role("text").label(format!("{way}{said}{mood}")).children(arrow).child(words)
}

/// The shape of the values from the least to the most, the latest a dot.
fn spark(p: Pen, values: &[f64], wide: f32) -> El {
    let t = p.t;
    let (lo, hi) = values.iter().fold((f64::MAX, f64::MIN), |(lo, hi), v| (lo.min(*v), hi.max(*v)));
    let y = |v: f64| if hi > lo { 2.0 + (1.0 - ((v - lo) / (hi - lo)) as f32) * (SPARK - 4.0) } else { SPARK / 2.0 };
    // Its dot's middle at the edge, the ring inside the card's padding.
    let step = wide / (values.len() - 1) as f32;
    let points: Vec<[f32; 2]> = values.iter().enumerate().map(|(i, v)| [i as f32 * step, y(*v)]).collect();
    let last = points[points.len() - 1];
    let shape = Shape::new().stroke(points, 1.5, t.faint);
    let shape = shape.line(last, [last[0] + 0.01, last[1]], 10.0, LineCap::Round, t.raised);
    let shape = shape.line(last, [last[0] + 0.01, last[1]], 6.0, LineCap::Round, t.series_1);
    el().w(wide).h(SPARK).mt(10.0).shape(shape).a11y_hidden()
}
