//! The period's supporting figures, each with how it moved and a small line of its own; and one row for each repo.

use link::calls::factory::Point;
use rune::{Align, Cursor, El, Shape, Tx, col, el, row, text};

use super::model;
use super::parts::{Paper, dot, linkish, quiet, say, title, xs};
use super::requests::took;
use super::{Dialog, bot_title, of_bot};
use crate::State as App;
use crate::kit;
use crate::screens::blocks::plot::{self, Plot};
use crate::screens::time::format::{Delta, Unit, about, count, delta, ms, plural};
use crate::theme::{self, Theme, Weight};

fn pct(v: f64) -> String {
    format!("{}%", v.round() as i64)
}

/// One place under ten, as in "1.4 rounds".
fn rate(v: f64) -> String {
    if v < 10.0 {
        format!("{v:.1}")
    } else {
        count(v)
    }
}

fn float(v: Option<i64>) -> Option<f64> {
    v.map(|v| v as f64)
}

/// Its last known value as a dot at the line's end.
fn spark(t: &Theme, points: &[Point], [w, h]: [f32; 2]) -> Option<El> {
    let values: Vec<Option<f64>> = points.iter().map(|p| p.value).collect();
    let plot = Plot {
        x: 4.0,
        y: 4.0,
        w: w - 8.0,
        h: h - 8.0,
    };
    let runs = plot::spark(&values, plot);
    let last = *runs.last()?.last()?;
    let mut shape = Shape::new();
    for run in runs {
        shape = match run[..] {
            [at] => dot(shape, at, 1.0, t.faint),
            _ => shape.stroke(run, 2.0, t.faint),
        };
    }
    let shape = dot(dot(shape, last, 5.0, t.bg), last, 3.0, t.accent);
    Some(el().size(w, h).shape(shape).inert())
}

struct Tile<'a> {
    name: &'static str,
    value: String,
    moved: Option<Delta>,
    under: El,
    spark: &'a [Point],
    hint: &'static str,
}

pub fn view(p: &Paper) -> El {
    let t = p.t;
    let tiles = &p.page.data.tiles;
    let (human, through) = (&tiles.human, &tiles.through);
    let none = || "—".to_string();
    let mut all = vec![
        Tile {
            name: "Your minutes per merged PR",
            value: human.per_pr.map_or_else(none, about),
            moved: delta(
                float(human.per_pr),
                float(human.was_per_pr),
                false,
                Unit::Ms,
            ),
            under: col()
                .items_start()
                .child(quiet(t, format!("{} in all,", about(human.total))).nowrap())
                .child(linkish(
                    t,
                    "factory.seen",
                    "from what fleetd sees",
                    |s: &mut App, _: &mut Tx| s.screens.factory.dialog = Some(Dialog::Seen),
                )),
            spark: &human.spark,
            hint: "",
        },
        Tile {
            name: "Through fleetd",
            value: through.pct.map_or_else(none, pct),
            moved: delta(through.pct, through.was_pct, true, Unit::Pct),
            under: quiet(
                t,
                through.made_pct.map_or("Nothing merged yet".into(), |v| {
                    format!("{} made by fleetd", pct(v))
                }),
            ),
            spark: &through.spark,
            hint: "",
        },
    ];
    if let Some(train) = &tiles.pipeline {
        let (ci, first, reviews, back) = (
            &train.ci,
            &train.first_pass,
            &train.reviews,
            &train.sent_back,
        );
        let mut runs: Vec<String> = Vec::new();
        runs.extend(ci.p90.map(|v| format!("p90 {}", ms(v))));
        runs.extend(ci.runner_per_pr.map(|v| format!("{} runner time", ms(v))));
        let github = |r: &link::calls::factory::Covered| {
            r.repo.starts_with("github.com/") || r.repo.matches('/').count() == 1
        };
        all.push(Tile {
            name: "CI per PR",
            value: took(ci.median),
            moved: delta(float(ci.median), float(ci.was_median), false, Unit::Ms),
            under: quiet(
                t,
                if ci.n == 0 {
                    "No CI runs read yet".into()
                } else {
                    runs.join(" · ")
                },
            ),
            spark: &ci.spark,
            hint: if p.page.data.coverage.repos.iter().all(github) {
                "How long the GitHub Actions run each PR merged on took, from its first job’s start to its last job’s \
                 end. Runner time adds up the time of every job; a run shared by several PRs is split between them."
            } else {
                "How long the CI run each PR merged on took, from its first job’s start to its last job’s end. Runner \
                 time adds up the time of every job."
            },
        });
        all.push(Tile {
            name: "CI green first time",
            value: first.pct.map_or_else(none, pct),
            moved: delta(first.pct, first.was_pct, true, Unit::Pct),
            under: quiet(
                t,
                if first.flaky > 0 {
                    plural(first.flaky, "flaky re-run")
                } else {
                    format!("of {}", plural(first.n, "PR"))
                },
            ),
            spark: &first.spark,
            hint: "Merged PRs whose first CI run passed. A flaky re-run is a job that failed, then passed when the \
                   merge train ran it again.",
        });
        all.push(Tile {
            name: "Review rounds per PR",
            value: reviews.per_pr.map_or_else(none, rate),
            moved: delta(reviews.per_pr, reviews.was_per_pr, false, Unit::Count),
            under: quiet(
                t,
                match reviews.blocking {
                    Some(v) => format!("{} blocking findings per PR", rate(v)),
                    None => format!("of {}", plural(reviews.n, "PR")),
                },
            ),
            spark: &reviews.spark,
            hint: "Reviews of each merged PR, one for each version the merge train reviewed, and the findings that \
                   held it back.",
        });
        all.push(Tile {
            name: "Sent back",
            value: back.pct.map_or_else(none, pct),
            moved: delta(back.pct, back.was_pct, false, Unit::Pct),
            under: quiet(
                t,
                format!(
                    "{} for conflicts · {} for red CI",
                    count(f64::from(back.conflicts)),
                    count(f64::from(back.red))
                ),
            ),
            spark: &back.spark,
            hint: "Merged PRs the merge train sent back to the agent that wrote them at least once: for a conflict \
                   with the base branch, or for failed CI.",
        });
    }
    let across = match p.wide {
        w if w >= 900.0 => 3,
        w if w >= 360.0 => 2,
        _ => 1,
    };
    let one = (p.wide - 16.0 * (across - 1) as f32) / across as f32;
    let mut lines = Vec::new();
    let mut all = all.into_iter();
    loop {
        let line: Vec<El> = all.by_ref().take(across).map(|x| tile(t, x, one)).collect();
        if line.is_empty() {
            break;
        }
        lines.push(row().w_full().gap(16.0).items_start().children(line));
    }
    col().w_full().gap(16.0).children(lines)
}

fn tile(t: &Theme, x: Tile, wide: f32) -> El {
    let moved = x.moved.map(|d| {
        let ink = match d.good {
            Some(true) => t.success,
            Some(false) => t.danger,
            None => t.quiet,
        };
        text(d.text)
            .font(xs())
            .color(ink)
            .nowrap()
            .help("Beside the previous period")
    });
    let name = text(x.name).font(theme::xs()).color(t.quiet).nowrap();
    let name = if x.hint.is_empty() {
        name
    } else {
        name.help(x.hint)
    };
    col()
        .role("group")
        .label(format!("{}: {}", x.name, x.value))
        .w(wide)
        .min_w(0.0)
        .gap(4.0)
        .child(row().child(name))
        .child(
            row()
                .flex_wrap()
                .items_end()
                .gap(8.0)
                .child(
                    text(x.value)
                        .font(theme::lg().strong())
                        .color(t.text)
                        .nowrap(),
                )
                .children(moved),
        )
        .child(
            row()
                .w_full()
                .items_end()
                .gap(8.0)
                .child(x.under.grow(1.0).flex_basis(0.0).min_w(0.0))
                .children(spark(
                    t,
                    x.spark,
                    [if wide < 220.0 { 48.0 } else { 72.0 }, 24.0],
                )),
        )
}

/// What the minutes are made of and what they miss, for the dialog.
pub fn seen(t: &Theme, page: &super::page::Page) -> Vec<El> {
    let h = &page.data.tiles.human;
    let sum = format!(
        "{} on fleetd work in this range, at least {} counting only the acts themselves. Outside work: {} over {}, a \
         bare minimum.",
        about(h.total),
        ms(h.low),
        about(h.outside),
        plural(h.outside_prs, "merge")
    );
    let missed = &page.data.coverage.invisible;
    let mut out = vec![say(t, sum)];
    if !missed.is_empty() {
        out.push(title(t, "What fleetd can’t see"));
        out.extend(missed.iter().map(|line| {
            row()
                .w_full()
                .items_start()
                .gap(8.0)
                .child(kit::dot(t.faint, 4.0).mt(8.0))
                .child(say(t, line.clone()).grow(1.0).flex_basis(0.0).min_w(0.0))
        }));
    }
    let wait = "Time agents spent waiting on you isn’t in it: that is on the Agent time tab.";
    out.push(quiet(t, wait).wrap());
    out
}

/// One row for each repo, across all bots.
pub fn repos(p: &Paper, s: &App) -> Option<El> {
    let t = p.t;
    let rows = p.page.data.repos.as_ref().filter(|r| !r.is_empty())?;
    p.page.want.bot.is_none().then_some(())?;
    let narrow = p.wide < 720.0;
    let shares: [f32; 5] = if narrow {
        [0.17, 0.16, 0.18, 0.16, 0.0]
    } else {
        [0.14, 0.13, 0.16, 0.13, 0.14]
    };
    let line = || {
        row()
            .role("row")
            .w_full()
            .items_start()
            .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
    };
    let cell = |i: usize| {
        let c = row().w(p.wide * shares[i]).px(8.0).py(4.0);
        if i < 4 { c.justify_end() } else { c }
    };
    let name = || col().grow(1.0).flex_basis(0.0).min_w(0.0).px(8.0).py(4.0);
    let th = |words: &'static str| text(words).font(theme::xs()).color(t.quiet).wrap();
    let heads = [
        "Merged per day",
        "Order to merge",
        "Your minutes per PR",
        "Through fleetd",
        "Merged over time",
    ];
    let there = |i: &usize| shares[*i] > 0.0;
    let head =
        line()
            .items_end()
            .child(name().child(th("Repo")))
            .children((0..5).filter(there).map(|i| {
                cell(i).child(
                    th(heads[i])
                        .max_w(p.wide * shares[i] - 16.0)
                        .align(if i < 4 { Align::End } else { Align::Start }),
                )
            }));
    let body = rows.iter().map(|r| {
        let label = model::repo(&r.repo);
        let mut said = text(label.clone())
            .font(xs().lh(20.0).strong())
            .color(t.text)
            .truncate()
            .min_w(0.0);
        if let Some(bot) = r.bots.first().cloned() {
            said = said
                .key(format!("factory.repo/{}", r.repo))
                .role("link")
                .label(format!("{label}: its own Factory"))
                .focusable(true)
                .cursor(Cursor::Pointer)
                .hover_group()
                .group_color(t.link)
                .on_press(move |s: &mut App, _: &mut Tx| of_bot(s, Some(bot.clone())));
        }
        let others: Vec<String> = r.bots.iter().skip(1).map(|b| bot_title(s, b)).collect();
        let also = (!others.is_empty()).then(|| {
            text(format!("also checked out as {}", others.join(", ")))
                .font(theme::xs())
                .color(t.quiet)
                .truncate()
                .min_w(0.0)
        });
        let number = |words: String| text(words).font(xs().lh(20.0)).color(t.text).nowrap();
        let mut cells = [
            number(format!("{} ({})", count(r.per_day), count(f64::from(r.n)))),
            number(took(r.to_merged)),
            number(r.human.map_or("—".into(), about)),
            number(r.through.map_or("—".into(), pct)),
            spark(t, &r.spark, [72.0, 20.0]).unwrap_or_else(|| quiet(t, "—")),
        ]
        .map(Some);
        line().child(name().child(said).children(also)).children(
            (0..5)
                .filter(there)
                .map(|i| cell(i).children(cells[i].take())),
        )
    });
    Some(
        col()
            .w_full()
            .gap(8.0)
            .child(
                row()
                    .w_full()
                    .flex_wrap()
                    .items_center()
                    .gap(8.0)
                    .child(title(t, "Repos").nowrap())
                    .child(quiet(t, "A repo checked out on two machines counts once.")),
            )
            .child(col().role("table").w_full().child(head).children(body)),
    )
}
