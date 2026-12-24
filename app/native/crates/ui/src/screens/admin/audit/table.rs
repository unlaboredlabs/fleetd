//! The rows: when, who, what, and which bot; what is cut is whole in its tooltip.

use link::calls::admin::By;
use link::calls::admin::audit::{Entry, Outcome};
use rune::{Cx, El, LocalTime, col, el, row, text};

use super::narrow;
use crate::State as App;
use crate::screens::admin::usage::tnum;
use crate::theme::{self, Weight};
use crate::words::{MONTHS, clock, day, weekday};

fn date(at: i64, year: bool) -> String {
    let t = LocalTime::at(at);
    let month = MONTHS[usize::from(t.month as u8 - 1) % 12];
    if year { format!("{} {month} {}", t.day, t.year) } else { format!("{} {month}", t.day) }
}

/// "2:05 PM" today, "26 Nov, 2:05 PM" this year, "26 Nov 2025" before.
pub fn when(at: i64, now: i64, h24: bool) -> String {
    if day(at) == day(now) {
        clock(at, h24)
    } else if LocalTime::at(at).year == LocalTime::at(now).year {
        format!("{}, {}", date(at, false), clock(at, h24))
    } else {
        date(at, true)
    }
}

/// To the second: "Thu 26 Nov 2026, 2:05:09 PM".
pub fn full(at: i64, h24: bool) -> String {
    let second = LocalTime::at(at).second;
    let clock = clock(at, h24);
    let (time, half) = clock.split_once(' ').unwrap_or((&clock, ""));
    let out = format!("{} {}, {time}:{second:02} {half}", weekday(at), date(at, true));
    out.trim_end().into()
}

pub fn draw(cx: &Cx<App>, all: &[Entry]) -> El {
    let t = theme::of(cx);
    let (now, h24) = (cx.unix_ms(), cx.uses_24_hour_time());
    // In a small window what was done keeps the room, and the names give way.
    let [time, who, bot] = if narrow(cx) { [116.0, 92.0, 84.0] } else { [124.0, 120.0, 104.0] };
    let cell = |wide: f32| row().w(wide).px(8.0).min_w(0.0).role("cell");
    let what = || row().grow(1.0).flex_basis(0.0).min_w(0.0).px(8.0).gap(8.0).role("cell");
    let head = |cell: El, words: &str| {
        let words = text(words.to_owned()).font(theme::md()).color(t.quiet).nowrap();
        cell.role("columnheader").child(words)
    };
    let top = row().w_full().role("row").py(4.0).children([
        head(cell(time), "Time"),
        head(cell(who), "Who"),
        head(what(), "What"),
        head(cell(bot), "Bot"),
    ]);
    let cut = |words: &str, color| {
        let out = text(words.to_owned()).font(theme::md()).color(color).truncate();
        out.min_w(0.0).shrink().help_when_truncated(words.to_owned())
    };
    let one = |e: &Entry| {
        let at = text(when(e.at.0, now, h24)).font(tnum(theme::xs().lh(20.0))).color(t.quiet);
        let at = at.nowrap().help(full(e.at.0, h24));
        let by = if e.actor.kind == By::Person { t.text } else { t.quiet };
        let not = match e.outcome {
            Outcome::Ok => None,
            Outcome::Refused => Some("refused"),
            _ => Some("failed"),
        };
        let not = not.map(|w| text(w).font(theme::md().medium()).color(t.danger).nowrap());
        let of = e.bot.as_ref().map(|b| cut(&b.name, t.quiet));
        row()
            .key(format!("audit.{}", e.n))
            .w_full()
            .role("row")
            .py(6.0)
            .hover(t.hover)
            .child(cell(time).child(at))
            .child(cell(who).child(cut(&e.actor.name, by)))
            .child(what().child(cut(&e.summary, t.text)).children(not))
            .child(cell(bot).children(of))
    };
    let line = el().w_full().h(1.0).fill(t.hairline);
    let out = col().w_full().pt(8.0).role("table").label("Activity");
    out.child(top).child(line).children(all.iter().map(one))
}
