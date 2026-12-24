//! From order to merge, day by day: the middle and the slow end over how many merged. One press target for each day or
//! week, across both plots.

use link::calls::factory::Figures;
use rune::{Cursor, El, Key, KeyEvent, PointerEvent, Shape, Tx, col, el, row, text};

use super::parts::{Figure, Line, Paper, Tick, dot, head, linkish, quiet, say, summary, tick, xs};
use super::plot::{self, Axis, Plot, Slots};
use super::requests::took;
use super::trend::{self, Times};
use super::{Dialog, Over};
use crate::State as App;
use crate::screens::time::format::{day_label, ms, stamp_year, year};
use crate::theme::radius;

pub const KEY: &str = "factory.lead";
const LEFT: f32 = 58.0;
const RIGHT: f32 = 38.0;
const TOP: f32 = 12.0;
const TALL: f32 = 156.0;
const BARS: f32 = 44.0;

/// "2.4", "3", "<0.1".
fn rate(n: f64) -> String {
    if n > 0.0 && n < 0.05 {
        return "<0.1".into();
    }
    let said = format!("{n:.1}");
    said.strip_suffix(".0").map(str::to_string).unwrap_or(said)
}

pub fn before(data: &Figures) -> Option<String> {
    let was = data.compare.as_ref()?;
    if data.tiles.merged.was_per_day.is_none() {
        return Some("Not enough history to compare the previous period.".into());
    }
    let lead = &data.tiles.to_merged;
    let merged: u32 = was
        .days
        .iter()
        .map(|d| d.merged.train + d.merged.by_hand + d.merged.outside + d.merged.direct)
        .sum();
    let mut out = vec![
        format!(
            "Previous period: {} to {}",
            stamp_year(was.since.0),
            stamp_year(was.until.0)
        ),
        format!("{} median", took(lead.was_median)),
    ];
    out.extend(lead.was_p90.map(|p| format!("{} p90", ms(p))));
    out.extend(lead.was_n.map(|n| format!("{n} timed")));
    out.push(format!("{merged} merged"));
    Some(out.join(" · "))
}

fn top(p: &Paper) -> Vec<El> {
    let t = p.t;
    let data = &p.page.data;
    let (lead, merged) = (&data.tiles.to_merged, &data.tiles.merged);
    let small = (1..10).contains(&lead.n);
    let mut about = format!("{} of {} recorded changes timed", lead.n, merged.n);
    if small {
        about.push_str(" · Small sample");
    } else if lead.was_n.is_some_and(|n| (1..10).contains(&n)) {
        about.push_str(" · Small prior sample");
    }
    let dashes = Shape::new()
        .rect([0.0, 0.0, 4.0, 2.0], t.quiet)
        .rect([8.0, 0.0, 4.0, 2.0], t.quiet)
        .rect([16.0, 0.0, 4.0, 2.0], t.quiet);
    let slow = match lead.p90 {
        _ if small => "Slowest timed change",
        None => "No timed changes",
        Some(_) => "90% merged within this time",
    };
    let was = merged
        .was_per_day
        .map(|was| format!(" · {} before", rate(was)))
        .unwrap_or_default();
    let figures = [
        Figure {
            mark: Some(el().size(20.0, 3.0).fill(t.series_1)),
            name: "Median",
            value: took(lead.median),
            big: true,
            note: trend::direction(lead),
        },
        Figure {
            mark: Some(el().size(20.0, 2.0).shape(dashes)),
            name: "Slow end · p90",
            value: took(lead.p90),
            big: false,
            note: slow.into(),
        },
        Figure {
            mark: Some(el().size(12.0, 10.0).radius(2.0).fill(t.control_border)),
            name: "Merged",
            value: merged.n.to_string(),
            big: false,
            note: format!("{} per day{was}", rate(merged.per_day)),
        },
    ];
    let mut out = vec![
        head(
            p,
            "factory.lead.about",
            "Order to merge",
            about,
            Dialog::Lead,
        ),
        summary(p, figures),
    ];
    out.extend(before(data).map(|words| quiet(t, words)));
    out
}

/// Where everything of the chart sits.
struct Geometry {
    slots: Slots,
    axis: Axis,
    timed: bool,
    foot: f32,
}

fn geometry(p: &Paper) -> Geometry {
    let page = p.page;
    let lead = &page.data.tiles.to_merged;
    let slots = Slots::columns(LEFT, (p.wide - LEFT - RIGHT).max(0.0), page.columns.len());
    let slowest = page
        .trend
        .iter()
        .flatten()
        .filter_map(|t| t.p90)
        .max()
        .unwrap_or(0);
    let (ticks, root) = trend::time_ticks(slowest as f64, lead.median.unwrap_or(0) as f64);
    let timed = page.trend.is_some() && lead.n > 0;
    let base = if timed { TOP + TALL } else { 0.0 };
    let plot = Plot {
        x: LEFT,
        y: TOP,
        w: slots.long,
        h: TALL,
    };
    let axis = Axis {
        root,
        ..Axis::up(plot, ticks)
    };
    Geometry {
        slots,
        axis,
        timed,
        foot: base + BARS + 34.0,
    }
}

fn draw(p: &Paper, g: &Geometry, picked: Option<usize>, over: Option<usize>) -> Shape {
    let (t, page, slots) = (p.t, p.page, &g.slots);
    let (step, foot) = (slots.step(), g.foot);
    let mut shape = Shape::new();
    for (i, _) in page.cut.iter().enumerate().filter(|(_, cut)| **cut) {
        let (x, w) = (slots.start(i), step);
        shape = shape.rect([x, 0.0, w, foot], t.inset);
        let edge = [[x, 0.0], [x + w, 0.0], [x + w, foot], [x, foot], [x, 0.0]];
        for dash in plot::dashes(&edge, 3.0, 4.0) {
            shape = shape.stroke(dash, 1.0, t.border);
        }
    }
    for i in 0..slots.n {
        if picked == Some(i) || over == Some(i) {
            let ink = if picked == Some(i) {
                t.selected
            } else {
                t.hover
            };
            shape = shape.rect([slots.start(i), 0.0, step, foot], ink);
        }
    }
    if g.timed {
        for v in &g.axis.ticks {
            shape = shape.rect([LEFT, g.axis.at(*v).round(), slots.long, 1.0], t.hairline);
        }
    }
    let peak = page
        .columns
        .iter()
        .map(|c| c.total())
        .max()
        .unwrap_or(0)
        .max(1) as f32;
    let wide = (step * 0.6).min(24.0);
    for (i, c) in page.columns.iter().enumerate() {
        let tall = c.total() as f32 * BARS / peak;
        let ink = if picked == Some(i) {
            t.series_1
        } else {
            t.control_border
        };
        if tall > 0.0 {
            shape = shape.rounded_rect(
                [slots.at(i) - wide / 2.0, foot - tall, wide, tall],
                2f32.min(tall / 2.0),
                ink,
            );
        }
    }
    let Some(trend) = page.trend.as_deref().filter(|_| g.timed) else {
        return shape;
    };
    let y = |v: f64| g.axis.at(v);
    // One change isn't a trend, nor a column that isn't whole, and under ten the slow end is only the slowest: they get
    // their mark, but no line goes through them.
    let joined = |of: fn(&Times) -> Option<i64>, least: u32| -> Vec<Option<f64>> {
        let one = |(i, t): (usize, &Times)| {
            of(t)
                .filter(|_| t.n >= least && !page.cut[i])
                .map(|v| v as f64)
        };
        trend.iter().enumerate().map(one).collect()
    };
    for run in plot::runs(&joined(|t| t.p90, 10), |i| slots.at(i), y) {
        for dash in plot::dashes(&run, 5.0, 4.0) {
            shape = shape.stroke(dash, 1.5, t.quiet);
        }
    }
    let strong = |i: usize| picked == Some(i) || over == Some(i);
    for (i, b) in trend.iter().enumerate() {
        let Some(p90) = b.p90 else { continue };
        let (x, y) = (slots.at(i), y(p90 as f64));
        if b.n >= 10 {
            let r = if strong(i) { 4.5 } else { 3.0 };
            shape = dot(
                dot(shape, [x, y], r + 0.75, t.quiet),
                [x, y],
                r - 0.75,
                t.bg,
            );
        } else if b.p90 != b.median {
            let half = (step * 0.35).min(if strong(i) { 7.0 } else { 4.0 });
            shape = shape.rect([x - half, y - 0.75, 2.0 * half, 1.5], t.quiet);
        }
    }
    for run in plot::runs(&joined(|t| t.median, 2), |i| slots.at(i), y) {
        if run.len() > 1 {
            shape = shape.stroke(run, 2.5, t.series_1);
        }
    }
    for (i, b) in trend.iter().enumerate() {
        let Some(median) = b.median else { continue };
        let at = [slots.at(i), y(median as f64)];
        let r = if strong(i) { 4.5 } else { 3.0 };
        shape = dot(dot(shape, at, r + 0.5, t.bg), at, r - 0.5, t.series_1);
    }
    shape
}

fn times(b: &Times) -> String {
    if b.n == 0 {
        return "No recorded order times".into();
    }
    format!(
        "{} median · {} p90{}",
        took(b.median),
        took(b.p90),
        if b.n < 10 { " (max)" } else { "" }
    )
}

/// A column's card: its days, how many merged, its times, and those of the same days before.
pub fn said(p: &super::page::Page, i: usize) -> (String, Vec<Line>) {
    let Some(c) = p.columns.get(i) else {
        return Default::default();
    };
    let cut = if p.cut[i] { " (partial)" } else { "" };
    let mut lines = Vec::new();
    if let Some(b) = p.trend.as_ref().and_then(|t| t.get(i)) {
        let opened = if b.from_opened > 0 {
            format!(" · {} from order opening", b.from_opened)
        } else {
            String::new()
        };
        lines.extend([format!("{} timed{opened}", b.n), times(b)]);
    }
    if let (Some(b), Some(was)) = (p.prior.as_ref().and_then(|t| t.get(i)), &p.data.compare) {
        let days = if b.from == b.to {
            day_label(b.from)
        } else {
            format!("{} to {}", day_label(b.from), day_label(b.to))
        };
        let short = p.weekly && was.days.len() < 7 * (i + 1);
        let cut = trend::bounds(b.from, b.to, was.since.0, was.until.0).2 || short;
        lines.push(format!(
            "Previous · {days}{} · {} timed",
            if cut { " (partial)" } else { "" },
            b.n
        ));
        lines.push(times(b));
    }
    (
        format!("{}{cut} · {} merged", c.label, c.total()),
        lines.into_iter().map(Line::plain).collect(),
    )
}

pub fn view(p: &Paper) -> El {
    let (t, page) = (p.t, p.page);
    let g = geometry(p);
    let picked = p.s.picked;
    let over = p.s.over.as_ref().filter(|o| o.chart == KEY).map(|o| o.at);
    let n = page.columns.len();
    let (slots, foot, high) = (g.slots, g.foot, g.foot + 26.0);
    let mut body = el().w(p.wide).h(high).shape(draw(p, &g, picked, over));
    if g.timed {
        for v in &g.axis.ticks {
            body = body.child(tick(
                t,
                ms(*v as i64),
                Tick::Before(LEFT - 10.0),
                g.axis.at(*v),
            ));
        }
    }
    let peak = page
        .columns
        .iter()
        .map(|c| c.total())
        .max()
        .unwrap_or(0)
        .max(1);
    body = body
        .child(tick(
            t,
            peak.to_string(),
            Tick::Before(LEFT - 10.0),
            foot - BARS,
        ))
        .child(tick(t, "0".into(), Tick::Before(LEFT - 10.0), foot - 4.5));
    let years = page
        .columns
        .first()
        .zip(page.columns.last())
        .is_some_and(|(a, b)| year(a.from) != year(b.to));
    for i in slots.labelled(76.0, true) {
        let from = page.columns[i].from;
        let year = if years {
            format!(" ’{:02}", year(from) % 100)
        } else {
            String::new()
        };
        body = body.child(tick(
            t,
            format!("{}{year}", day_label(from)),
            Tick::Over(slots.at(i)),
            foot + 15.5,
        ));
    }
    let point = move |i: usize| Over {
        chart: KEY,
        at: i,
        x: slots.at(i),
        y: TOP - 16.0,
    };
    let hovering = move |x: f32, y: f32| {
        (x >= LEFT && x < LEFT + slots.long && y < foot)
            .then(|| slots.under(x))
            .flatten()
    };
    let spoken = over.or(picked).map(|i| {
        let (name, lines) = said(page, i);
        std::iter::once(name)
            .chain(lines.into_iter().map(|l| l.words))
            .collect::<Vec<_>>()
            .join(". ")
    });
    let each = if page.weekly { "week" } else { "day" };
    let body = body
        .key(KEY)
        .role("group")
        .label(spoken.unwrap_or_else(|| {
            format!("Order to merge by {each}. Arrow keys go through them, Enter lists one.")
        }))
        .focusable(true)
        .focus_ring(2.0, 2.0, t.focus)
        .radius(radius::XS)
        .cursor(if over.is_some() {
            Cursor::Pointer
        } else {
            Cursor::Default
        })
        .on_pointer_move_local(move |s: &mut App, e: PointerEvent, _: &mut Tx| {
            s.screens.factory.point(KEY, hovering(e.x, e.y).map(point));
        })
        .on_hover_change(|s: &mut App, on: bool, _: &mut Tx| {
            if !on {
                s.screens.factory.point(KEY, None);
            }
        })
        .on_focus_change(|s: &mut App, on: bool, _: &mut Tx| {
            if !on {
                s.screens.factory.point(KEY, None);
            }
        })
        .on_press(|s: &mut App, tx: &mut Tx| {
            let over = s
                .screens
                .factory
                .over
                .as_ref()
                .filter(|o| o.chart == KEY)
                .map(|o| o.at);
            if let Some(i) = over {
                super::pick(s, i, tx);
            }
        })
        .on_key(move |s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            let at = s
                .screens
                .factory
                .over
                .as_ref()
                .filter(|o| o.chart == KEY)
                .map(|o| o.at);
            let from = at.or(s.screens.factory.picked);
            let to = match e.key {
                Key::Escape if at.is_some() || s.screens.factory.picked.is_some() => {
                    s.screens.factory.point(KEY, None);
                    if let Some(i) = s.screens.factory.picked {
                        super::pick(s, i, tx);
                    }
                    return true;
                }
                Key::Left => from.map_or(n.saturating_sub(1), |i| i.saturating_sub(1)),
                Key::Right => from.map_or(0, |i| (i + 1).min(n.saturating_sub(1))),
                Key::Home => 0,
                Key::End => n.saturating_sub(1),
                _ => return false,
            };
            s.screens.factory.point(KEY, Some(point(to)));
            true
        });

    let mut out = col().w_full().gap(12.0).children(top(p));
    if !g.timed {
        out = out.child(say(
            t,
            if page.data.tiles.to_merged.n == 0 {
                "No changes with a recorded order time. Showing merge volume only."
            } else {
                "This workspace only returned the latest merges. Choose a shorter range to see the time trend."
            },
        ).color(t.quiet));
    }
    out.child(body).child(note(p, g.axis.root && g.timed, each))
}

fn note(p: &Paper, root: bool, each: &str) -> El {
    let (t, page) = (p.t, p.page);
    let scale = if root {
        " · Square-root time scale"
    } else {
        ""
    };
    let line = row().w_full().flex_wrap().items_center().gap(8.0);
    if let Some(i) = p.s.picked {
        let mut words = page.columns[i].label.clone();
        if page.cut[i] {
            words.push_str(" (partial)");
        }
        if let Some(b) = page.trend.as_ref().and_then(|t| t.get(i)) {
            words.push_str(&format!(" · {} · {} timed", times(b), b.n));
        }
        return line
            .child(text(words + scale).font(xs()).color(t.text).wrap())
            .child(linkish(
                t,
                "factory.lead.clear",
                "Clear selection",
                move |s: &mut App, tx: &mut Tx| super::pick(s, i, tx),
            ));
    }
    let cut = page.columns.iter().zip(&page.cut).filter(|(_, cut)| **cut);
    let cut: Vec<&str> = cut.map(|(c, _)| c.label.as_str()).collect();
    let mut words = format!("Select a {each} to inspect merges");
    if !cut.is_empty() {
        words.push_str(&format!(" · Partial: {}", cut.join(", ")));
    }
    words.push_str(scale);
    if page.trend.iter().flatten().any(|b| (1..10).contains(&b.n)) {
        words.push_str(" · Under 10 changes, p90 marks the slowest.");
    }
    line.child(quiet(t, words))
}

/// How the times are counted, for the dialog.
pub fn about(page: &super::page::Page) -> Vec<String> {
    let (tiles, to) = (&page.data.tiles, &page.data.tiles.to_merged);
    let mut out = vec![format!(
        "Of {} timed changes made by fleetd, {} start when the lead opened the order rather than when it was requested. \
         {} other changes are excluded from timing, including {} without an order.",
        to.n,
        to.from_opened,
        tiles.merged.n.saturating_sub(to.n),
        to.no_order
    )];
    if let Some(was) = to.was_from_opened.filter(|_| page.before.is_some()) {
        out.push(format!(
            "In the previous period, {was} were timed from order opening."
        ));
    }
    let each = if page.weekly {
        "week (seven days from the start of the range)"
    } else {
        "day"
    };
    out.push(format!(
        "Grouped by local merge {each}. Gaps mean no recorded time. Shading marks partial intervals. Partial intervals \
         and single observations stand alone. The median is the middle time. The 90th percentile (p90) is the slowest \
         time when fewer than ten changes were timed."
    ));
    out.push(
        "Merged includes every route, even direct pushes. The daily rate counts partial days by elapsed time, with a \
         minimum of one hour. Comparisons use the preceding period."
            .into(),
    );
    if let Some(open) = to.pr_open {
        out.push(format!(
            "Across all routes, the median from PR opening to merge was {}.",
            ms(open)
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rate_has_one_place_at_most() {
        assert_eq!(
            ["0", "<0.1", "0.1", "2", "2.4"].map(String::from),
            [0.0, 0.04, 0.05, 2.0, 2.44].map(rate)
        );
    }
}
