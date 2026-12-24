//! The slowest parts of the app (from opening until their data showed) and the slowest calls to the workspace, each with
//! what it waited on, since the workspace last started. No card where the workspace doesn't time them.

use link::calls::admin::usage::{On, Slow, Timed, Timing};
use rune::{Color, Cx, El, Span, TextStyle, col, rich, row, text};

use super::model::ago;
use super::{Mine, spent, table, tnum};
use crate::State as App;
use crate::screens::settings::parts::{card, list, note};
use crate::theme::{self, Theme};
use crate::words;

/// The sections the app times, as a person finds them.
const SECTIONS: [(&str, &str); 5] = [
    ("settings.bot.repos", "Bot settings › Repos"),
    ("settings.bot.env", "Bot settings › Environment variables"),
    ("settings.bot.computer", "Bot settings › Computer"),
    ("settings.bot.ai", "Bot settings › AI"),
    ("settings.bot.agents_at_once", "Bot settings › Agents at once"),
];
/// Parts shorter than this are left out of a breakdown that has longer ones.
const NOISE_MS: u64 = 5;

/// "480 ms", "2.4 s", "12 s".
pub fn duration(ms: u64) -> String {
    match ms {
        0..1000 => format!("{ms} ms"),
        1000..10_000 => format!("{:.1} s", ms as f64 / 1000.0),
        _ => format!("{} s", (ms + 500) / 1000),
    }
}

/// The longest part first: "Machine 2.3 s (read `project_worktrees`), Its own work 85 ms"; a section's: "Waited for
/// `project_settings_get` 2.4 s".
pub fn waited(t: &Timing) -> Option<String> {
    if t.what == Timed::Section {
        let calls: Vec<_> = t.calls.iter().map(|c| format!("{} {}", c.tool, duration(c.ms))).collect();
        return (!calls.is_empty()).then(|| format!("Waited for {}", calls.join(", ")));
    }
    let w = t.waits.as_ref()?;
    let mut parts = vec![
        ("Machine", w.machine.unwrap_or(0), Some(On::Machine)),
        ("GitHub", w.github.unwrap_or(0), Some(On::Github)),
        ("Git", w.git.unwrap_or(0), Some(On::Git)),
        ("Database", w.db.unwrap_or(0), Some(On::Db)),
        ("Waiting for the database", w.queue.unwrap_or(0), Some(On::Queue)),
        ("Its own work", w.own, None),
    ];
    parts.retain(|(_, ms, _)| *ms > 0);
    parts.sort_by_key(|(_, ms, _)| std::cmp::Reverse(*ms));
    let shown = parts.iter().enumerate().filter(|(i, (_, ms, _))| *i == 0 || *ms >= NOISE_MS);
    let words = shown.map(|(_, (name, ms, on))| {
        let step = on.as_ref().and_then(|on| t.steps.iter().find(|s| s.on == *on));
        let what = step.map(|s| format!(" ({})", s.what)).unwrap_or_default();
        format!("{name} {}{what}", duration(*ms))
    });
    let words: Vec<_> = words.collect();
    (!words.is_empty()).then(|| words.join(", "))
}

/// Words with the names of calls in them (artifact_list) as code.
fn said(words: String, style: TextStyle, color: Color) -> El {
    let part = |c: char| c.is_ascii_lowercase() || c == '_';
    let (mut spans, mut at) = (Vec::new(), 0);
    for run in words.split_inclusive(|c| !part(c)) {
        let name = run.trim_end_matches(|c| !part(c));
        if name.contains('_') && name.split('_').all(|p| !p.is_empty()) {
            spans.push(Span::new(at, at + name.len()).mono().size(style.size * 0.92));
        }
        at += run.len();
    }
    rich(words, spans).font(style).color(color)
}

fn one(t: &'static Theme, it: &Timing, now: i64) -> El {
    let known = SECTIONS.iter().find(|(id, _)| it.what == Timed::Section && *id == it.name);
    let name = known.map_or_else(|| it.name.clone(), |(_, name)| name.to_string());
    let name = said(name, theme::md(), t.text).truncate();
    let waits = waited(it).map(|words| {
        let more = match &it.rid {
            Some(rid) => format!("{words}. Request {rid}"),
            None => words.clone(),
        };
        said(words, theme::sm(), t.quiet).truncate().help(more)
    });
    let start = col().grow(1.0).min_w(0.0).child(name).children(waits);
    let end = format!("{}, {}", duration(it.ms), ago(now - it.at.0));
    let end = text(end).font(tnum(theme::sm())).color(t.quiet).nowrap();
    row().w_full().role("listitem").items_center().gap(16.0).py(12.0).child(start).child(end)
}

pub fn card_of(mine: &Mine, cx: &Cx<App>, slow: &Slow) -> El {
    let title = "Slowest sections and calls";
    let budget = duration(slow.budget);
    let since = format!("{}, {}", spent::day(slow.since.0), words::clock(slow.since.0, cx.uses_24_hour_time()));
    let hint = format!("What took {budget} or more since {since}, the slowest first: a part of the app from opening until it showed its data, or a call to the workspace with what it waited on. Agents can read the same list.");
    let out = card(cx, title).hint(hint);
    if slow.slowest.is_empty() {
        return out.child(note(cx, format!("Nothing took {budget} or more yet."))).into();
    }
    let (shown, button) = table::fold(mine, cx, "slow", slow.slowest.len());
    let now = cx.unix_ms();
    let rows = slow.slowest.iter().take(shown).map(|it| one(theme::of(cx), it, now));
    let out = out.child(list(title, rows));
    match button {
        Some(button) => out.aside(button).into(),
        None => out.into(),
    }
}
