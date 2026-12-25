//! The period's stacked charts: what merged by route, the train's stages, the person's minutes. One drawing for the
//! three, and the same room on both sides, so that a day lines up down the page.

use rune::{Color, El, LineCap, Shape, col, el, row, text};

use super::model::{self, Column, ESTIMATED, ROUTES, SOURCES, STAGES};
use super::page::Page;
use super::parts::{Line, Paper, Reads, Tick, quiet, reads, tick, title, xs};
use crate::screens::blocks::plot::{self, Axis, Bars, Plot, Slots};
use crate::screens::time::format::{ms, plural};
use crate::theme::Theme;

pub const MERGED: &str = "factory.merged";
pub const STAGED: &str = "factory.stages";
pub const MINUTES: &str = "factory.minutes";

pub const PLOT_H: f32 = 160.0;
pub const TOP: f32 = 8.0;
pub const BOTTOM: f32 = 20.0;
pub const LEFT: f32 = 52.0;
const MOST: f32 = 24.0;
const GAP: f32 = 2.0;

/// Room for names beside the plot; on a narrow page only for the last day's.
pub fn gutter(wide: f32) -> f32 {
    if wide >= 560.0 { 132.0 } else { 24.0 }
}

pub fn ink(t: &Theme, i: usize) -> Color {
    [t.series_1, t.series_2, t.series_3, t.series_4, t.series_5][i.min(4)]
}

/// "0", then times.
pub fn time(v: f64) -> String {
    if v == 0.0 { "0".into() } else { ms(v as i64) }
}

fn series(chart: &str) -> Vec<String> {
    let own = |s: &str| s.to_string();
    match chart {
        MERGED => ROUTES.iter().map(|(name, _)| own(name)).collect(),
        STAGED => STAGES.iter().map(|(name, _)| own(name)).collect(),
        _ => {
            let name = |(i, s): (usize, &&str)| format!("{s}{}", estimated(i));
            SOURCES.iter().enumerate().map(name).collect()
        }
    }
}

fn estimated(source: usize) -> &'static str {
    if source == ESTIMATED {
        " (estimated)"
    } else {
        ""
    }
}

fn values(chart: &str, c: &Column) -> Vec<f64> {
    match chart {
        MERGED => c.merged.iter().map(|n| f64::from(*n)).collect(),
        STAGED => (0..STAGES.len())
            .map(|i| c.stage(i).unwrap_or(0.0))
            .collect(),
        _ => c.human.iter().map(|(ms, _)| *ms as f64).collect(),
    }
}

fn total(chart: &str, c: &Column) -> f64 {
    values(chart, c).iter().sum()
}

/// A column's card.
pub fn said(t: &Theme, page: &Page, chart: &str, i: usize) -> (String, Vec<Line>) {
    let Some(c) = page.columns.get(i) else {
        return Default::default();
    };
    let was = page.before.as_ref().and_then(|b| b.get(i));
    let part = |i: usize, words: String| Line {
        ink: Some(ink(t, i)),
        ..Line::plain(words)
    };
    let mut lines = Vec::new();
    let label = &c.label;
    match chart {
        MERGED => {
            let parts = c.merged.iter().zip(ROUTES).enumerate();
            lines.extend(
                parts
                    .filter(|(_, (n, _))| **n > 0)
                    .map(|(i, (n, (name, _)))| part(i, format!("{n} {}", low(name)))),
            );
            let numbers = model::numbers(page.merged(i));
            if !numbers.is_empty() {
                lines.push(Line::quiet(numbers));
            }
            lines.extend(was.map(|was| {
                Line::quiet(format!("{} the period before ({})", was.total(), was.label))
            }));
            lines.extend(
                c.skipped
                    .iter()
                    .map(|(why, n)| Line::quiet(model::skipped(why, *n))),
            );
            if c.total() == 0 {
                return (format!("{label}: nothing merged"), lines);
            }
            let each = if page.weekly { "week" } else { "day" };
            lines.push(Line::quiet(format!("Click to list that {each}’s merges")));
            (format!("{label}: {} merged", c.total()), lines)
        }
        STAGED => {
            let Some(train) = c.pipeline.as_ref().filter(|p| p.n > 0) else {
                return (
                    format!("{label}: nothing merged through the merge train"),
                    lines,
                );
            };
            for (i, v) in values(chart, c).into_iter().enumerate() {
                if v > 0.0 {
                    lines.push(part(i, format!("{} {}", ms(v.round() as i64), STAGES[i].1)));
                }
            }
            let back = &train.sent_back;
            if back.conflicts + back.red > 0 {
                lines.push(Line::quiet(format!(
                    "Sent back: {} for conflicts, {} for failed CI",
                    plural(back.conflicts, "PR"),
                    back.red
                )));
            }
            if let Some(was) = was.filter(|w| w.pipeline.as_ref().is_some_and(|p| p.n > 0)) {
                let took = ms(total(chart, was).round() as i64);
                lines.push(Line::quiet(format!(
                    "{took} the period before ({})",
                    was.label
                )));
            }
            let took = ms(total(chart, c).round() as i64);
            (
                format!("{label}: {took} per PR, over {}", plural(train.n, "PR")),
                lines,
            )
        }
        _ => {
            for (i, (took, acts)) in c.human.iter().enumerate() {
                if *took > 0 {
                    let words = format!(
                        "{} {}{}, {}",
                        ms(*took),
                        low(SOURCES[i]),
                        estimated(i),
                        plural(*acts, "act")
                    );
                    lines.push(part(i, words));
                }
            }
            lines.extend(was.map(|was| {
                let took = ms(was.minutes());
                Line::quiet(format!("≈ {took} the period before ({})", was.label))
            }));
            let all = c.minutes();
            let seen = if all > 0 {
                format!("≈ {}", ms(all))
            } else {
                "nothing seen".into()
            };
            (format!("{label}: {seen}"), lines)
        }
    }
}

/// Its first letter small, the names in it as they are.
fn low(name: &str) -> String {
    let mut c = name.chars();
    c.next()
        .map(|first| first.to_lowercase().chain(c).collect())
        .unwrap_or_default()
}

pub fn view(p: &Paper, chart: &'static str) -> El {
    let (t, page) = (p.t, p.page);
    let each = if page.weekly { "week" } else { "day" };
    let (name, note) = match chart {
        MERGED => (format!("Merged per {each}, by route"), None),
        STAGED => ("Time in the merge train per PR, by stage".into(), None),
        _ => {
            let repos = &page.data.coverage.repos;
            let blind = !repos.is_empty() && repos.iter().all(|r| r.host == "git");
            let more = if blind {
                " No repo here is on a host whose reviews fleetd can read, so reviews can’t be counted."
            } else {
                ""
            };
            let words = "From what fleetd sees: chat, approvals, reviews, the app. Your editor and thinking time aren’t \
                         in it.";
            (
                format!("Your minutes per {each}, by source"),
                Some(quiet(t, format!("{words}{more}"))),
            )
        }
    };
    let names = series(chart);
    let mut marks: Vec<El> = names
        .iter()
        .enumerate()
        .map(|(i, name)| key(t, el().size(10.0, 10.0).radius(2.0).fill(ink(t, i)), name))
        .collect();
    if page.before.is_some() {
        marks.push(key(
            t,
            el().size(10.0, 2.0).fill(t.text),
            "The period before",
        ));
    }
    col()
        .w_full()
        .gap(8.0)
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(title(t, name.clone()))
                .children(note)
                .child(legend(marks)),
        )
        .child(body(p, chart, name))
}

pub fn legend(marks: Vec<El>) -> El {
    let marks = marks.into_iter().map(|mark| mark.pr(16.0));
    row().w_full().flex_wrap().gap(0.0).children(marks)
}

pub fn key(t: &Theme, mark: El, name: &str) -> El {
    row()
        .items_center()
        .gap(6.0)
        .child(mark)
        .child(quiet(t, name).nowrap())
}

fn body(p: &Paper, chart: &'static str, name: String) -> El {
    let (t, page) = (p.t, p.page);
    let n = page.columns.len();
    let long = (p.wide - LEFT - gutter(p.wide)).max(0.0);
    let slots = Slots::columns(LEFT, long, n);
    let step = slots.step();
    let foot = TOP + PLOT_H;
    let rows: Vec<Vec<f64>> = page.columns.iter().map(|c| values(chart, c)).collect();
    let was: Vec<f64> = page
        .before
        .iter()
        .flatten()
        .take(n)
        .map(|c| total(chart, c))
        .collect();
    let totals: Vec<f64> = rows.iter().map(|r| r.iter().sum()).collect();
    let most = totals.iter().chain(&was).fold(0f64, |m, v| m.max(*v));
    let ticks = if chart == MERGED {
        model::nice(most, 1.0)
    } else {
        model::minutes(most)
    };
    let plot = Plot {
        x: LEFT,
        y: TOP,
        w: long,
        h: PLOT_H,
    };
    let axis = Axis::up(plot, ticks);
    let over = p.s.over.filter(|o| o.chart == chart).map(|o| o.at);
    let picked = p.s.picked.filter(|_| chart == MERGED);

    let mut shape = Shape::new();
    for (i, ink) in [(picked, t.selected), (over, t.hover)] {
        if let Some(i) = i.filter(|i| *i < n) {
            shape = shape.rect([slots.start(i), TOP, step, PLOT_H], ink);
        }
    }
    for v in &axis.ticks {
        let ink = if *v == 0.0 { t.border } else { t.hairline };
        shape = shape.rect([LEFT, axis.at(*v).round() - 0.5, long, 1.0], ink);
    }
    let parts: Vec<Vec<Option<f64>>> = (0..rows.first().map_or(0, Vec::len))
        .map(|k| rows.iter().map(|r| Some(r[k])).collect())
        .collect();
    let parts: Vec<&[Option<f64>]> = parts.iter().map(Vec::as_slice).collect();
    let look = Bars {
        most: MOST,
        air: GAP,
        gap: GAP,
        round: 4.0,
        stacked: true,
        sideways: false,
    };
    let bars = plot::bars(&parts, slots, &axis, &look);
    for b in &bars {
        shape = shape.rounded_rect_corners(b.rect, b.corners, ink(t, b.series));
    }
    let half = MOST.min(step - GAP).max(2.0) / 2.0 + 1.0;
    for (i, was) in was.iter().enumerate().filter(|(_, v)| **v > 0.0) {
        let (x, y) = (slots.at(i), axis.at(*was));
        shape = shape.line([x - half, y], [x + half, y], 2.0, LineCap::Round, t.text);
    }

    let mut body = el().w(p.wide).h(foot + BOTTOM).shape(shape);
    for v in &axis.ticks {
        let words = if chart == MERGED {
            v.to_string()
        } else {
            time(*v)
        };
        body = body.child(tick(t, words, Tick::Before(LEFT - 6.0), axis.at(*v)));
    }
    for i in slots.labelled(60.0, false) {
        let first = page.columns[i].label.split(" to ").next().unwrap_or("");
        // Under a thin first column the words would begin left of the plot.
        let at = if i == 0 && step < 60.0 {
            Tick::From(LEFT)
        } else {
            Tick::Over(slots.at(i))
        };
        body = body.child(tick(t, first.into(), at, foot + 11.0));
    }
    // The routes' names beside their parts of the last column that has any.
    let last = totals
        .iter()
        .rposition(|v| *v > 0.0)
        .filter(|_| chart == MERGED && gutter(p.wide) > 24.0);
    if let Some(last) = last {
        let ends: Vec<_> = bars.iter().filter(|b| b.i == last).collect();
        let wanted: Vec<f32> = ends.iter().map(|b| b.rect[1] + b.rect[3] / 2.0).collect();
        for (b, y) in ends.iter().zip(plot::apart(&wanted, 14.0, TOP + 4.0)) {
            let name = text(ROUTES[b.series].1).font(xs()).color(t.text).nowrap();
            let x = LEFT + long + 8.0;
            body = body.child(row().inert().absolute(x, y - 8.5).child(name));
        }
    }
    let spoken = over.map(|i| {
        let (name, lines) = said(t, page, chart, i);
        std::iter::once(name)
            .chain(lines.into_iter().map(|l| l.words))
            .collect::<Vec<_>>()
            .join(". ")
    });
    let how = Reads {
        key: chart,
        n,
        label: spoken.unwrap_or(format!("{name}. Arrow keys go through them.")),
        picks: chart == MERGED,
    };
    reads(
        body,
        t,
        p.s.aimed(chart),
        how,
        move |x, y| {
            ((LEFT..LEFT + long).contains(&x) && (TOP..foot).contains(&y))
                .then(|| slots.under(x))
                .flatten()
        },
        move |i| [slots.at(i) + half, TOP],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_starts_small_and_keeps_its_own_names() {
        assert_eq!(low("Pushed straight"), "pushed straight");
        assert_eq!(low("Merged outside fleetd"), "merged outside fleetd");
        assert_eq!((time(0.0), time(120_000.0)), ("0".into(), "2m".into()));
    }
}
