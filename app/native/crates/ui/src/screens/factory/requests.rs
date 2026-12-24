//! Request time: from asking to done, once for each request a person made, with what is still open, the longest first.

use link::calls::factory::{Basis, Request};
use rune::{Cursor, El, Tx, col, row, text};

use super::parts::{Figure, Paper, fold, head, quiet, summary, xs};
use super::{Dialog, trend};
use crate::State as App;
use crate::kit::{Button, Kind};
use crate::screens::time::format::{ms, plural, stamp};
use crate::theme::{self, Weight};

const OPEN: usize = 5;
const DONE: usize = 10;

pub fn took(v: Option<i64>) -> String {
    v.map_or("—".into(), ms)
}

pub fn view(p: &Paper, s: &App) -> Option<El> {
    let t = p.t;
    let r = p.page.data.requests.as_ref()?;
    let small = (1..10).contains(&r.done);
    let mut about = vec![if r.done == 0 && r.open == 0 {
        "No requests in this range".into()
    } else {
        format!("{} done · {} still open", plural(r.done, "request"), r.open)
    }];
    if small {
        about.push("Small sample".into());
    } else if r.was_done.is_some_and(|n| (1..10).contains(&n)) {
        about.push("Small prior sample".into());
    }
    let more = [
        (r.stopped, "cancelled"),
        (r.between.unwrap_or(0), "between bots"),
        (r.automated, "automated apart"),
    ];
    about.extend(
        more.into_iter()
            .filter(|(n, _)| *n > 0)
            .map(|(n, what)| format!("{n} {what}")),
    );

    let slow = match r.p90 {
        None => "No completed requests".into(),
        Some(_) => {
            let what = if small {
                "Slowest completed request"
            } else {
                "90% done within this time"
            };
            r.was_p90
                .map_or(what.into(), |was| format!("{what} · {} before", ms(was)))
        }
    };
    let oldest = match r.oldest.filter(|_| r.open > 0) {
        Some(oldest) => format!("Oldest open {}", ms(oldest)),
        None => "Nothing unfinished".into(),
    };
    let figures = [
        Figure {
            mark: None,
            name: "Median · asking to done",
            value: took(r.median),
            big: true,
            note: trend::request_direction(r),
        },
        Figure {
            mark: None,
            name: "Slowest tenth · p90",
            value: took(r.p90),
            big: false,
            note: slow,
        },
        Figure {
            mark: None,
            name: "Still open",
            value: r.open.to_string(),
            big: false,
            note: oldest,
        },
    ];
    let mut out = col()
        .w_full()
        .gap(12.0)
        .pb(20.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .child(head(p, "factory.requests.about", "Request time", about.join(" · "), Dialog::Requests))
        .child(summary(p, figures))
        .child(quiet(
            t,
            "Counts until the lead marked it done. Requests between bots, automations and scheduled checks are kept apart.",
        ));

    if !r.open_orders.is_empty() {
        let n = r.open_orders.len();
        let more = if r.open as usize > n {
            format!("longest open first · showing {n} of {}", r.open)
        } else {
            "longest open first".into()
        };
        out = out.child(
            col()
                .w_full()
                .gap(8.0)
                .child(
                    row()
                        .items_center()
                        .gap(8.0)
                        .child(
                            text("Still open")
                                .font(theme::xs().strong())
                                .color(t.text)
                                .role("heading")
                                .level(3)
                                .nowrap(),
                        )
                        .child(quiet(t, more)),
                )
                .children(table(p, s, &r.open_orders, true, OPEN)),
        );
    }
    if !r.done_orders.is_empty() {
        let n = r.done_orders.len();
        let of = if r.done as usize > n {
            format!("latest {n} of {}", r.done)
        } else {
            r.done.to_string()
        };
        let name = text(format!("Completed requests ({of})"))
            .font(xs())
            .color(t.text)
            .truncate()
            .grow(1.0)
            .min_w(0.0);
        let median = r.median.map(|m| quiet(t, format!("{} median", ms(m))));
        let key = "requests.done";
        out = out.child(fold(p, key.into(), name, median.into_iter().collect()));
        if p.s.open.contains(key) {
            out = out.child(col().w_full().pl(24.0).gap(8.0).py(8.0).children(table(
                p,
                s,
                &r.done_orders,
                false,
                DONE,
            )));
        }
    }
    Some(out)
}

fn table(p: &Paper, s: &App, orders: &[Request], open: bool, first: usize) -> Vec<El> {
    let t = p.t;
    let all = p.page.want.bot.is_none();
    let narrow = p.wide <= 560.0;
    let (when, dur) = if narrow { (96.0, 88.0) } else { (120.0, 112.0) };
    let bot = p.wide * if narrow { 0.22 } else { 0.18 };
    let line = || {
        row()
            .w_full()
            .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
            .items_start()
    };
    let cell = |wide: f32| row().w(wide).px(8.0).py(4.0);
    let name = || row().grow(1.0).flex_basis(0.0).min_w(0.0).px(8.0).py(4.0);
    let th = |words: &'static str| text(words).font(theme::xs()).color(t.quiet).nowrap();
    let mut out = line()
        .role("row")
        .child(name().child(th("Request")))
        .children(all.then(|| cell(bot).child(th("Bot"))))
        .child(cell(when).child(th(if open { "Start" } else { "Done" })))
        .child(
            cell(dur)
                .justify_end()
                .child(th(if open { "Open for" } else { "Time to done" })),
        );
    let mut rows = vec![out];
    let key = if open {
        "requests.open.all"
    } else {
        "requests.done.all"
    };
    let shown = if p.s.open.contains(key) {
        orders.len()
    } else {
        first
    };
    for o in orders.iter().take(shown) {
        let title = o
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string);
        let title = title
            .or_else(|| p.page.order(&o.order))
            .unwrap_or_else(|| "Untitled request".into());
        let mut said = text(title.clone())
            .font(xs().lh(20.0))
            .color(t.text)
            .truncate()
            .min_w(0.0)
            .help_when_truncated(title.clone());
        if let Some(bot) = o.bot.clone() {
            let message = o.message.clone();
            said = said
                .key(format!("requests/{}/{open}", o.order))
                .role("link")
                .label(title)
                .focusable(true)
                .cursor(Cursor::Pointer)
                .hover_group()
                .group_color(t.link)
                .on_press(move |s: &mut App, _: &mut Tx| s.open_chat(bot.clone(), message.clone()));
        }
        let whose = o
            .bot
            .as_ref()
            .map(|b| super::bot_title(s, b))
            .unwrap_or_else(|| "—".into());
        let at = if open {
            o.asked
        } else {
            o.done.unwrap_or(o.asked)
        };
        let opened = matches!(o.basis, Some(Basis::Opened));
        let mut time = col()
            .items_end()
            .child(text(ms(o.took)).font(xs().lh(20.0)).color(t.text).nowrap());
        if opened {
            time = time
                .child(
                    text("From opening")
                        .font(theme::xs())
                        .color(t.quiet)
                        .nowrap(),
                )
                .help("Timed from when the lead opened the request");
        }
        out = line()
            .role("row")
            .child(name().child(said))
            .children(all.then(|| {
                cell(bot).child(
                    text(whose)
                        .font(xs().lh(20.0))
                        .color(t.quiet)
                        .truncate()
                        .min_w(0.0),
                )
            }))
            .child(
                cell(when).child(
                    text(stamp(at.0))
                        .font(xs().lh(20.0))
                        .color(t.quiet)
                        .nowrap(),
                ),
            )
            .child(cell(dur).justify_end().child(time));
        rows.push(out);
    }
    let table = col().w_full().role("table").children(rows);
    let rest = (shown < orders.len()).then(|| {
        let label = format!(
            "Show all {}{}",
            orders.len(),
            if open { " open" } else { "" }
        );
        let press = move |s: &mut App| s.screens.factory.toggle(key);
        row().child(Button::new(t, p.still, key, label, Kind::Quiet, press).build())
    });
    std::iter::once(table).chain(rest).collect()
}

/// How the times are counted, for the dialog.
pub fn about(page: &super::page::Page) -> Option<Vec<String>> {
    let r = page.data.requests.as_ref()?;
    let opened = match r.from_opened {
        0 => String::new(),
        n => format!("{n} of the completed requests used the opening time. "),
    };
    Some(vec![
        "Counts until the lead marked it done. Stored records do not show when a result was checked in the real \
         product."
            .into(),
        format!(
            "{} in this range, {} still open. {opened}“From opening” means the clock starts when the lead opened the \
             request because the time you asked is unknown.",
            plural(r.done, "completed request"),
            r.open
        ),
        "Cancelled requests include unfinished work on archived bots. Requests between bots, automations and scheduled \
         checks are excluded from timing. Pull requests you label for the merge train still count."
            .into(),
        "The median is the middle time. The slowest tenth (p90, nearest rank) is the slowest completed request when \
         fewer than ten finished. Comparisons use the preceding period of the same length."
            .into(),
    ])
}
