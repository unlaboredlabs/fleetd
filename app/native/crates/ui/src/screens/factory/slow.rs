//! Which changes took longest, what each of them waited for, and where the merge train's time went.

use link::calls::factory::{Basis, Merge, Pipeline};
use rune::{El, Tx, col, el, row, text};

use super::model::{self, Column, STAGES};
use super::parts::{Paper, fold, quiet, say, title, xs};
use super::{Listed, page::Rows};
use crate::State as App;
use crate::kit::{Button, Kind};
use crate::screens::time::format::{ms, plural, stamp};
use crate::theme::{self, Weight};

const FIRST: usize = 4;
const MOST: usize = 20;

pub fn view(p: &Paper) -> El {
    let apart = p.wide > 780.0;
    let (a, b) = if apart {
        ((p.wide - 32.0) * 1.2 / 2.2, (p.wide - 32.0) / 2.2)
    } else {
        (p.wide, p.wide)
    };
    let sides = [changes(p, a).w(a), profile(p, b).w(b)];
    if apart {
        row().w_full().gap(32.0).items_start().children(sides)
    } else {
        col().w_full().gap(32.0).children(sides)
    }
}

/// A change's row of the slow ones; the key of its fold.
pub fn row_key(i: usize) -> String {
    format!("slow/{i}")
}

fn changes(p: &Paper, wide: f32) -> El {
    let t = p.t;
    let picked = p.s.picked.map(|i| &p.page.columns[i]);
    let name = match picked {
        Some(c) => format!("Slowest changes · {}", c.label),
        None => "Slowest changes".into(),
    };
    let out = col().gap(8.0).min_w(0.0).child(title(t, name));
    let rows: &Rows = match &p.s.listed {
        Listed::Loading => return out.child(say(t, "Loading changes…").role("status")),
        Listed::Failed => {
            return out.child(say(t, "Couldn’t load changes for this interval.").role("alert"));
        }
        Listed::Rows(rows) => rows,
    };
    let total = p.page.total(p.s.picked);
    let mut out = out.child(quiet(
        t,
        if rows.all.len() < total as usize {
            format!("In the latest {} of {total} merges", rows.all.len())
        } else {
            format!("{} timed · {total} merged", rows.slow.len())
        },
    ));
    if rows.slow.is_empty() {
        return out.child(say(t, "No timed changes in this list.").color(t.quiet));
    }
    let more = "slow.more";
    let open = p.s.open.contains(more);
    for (i, at) in rows
        .slow
        .iter()
        .take(if open { MOST } else { FIRST })
        .enumerate()
    {
        let m = &rows.from.merges[*at];
        let change = model::change(m, &p.page.data.coverage.repos);
        let named = m.title.clone().filter(|t| !t.trim().is_empty());
        let words = named.clone().unwrap_or_else(|| change.clone());
        let mut end = Vec::new();
        end.extend(
            m.number
                .filter(|_| named.is_some())
                .map(|n| quiet(t, format!("#{n}")).nowrap()),
        );
        end.push(
            text(m.to_merged.map_or("—".into(), ms))
                .font(xs())
                .color(t.text)
                .nowrap(),
        );
        let words = text(words)
            .font(xs())
            .color(t.text)
            .truncate()
            .grow(1.0)
            .min_w(0.0);
        let key = row_key(i);
        let open = p.s.open.contains(&key);
        let mut one = col().w_full().child(fold(p, key, words, end));
        if open {
            let full = named.map_or(change.clone(), |n| format!("{change} · {n}"));
            one = one.child(
                col()
                    .pl(24.0)
                    .child(
                        text(full)
                            .font(theme::xs().strong())
                            .color(t.text)
                            .wrap()
                            .mt(8.0),
                    )
                    .child(timings(p, m, wide - 24.0)),
            );
        }
        out = out.child(one);
    }
    if rows.slow.len() > FIRST {
        let label = if open {
            "Show fewer".into()
        } else {
            format!("Show {} slowest", rows.slow.len().min(MOST))
        };
        let press = move |s: &mut App| s.screens.factory.toggle(more);
        out = out.child(row().child(
            Button::new(t, p.still, "factory.slow.more", label, Kind::Ghost, press).build(),
        ));
    }
    out
}

/// What a change went through: its milestones, then the train's own stages of it.
pub fn timings(p: &Paper, m: &Merge, wide: f32) -> El {
    let t = p.t;
    let from = match (&m.basis, m.to_merged) {
        (Some(Basis::Opened), _) => "Timed from order opening",
        (_, Some(_)) => "Timed from request",
        _ => "No recorded order time",
    };
    let line = |words: String| text(words).font(xs()).color(t.text).wrap();
    let out = col()
        .w_full()
        .gap(8.0)
        .py(8.0)
        .child(line(format!("{from} · Merged {}", stamp(m.merged_at.0))))
        .children(measures(p, &model::milestones(m), wide));
    let Some(train) = &m.pipeline else {
        return out.child(quiet(t, "No merge train timings recorded."));
    };
    let ms = model::by_stage(&train.stages);
    let stages: Vec<_> = STAGES
        .iter()
        .zip(ms)
        .map(|((name, _), ms)| (*name, Some(ms)))
        .collect();
    let mut rest = vec![
        plural(train.reviews, "review round"),
        plural(train.blocking, "blocking finding"),
        plural(train.runs, "CI run"),
    ];
    if train.red > 0 {
        rest.push(format!("{} failed", train.red));
    }
    if train.sent_back.conflicts > 0 {
        rest.push(plural(train.sent_back.conflicts, "conflict"));
    }
    out.child(
        text("Recorded train stages")
            .font(theme::xs().strong())
            .color(t.text),
    )
    .children(measures(p, &stages, wide))
    .child(quiet(t, rest.join(" · ")))
}

/// Times under their names, as many side by side as fit.
fn measures(p: &Paper, rows: &[(&'static str, Option<i64>)], wide: f32) -> Option<El> {
    let t = p.t;
    let known: Vec<_> = rows
        .iter()
        .filter_map(|(name, ms)| Some((*name, (*ms)?)))
        .collect();
    if known.is_empty() {
        return None;
    }
    let across = (((wide + 8.0) / 134.0).floor() as usize).max(1);
    // Columns as wide as if every one of them were filled: today's grid lets the last ones grow over what is empty.
    let across = across.min(known.len());
    let one = (wide - 8.0 * (across - 1) as f32) / across as f32;
    let cell = |(name, took): &(&'static str, i64)| {
        col()
            .w(one)
            .min_w(0.0)
            .child(text(*name).font(xs()).color(t.quiet).wrap())
            .child(text(ms(*took)).font(xs().medium()).color(t.text).nowrap())
    };
    let lines = known.chunks(across).map(|line| {
        row()
            .w_full()
            .gap(8.0)
            .items_start()
            .children(line.iter().map(cell))
    });
    Some(col().w_full().gap(8.0).children(lines))
}

fn together(columns: &[Column]) -> Option<Pipeline> {
    columns
        .iter()
        .filter_map(|c| c.pipeline.as_ref())
        .fold(None, |sum, p| Some(model::both(sum, p)))
}

/// Where the train's time went, on average for each change it merged.
fn profile(p: &Paper, wide: f32) -> El {
    let t = p.t;
    let (now, was) = match p.s.picked {
        Some(i) => (
            p.page.columns[i].pipeline.clone(),
            p.page
                .before
                .as_ref()
                .and_then(|b| b.get(i)?.pipeline.clone()),
        ),
        None => (
            together(&p.page.columns),
            p.page.before.as_deref().and_then(together),
        ),
    };
    let was = was.filter(|w| w.n > 0);
    let Some(now) = now.filter(|n| n.n > 0) else {
        return say(t, "No merge train timings recorded for these changes.").color(t.quiet);
    };
    let each = |p: &Pipeline| model::by_stage(&p.stages).map(|ms| ms as f64 / f64::from(p.n));
    let (mean, before) = (each(&now), was.as_ref().map(each));
    let most = mean.iter().fold(1.0, |m: f64, v| m.max(*v));
    let ago = was
        .map(|w| format!(" · {} before", w.n))
        .unwrap_or_default();
    let mut out = col()
        .gap(8.0)
        .min_w(0.0)
        .child(title(t, "Time in the merge train"))
        .child(quiet(
            t,
            format!("Average per PR · {} recorded{ago}", now.n),
        ));
    let name = if wide <= 345.0 { 106.0 } else { 122.0 };
    let was_w = if before.is_some() { 102.0 + 8.0 } else { 0.0 };
    // Narrow, the time before goes under its row rather than off the page.
    let under = before.is_some() && wide < name + 30.0 + 62.0 + 102.0 + 24.0;
    let track = (wide - name - 62.0 - 16.0 - if under { 0.0 } else { was_w }).max(30.0);
    for (i, (label, hint)) in STAGES.iter().enumerate() {
        let filled = (track * (mean[i] / most) as f32).max(0.0);
        let value = text(ms(mean[i].round() as i64))
            .font(xs())
            .color(t.text)
            .nowrap();
        let ago = before.map(|b| quiet(t, format!("{} before", ms(b[i].round() as i64))).nowrap());
        let line = row()
            .w_full()
            .min_h(22.0)
            .items_center()
            .gap(8.0)
            .child(text(*label).font(xs()).color(t.text).w(name).nowrap())
            .child(
                el().w(track)
                    .h(6.0)
                    .radius(3.0)
                    .fill(t.inset)
                    .child(el().w(filled).h(6.0).radius(3.0).fill(t.series_1)),
            )
            .child(row().w(62.0).justify_end().child(value));
        let said = capital(hint);
        out = out.child(if under {
            col()
                .help(said)
                .child(line)
                .children(ago.map(|a| row().w_full().justify_end().child(a)))
        } else {
            line.children(ago.map(|a| row().w(102.0).justify_end().child(a)))
                .help(said)
        });
    }
    out.child(quiet(t, "Review includes requested revisions. Blocked time includes waiting for conflict and check fixes."))
}

fn capital(words: &str) -> String {
    let mut c = words.chars();
    c.next()
        .map(|first| first.to_uppercase().chain(c).collect())
        .unwrap_or_default()
}

/// So that a press's `Tx` is there where a fold scrolls to what it opened.
pub fn reveal(tx: &mut Tx) {
    tx.scroll_into_view(row_key(0));
}
