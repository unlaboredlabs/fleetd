//! CI time per change: a dot for each one the train ran CI on, each day's median through them, and the slowest jobs.

use std::rc::Rc;

use link::calls::factory::{Figures, Job, Merge};
use rune::{El, LineCap, Shape, Tx, col, el, row, text};

use super::columns::{BOTTOM, LEFT, PLOT_H, TOP, gutter, key, legend, time};
use super::model;
use super::page::Page;
use super::parts::{Line, Paper, Reads, Tick, Tone, dot, quiet, reads, tick, title, xs};
use crate::State as App;
use crate::kit;
use crate::screens::blocks::plot::{self, Axis, Plot, Slots};
use crate::screens::time::format::{Unit, day_label, delta, ms, parse_day, plural};

pub const KEY: &str = "factory.ci";
/// How near a dot the pointer has to be.
const REACH: f32 = 24.0;
const JOBS: usize = 5;

/// One way of measuring CI, ready to draw: how long a run took, or what its jobs took together.
pub struct Ci {
    /// By time: the merge's place in the answer, how far into the range in days, and its ms.
    dots: Vec<(usize, f32, f64)>,
    /// Each day's, none on a day without CI.
    days: Vec<Option<f64>>,
    median: Option<i64>,
    ticks: Vec<f64>,
}

fn took(m: &Merge, runner: bool) -> Option<i64> {
    let p = m.pipeline.as_ref()?;
    if runner { p.runner } else { p.wall }
}

/// How far up the axis goes: past all but the slowest fiftieth, so that one stuck run doesn't flatten the rest.
fn far(mut values: Vec<f64>, also: impl Iterator<Item = f64>) -> f64 {
    values.sort_by(f64::total_cmp);
    let at = (values.len() * 98).div_ceil(100).saturating_sub(1);
    also.fold(values.get(at).copied().unwrap_or(0.0), f64::max)
}

impl Ci {
    pub fn of(data: &Figures, runner: bool) -> Option<Ci> {
        let tile = &data.tiles.pipeline.as_ref().filter(|p| p.ci.n > 0)?.ci;
        let first = parse_day(&data.days.first()?.day)?;
        let n = data.days.len();
        let mut dots: Vec<(usize, f32, f64)> = data
            .merges
            .iter()
            .enumerate()
            .filter_map(|(i, m)| {
                let along = model::along(m.merged_at.0, first, n);
                Some((i, along, took(m, runner)? as f64))
            })
            .collect();
        dots.sort_by(|a, b| a.1.total_cmp(&b.1));
        let day = |d: &link::calls::factory::Day| {
            let p = d.pipeline.as_ref()?;
            Some(if runner { p.runner_median } else { p.ci_median }? as f64)
        };
        let days: Vec<Option<f64>> = data.days.iter().map(day).collect();
        let median = if runner {
            tile.runner_median
        } else {
            tile.median
        };
        let also = days.iter().flatten().copied();
        let far = far(
            dots.iter().map(|d| d.2).collect(),
            also.chain(median.map(|m| m as f64)),
        );
        Some(Ci {
            ticks: model::minutes(far),
            dots,
            days,
            median,
        })
    }
}

/// The dot nearest the pointer. They are in the order of time, so only those as near as `REACH` are looked at.
fn near(ci: &Ci, slots: &Slots, axis: &Axis, [x, y]: [f32; 2]) -> Option<usize> {
    let step = slots.step().max(0.001);
    let day = |x: f32| (x - LEFT) / step;
    let from = ci.dots.partition_point(|d| d.1 < day(x - REACH));
    let to = ci.dots.partition_point(|d| d.1 <= day(x + REACH));
    let points: Vec<[f32; 2]> = ci.dots[from..to]
        .iter()
        .map(|d| place(d, slots, axis))
        .collect();
    plot::nearest(&points, [x, y], REACH).map(|i| from + i)
}

fn place(d: &(usize, f32, f64), slots: &Slots, axis: &Axis) -> [f32; 2] {
    [LEFT + d.1 * slots.step(), axis.at(d.2.min(axis.hi()))]
}

/// What a host's machines are called: "a GitHub", "an Origin".
fn host(repo: &str) -> String {
    match repo.split_once('/').map(|(host, _)| host) {
        Some("github.com") => "a GitHub".into(),
        Some("git.cafe") => "a GitCafe".into(),
        Some("origin.cursor.com") => "an Origin".into(),
        Some(host) if host.contains('.') => format!("a {host}"),
        _ => "a GitHub".into(),
    }
}

pub fn said(page: &Page, runner: bool, i: usize) -> (String, Vec<Line>) {
    let merge = page
        .ci(runner)
        .and_then(|ci| page.data.merges.get(ci.dots.get(i)?.0));
    let Some((m, p)) = merge.and_then(|m| Some((m, m.pipeline.as_ref()?))) else {
        return Default::default();
    };
    let named = m
        .title
        .as_ref()
        .map(|t| format!(": {t}"))
        .unwrap_or_default();
    let change = model::change(m, &page.data.coverage.repos);
    let mut lines = vec![Line::plain(format!("{change}{named}"))];
    let (other, what) = if runner {
        (p.wall, "wall time")
    } else {
        (p.runner, "runner time")
    };
    lines.extend(other.map(|v| Line::quiet(format!("{} {what}", ms(v)))));
    if let Some(job) = &p.slowest {
        lines.push(Line::quiet(format!(
            "Slowest job: {}, {}",
            job.name,
            ms(job.ms)
        )));
    }
    let warn = |words: String| Line {
        tone: Tone::Warning,
        ..Line::plain(words)
    };
    if let Some(wait) = p.wait.filter(|w| *w >= 60_000) {
        lines.push(warn(format!(
            "Waited {} for {} machine to run it",
            ms(wait),
            host(&m.repo)
        )));
    }
    if p.runs > 1 {
        let runs = plural(p.runs, "CI run");
        lines.push(if p.red > 0 {
            warn(format!("{runs}, {} red", p.red))
        } else {
            Line::quiet(runs)
        });
    }
    if p.flaky > 0 {
        lines.push(warn(plural(p.flaky, "flaky re-run")));
    }
    let what = if runner {
        "runner time"
    } else {
        "CI wall time"
    };
    let took = took(m, runner).map_or("—".into(), ms);
    (format!("{took} {what}"), lines)
}

pub fn view(p: &Paper) -> Option<El> {
    let t = p.t;
    let runner = p.s.runner;
    let ci: Rc<Ci> = p.page.ci(runner)?.clone();
    let head = row()
        .w_full()
        .items_center()
        .gap(16.0)
        .child(title(t, "CI time per PR"))
        .child(el().grow(1.0))
        .child(kit::segmented(
            t,
            "factory.ci.by",
            "CI time",
            &[("wall", "Wall time"), ("runner", "Runner time")],
            if runner { "runner" } else { "wall" },
            |s: &mut App, to: &str, _: &mut Tx| {
                let page = &mut s.screens.factory;
                page.runner = to == "runner";
                page.point(KEY, None);
            },
        ));
    let marks = vec![
        key(
            t,
            el().size(8.0, 8.0).radius(4.0).fill(t.series_1.alpha(0.45)),
            "A merged PR",
        ),
        key(
            t,
            el().size(12.0, 2.0).fill(t.series_1),
            "Each day’s median",
        ),
    ];
    let jobs = &p.page.data.jobs;
    Some(
        col()
            .w_full()
            .gap(8.0)
            .child(col().w_full().gap(4.0).child(head).child(legend(marks)))
            .child(body(p, ci, runner))
            .children((!jobs.is_empty()).then(|| slowest(p, jobs))),
    )
}

fn body(p: &Paper, ci: Rc<Ci>, runner: bool) -> El {
    let (t, page) = (p.t, p.page);
    let n = ci.days.len();
    let long = (p.wide - LEFT - gutter(p.wide)).max(0.0);
    let slots = Slots::columns(LEFT, long, n);
    let foot = TOP + PLOT_H;
    let plot = Plot {
        x: LEFT,
        y: TOP,
        w: long,
        h: PLOT_H,
    };
    let axis = Axis::up(plot, ci.ticks.clone());
    let over = p.s.over.filter(|o| o.chart == KEY).map(|o| o.at);

    let mut shape = Shape::new();
    for v in &axis.ticks {
        let ink = if *v == 0.0 { t.border } else { t.hairline };
        shape = shape.rect([LEFT, axis.at(*v).round() - 0.5, long, 1.0], ink);
    }
    let soft = t.series_1.alpha(0.35);
    for d in &ci.dots {
        shape = dot(shape, place(d, &slots, &axis), 3.0, soft);
    }
    let median = ci.median.map(|m| (m, axis.at(m as f64)));
    if let Some((_, y)) = median {
        shape = shape.rect([LEFT, y - 1.0, long, 2.0], t.quiet);
    }
    for run in plot::runs(&ci.days, |i| slots.at(i), |v| axis.at(v)) {
        shape = match run[..] {
            // A day between two without CI: a line needs two ends.
            [[x, y]] => shape.line([x - 1.0, y], [x + 1.0, y], 2.0, LineCap::Round, t.series_1),
            _ => shape.stroke(run, 2.0, t.series_1),
        };
    }
    if let Some(d) = over.and_then(|i| ci.dots.get(i)) {
        let at = place(d, &slots, &axis);
        shape = dot(dot(shape, at, 4.75, t.text), at, 3.25, t.series_1);
    }

    let mut body = el().w(p.wide).h(foot + BOTTOM).shape(shape);
    for v in &axis.ticks {
        body = body.child(tick(t, time(*v), Tick::Before(LEFT - 6.0), axis.at(*v)));
    }
    for i in slots.labelled(80.0, false) {
        let Some(day) = parse_day(&page.data.days[i].day) else {
            continue;
        };
        let at = if i == 0 {
            Tick::From(LEFT)
        } else {
            Tick::Over(slots.start(i))
        };
        body = body.child(tick(t, day_label(day), at, foot + 11.0));
    }
    if let Some((m, y)) = median.filter(|_| gutter(p.wide) > 24.0) {
        let words = text(format!("median {}", ms(m)))
            .font(xs())
            .color(t.text)
            .nowrap();
        let x = LEFT + long + 8.0;
        body = body.child(row().inert().absolute(x, y - 8.5).child(words));
    }
    let label = match over {
        Some(i) => {
            let (name, lines) = said(page, runner, i);
            std::iter::once(name)
                .chain(lines.into_iter().map(|l| l.words))
                .collect::<Vec<_>>()
                .join(". ")
        }
        None => format!(
            "CI {} for {}{}. Arrow keys go through them.",
            if runner { "runner time" } else { "wall time" },
            plural(ci.dots.len() as u32, "PR"),
            ci.median
                .map(|m| format!(", median {}", ms(m)))
                .unwrap_or_default()
        ),
    };
    let how = Reads {
        key: KEY,
        n: ci.dots.len(),
        label,
        picks: false,
    };
    let (dots, at_axis) = (ci.clone(), axis.clone());
    reads(
        body,
        t,
        p.s.aimed(KEY),
        how,
        move |x, y| near(&ci, &slots, &axis, [x, y]),
        move |i| {
            let at = dots.dots.get(i).map(|d| place(d, &slots, &at_axis));
            at.unwrap_or([LEFT, TOP])
        },
    )
}

/// The jobs whose middle run is longest, each beside its slow end and the period before.
fn slowest(p: &Paper, jobs: &[Job]) -> El {
    let t = p.t;
    let shown = &jobs[..jobs.len().min(JOBS)];
    let most = shown.iter().fold(1, |m, j| m.max(j.p90)) as f32;
    let several = jobs.iter().any(|j| j.repo != jobs[0].repo);
    let pad = LEFT.min(p.wide * 0.04);
    let wide = (p.wide - pad).min(720.0 - pad);
    let (name_w, time_w) = (220f32.min(wide * 0.36), 124.0);
    let track = (wide - name_w - time_w - 24.0).max(24.0);
    let rows = shown.iter().map(|j| {
        let repo = model::repo(&j.repo);
        let repo = repo.rsplit('/').next().unwrap_or_default();
        let name = if several {
            format!("{} · {repo}", j.name)
        } else {
            j.name.clone()
        };
        let before = j
            .was_median
            .map(|was| format!("; {} the period before", ms(was)))
            .unwrap_or_default();
        let red = if j.failed > 0 {
            format!(", red in {}", j.failed)
        } else {
            String::new()
        };
        let hint = format!(
            "{name}: {}{red}. Median {}, p90 {} when it passed{before}.",
            plural(j.runs, "run"),
            ms(j.median),
            ms(j.p90)
        );
        let moved = delta(
            Some(j.median as f64),
            j.was_median.map(|v| v as f64),
            false,
            Unit::Ms,
        )
        .filter(|d| d.good.is_some())
        .map(|d| {
            let ink = if d.good == Some(true) {
                t.success
            } else {
                t.danger
            };
            text(d.text).font(xs()).color(ink).nowrap()
        });
        let bar = |v: i64| (v as f32 / most * track).max(1.0);
        let marks = Shape::new()
            .rounded_rect(
                [0.0, 0.0, bar(j.p90), 8.0],
                2f32.min(bar(j.p90) / 2.0),
                t.series_1.alpha(0.25),
            )
            .rounded_rect(
                [0.0, 0.0, bar(j.median), 8.0],
                2f32.min(bar(j.median) / 2.0),
                t.series_1,
            );
        row()
            .role("listitem")
            .w_full()
            .min_h(22.0)
            .items_center()
            .gap(12.0)
            .child(
                row()
                    .w(name_w)
                    .child(text(name).font(xs()).color(t.text).truncate().min_w(0.0)),
            )
            .child(el().size(track, 8.0).shape(marks))
            .child(
                row()
                    .w(time_w)
                    .gap(6.0)
                    .items_center()
                    .child(text(ms(j.median)).font(xs()).color(t.text).nowrap())
                    .children(moved),
            )
            .help(hint)
    });
    col()
        .w(wide + pad)
        .pl(pad)
        .gap(4.0)
        .child(quiet(t, "Slowest jobs"))
        .child(
            col()
                .role("list")
                .label("Slowest jobs")
                .w_full()
                .children(rows),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ci() -> Ci {
        let dots = (0..100).map(|i| (i, i as f32 / 10.0, f64::from(i as u32) * 6000.0));
        Ci {
            dots: dots.collect(),
            days: vec![None; 10],
            median: None,
            ticks: vec![0.0, 600_000.0],
        }
    }

    #[test]
    fn one_stuck_run_does_not_flatten_the_rest() {
        let mut runs = vec![60_000.0; 99];
        runs.push(9e9);
        assert_eq!(far(runs, [90_000.0].into_iter()), 90_000.0);
        assert_eq!(far(Vec::new(), std::iter::empty()), 0.0);
    }

    #[test]
    fn the_pointer_finds_the_dot_all_of_them_would_give() {
        let ci = ci();
        let slots = Slots::columns(LEFT, 400.0, 10);
        let plot = Plot {
            x: LEFT,
            y: TOP,
            w: 400.0,
            h: PLOT_H,
        };
        let axis = Axis::up(plot, ci.ticks.clone());
        let all: Vec<[f32; 2]> = ci.dots.iter().map(|d| place(d, &slots, &axis)).collect();
        for x in (0..500).step_by(7) {
            for y in (0..200).step_by(11) {
                let at = [x as f32, y as f32];
                assert_eq!(near(&ci, &slots, &axis, at), plot::nearest(&all, at, REACH));
            }
        }
    }

    #[test]
    fn a_machine_is_named_by_its_host() {
        let said = [
            "github.com/a/b",
            "origin.cursor.com/a/b",
            "gitlab.example.com/a/b",
            "a/b",
        ];
        assert_eq!(
            said.map(host),
            ["a GitHub", "an Origin", "a gitlab.example.com", "a GitHub"]
        );
    }
}
