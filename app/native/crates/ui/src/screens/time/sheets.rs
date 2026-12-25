//! The two side sheets: the steps behind a row or a finding, one a line, and what an agent said and ran around one.

use std::collections::HashSet;
use std::sync::Arc;

use link::calls::time::{Ask, At, List as Sent, PAGE, Pick, Said, Status, Step, Want, Window};
use link::conn::CallError;
use rune::{Cursor, Cx, El, GrowthSpec, ScrollSpec, Tx, col, el, row, text};

use super::format::{dur, plural, stamp};
use super::words::{self, Names};
use super::{Steps, follow, leads};
use crate::State as App;
use crate::kit::{Kind, Sheet, button, sheet, sheet_room};
use crate::screens::factory::why;
use crate::theme::{self, Theme, Weight, radius};
use crate::words::{clock, day};

pub struct List {
    of: Steps,
    want: Want,
    pick: Pick,
    answer: Option<Result<Rows, CallError>>,
}

struct Rows {
    sent: Arc<Sent>,
    /// Those of them the row counts.
    at: Vec<usize>,
    days: bool,
    /// What the ones still going run to.
    until: i64,
}

impl List {
    pub fn asked(&self, want: &Want, pick: &Pick) -> bool {
        self.want == *want && self.pick == *pick
    }

    pub fn take(&mut self, answer: Result<Arc<Sent>, CallError>, now: i64) {
        let end = self.want.until.unwrap_or(now).min(now);
        self.answer = Some(answer.map(|sent| Rows::of(sent, &self.of, end)));
    }
}

impl Rows {
    fn of(sent: Arc<Sent>, of: &Steps, until: i64) -> Rows {
        let steps = &sent.steps;
        let named = |s: &Step| {
            let check = s.extra.as_ref().and_then(|e| e.check.as_ref());
            of.label
                .as_ref()
                .is_none_or(|l| s.label.as_ref() == Some(l))
                && of.check.as_ref().is_none_or(|c| check == Some(c))
        };
        // An older workspace narrows by rule and kind alone.
        let ids: HashSet<u64> = of.ids.iter().copied().collect();
        let keep = |s: &Step| match ids.is_empty() {
            true => named(s),
            false => ids.contains(&s.id),
        };
        let kept = steps.iter().enumerate().filter(|(_, s)| keep(s));
        let mut at: Vec<usize> = kept.map(|(i, _)| i).collect();
        // They don’t come in the order they happened.
        at.sort_by_key(|&i| steps[i].start);
        let ends = [at.first(), at.last()].map(|i| i.map(|i| day(steps[*i].start)));
        Rows {
            days: ends[0] != ends[1],
            at,
            until,
            sent,
        }
    }

    fn count(&self, narrowed: bool) -> String {
        let n = plural(self.at.len() as u32, "step");
        let n = match (self.sent.more, narrowed) {
            (false, _) => n,
            (true, false) => format!("{n}, the first the workspace sent; there may be more"),
            (true, true) => format!("{n} among the first {PAGE} of this kind; there may be more"),
        };
        match self.sent.every_role {
            true => format!(
                "{n}. They cover every role: this workspace can’t list one role’s yet"
            ),
            false => n,
        }
    }
}

pub struct Around {
    pub at: At,
    pub answer: Option<Result<Arc<Window>, CallError>>,
}

/// Lists the steps behind a row or a finding.
pub fn open(s: &mut App, of: Steps) {
    let page = &mut s.screens.time;
    let Some(show) = &page.show else {
        return;
    };
    let before = show.before.filter(|_| of.before);
    let want = before.map_or_else(|| show.want.clone(), |span| show.want.over(span));
    let pick = Pick {
        rule: of.rule.clone(),
        kinds: of.kinds.clone(),
        label: of.label.clone(),
        check: of.check.clone(),
        ids: of.ids.clone(),
    };
    page.list = Some(List {
        of,
        want: want.clone(),
        pick: pick.clone(),
        answer: None,
    });
    s.send(Ask::List(want, pick).into());
}

/// Lists steps that are here already.
pub fn known(s: &mut App, of: Steps, steps: Vec<Step>, until: i64) {
    let page = &mut s.screens.time;
    let Some(want) = page.show.as_ref().map(|s| s.want.clone()) else {
        return;
    };
    let sent = Sent {
        steps,
        ..Sent::default()
    };
    let rows = Rows::of(Arc::new(sent), &of, until);
    page.list = Some(List {
        pick: Pick::default(),
        of,
        want,
        answer: Some(Ok(rows)),
    });
}

fn quiet(t: &Theme, words: impl Into<String>, room: f32) -> El {
    text(words.into())
        .font(theme::md())
        .color(t.quiet)
        .wrap()
        .max_w(room)
}

fn told(t: &Theme, body: El) -> El {
    let _ = t;
    row().px(16.0).py(8.0).child(body)
}

pub fn list(_: &App, list: &List, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let room = sheet_room(cx.window_size().0);
    let body = match &list.answer {
        None => told(
            t,
            quiet(t, "Asking the workspace for these steps…", room).role("status"),
        ),
        Some(Err(e)) => told(t, quiet(t, why(e), room).color(t.danger).role("alert")),
        Some(Ok(rows)) if rows.at.is_empty() => {
            let narrowed = list.of.narrows();
            let words = match rows.sent.more && narrowed {
                true => "None among the first steps the workspace sent; there are more it didn’t.",
                false => "No steps in this period.",
            };
            told(t, quiet(t, words, room))
        }
        Some(Ok(rows)) => {
            let narrowed = list.of.narrows();
            let version = (rows.at.len(), rows.until, room.to_bits());
            let scroll = col()
                .key("time.list")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .px(8.0)
                .pb(16.0)
                .scroll(ScrollSpec::default())
                .growth(GrowthSpec::default())
                .virtual_rows(
                    rows.at.len(),
                    28.0,
                    |s: &App, i| {
                        let id = held(s).and_then(|(r, _)| Some(r.sent.steps[*r.at.get(i)?].id));
                        format!("time.step/{}", id.unwrap_or(0)).into()
                    },
                    move |s: &App, i| {
                        let Some((rows, own)) = held(s) else {
                            return el();
                        };
                        let Some(step) = rows.at.get(i).map(|i| &rows.sent.steps[*i]) else {
                            return el();
                        };
                        one(t, step, rows, own, &s.screens.time.names, room)
                    },
                )
                .virtual_rows_version(version)
                .virtual_overscan(1.0, 0.5);
            let count = quiet(t, rows.count(narrowed), room).font(theme::xs());
            col()
                .w_full()
                .h_full()
                .child(row().px(16.0).pb(8.0).child(count))
                .child(scroll)
        }
    };
    let title = list.of.title.clone();
    let sheet_of = Sheet {
        title,
        words: None,
        body,
        foot: Vec::new(),
    };
    sheet(cx, "time.steps", sheet_of, |s: &mut App, _: &mut Tx| {
        s.screens.time.list = None;
    })
}

fn held(s: &App) -> Option<(&Rows, bool)> {
    let list = s.screens.time.list.as_ref()?;
    Some((list.answer.as_ref()?.as_ref().ok()?, list.of.own))
}

fn one(t: &'static Theme, step: &Step, rows: &Rows, own: bool, names: &Names, room: f32) -> El {
    let xs = || theme::xs().features("'tnum' 1");
    let time = if rows.days { 96.0 } else { 44.0 };
    let at = if rows.days {
        stamp(step.start)
    } else {
        clock(step.start, true)
    };
    let ms = words::took(step, rows.until);
    let counts = words::own(step).filter(|_| own);
    let took = match counts {
        Some(ms) => dur(ms),
        None => words::inexact(step, names, false, ms).0,
    };
    let exit = step
        .exit
        .map_or(String::new(), |code| format!("exit {code}"));
    let cell = |words: String, wide: f32, ink| {
        let words = text(words).font(xs()).color(ink).truncate().min_w(0.0);
        row().w(wide).child(words)
    };
    let failed = if step.status == Status::Failed {
        t.danger
    } else {
        t.quiet
    };
    let (title, mono) = words::title(step);
    let font = if mono {
        theme::sm().mono()
    } else {
        theme::sm()
    };
    let lane = if room < 400.0 { 64.0 } else { 88.0 };
    let title = text(title.clone())
        .font(font)
        .color(t.text)
        .truncate()
        .min_w(0.0)
        .grow(1.0)
        .flex_basis(0.0)
        .help_when_truncated(title);
    let first = row()
        .w_full()
        .h(28.0)
        .items_center()
        .gap(8.0)
        .child(cell(at, time, t.quiet))
        .child(cell(took, 64.0, t.text))
        .children((!exit.is_empty()).then(|| cell(exit, 44.0, failed)))
        .child(cell(names.lane(step), lane, t.quiet))
        .child(title);
    let waited = words::waited(step).map(|w| match step.end {
        None => format!("{w} · still waiting"),
        Some(_) => w,
    });
    let rest = counts.map(|_| {
        format!(
            "of {}: the rest overlapped other steps, which count it",
            dur(ms)
        )
    });
    let more = [waited, rest].into_iter().flatten().map(|w| {
        text(w)
            .font(theme::xs())
            .color(t.quiet)
            .wrap()
            .max_w(room - time - 8.0)
    });
    let more: Vec<El> = more.collect();
    let below = (!more.is_empty()).then(|| col().pl(time + 8.0).pb(4.0).children(more));
    let line = col()
        .w_full()
        .px(8.0)
        .radius(radius::SM)
        .child(first)
        .children(below);
    if !leads(step) {
        return line;
    }
    let to = step.clone();
    line.role("button")
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .cursor(Cursor::Pointer)
        .hover(t.hover)
        .on_press(move |s: &mut App, tx: &mut Tx| follow(s, &to, tx))
}

pub fn around(s: &App, around: &Around, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let room = sheet_room(cx.window_size().0);
    let page = &s.screens.time;
    let who = match page.names.agents.get(&around.at.thread) {
        _ if page.names.leads.contains(&around.at.thread) => "The lead".to_string(),
        Some(a) => format!("{}: {}", words::capital(words::role(&a.role)), a.name),
        None => "An agent".to_string(),
    };
    let body = match &around.answer {
        None => told(
            t,
            quiet(
                t,
                "Asking the machine for this part of the transcript…",
                room,
            )
            .role("status"),
        ),
        Some(Err(e)) => told(t, quiet(t, why(e), room).color(t.danger).role("alert")),
        Some(Ok(w)) => match w.focus {
            None => {
                let gone = "That machine no longer has this item: its session was cleaned up. The step’s timings still \
                            stand.";
                told(t, quiet(t, gone, room))
            }
            Some(focus) => col()
                .key("time.around")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .px(8.0)
                .pb(16.0)
                .gap(4.0)
                .scroll(ScrollSpec::default())
                .children(w.items.iter().enumerate().map(|(i, said)| {
                    let on = i == focus as usize;
                    let item = item(t, said, on, room);
                    if !on {
                        return item;
                    }
                    item.key("time.around/focus")
                        .on_mount(|_: &mut App, tx: &mut Tx| {
                            tx.scroll_into_view_in("time.around", "time.around/focus");
                        })
                })),
        },
    };
    let order = page.order.as_deref().and_then(|id| page.names.order(id));
    let foot = order.map(|(_, bot)| {
        let bot = bot.clone();
        let open = move |s: &mut App| {
            s.screens.time.around = None;
            s.open_chat(bot.clone(), None);
        };
        button(
            cx,
            "time.around.chat",
            "Open the chat",
            Kind::Secondary,
            open,
        )
        .build()
    });
    let words =
        format!("{who}: what was said and run around the step you picked, which is marked.");
    let sheet_of = Sheet {
        title: "Transcript".into(),
        words: Some(words),
        body,
        foot: foot.into_iter().collect(),
    };
    sheet(
        cx,
        "time.transcript",
        sheet_of,
        |s: &mut App, _: &mut Tx| {
            s.screens.time.around = None;
        },
    )
}

fn item(t: &'static Theme, said: &Said, on: bool, room: f32) -> El {
    let xs = || theme::xs().features("'tnum' 1");
    let room = room - 56.0;
    let (at, body) = match said {
        Said::Words {
            at, text: words, ..
        } => {
            let who = text(words::speaker(said).to_string())
                .font(xs())
                .color(t.quiet);
            let words = text(words.clone())
                .font(theme::md())
                .color(t.text)
                .wrap()
                .max_w(room);
            (at.0, col().child(who).child(words))
        }
        Said::Ran { at, what } => {
            let ran = text(what.summary.clone())
                .font(theme::sm().mono())
                .color(t.text)
                .wrap()
                .max_w(room - 56.0);
            let ink = if what.failed { t.danger } else { t.quiet };
            let exit = what
                .exit
                .map(|code| text(format!("exit {code}")).font(xs()).color(ink).nowrap());
            let tail = what.tail.as_ref().filter(|_| on).map(|tail| {
                let tail = text(tail.clone())
                    .font(theme::sm().mono())
                    .color(t.quiet)
                    .wrap()
                    .max_w(room - 16.0);
                row()
                    .w_full()
                    .py(4.0)
                    .px(8.0)
                    .radius(radius::XS)
                    .fill(t.bg)
                    .child(tail)
            });
            let first = row()
                .w_full()
                .gap(8.0)
                .child(ran)
                .child(el().grow(1.0))
                .children(exit);
            (at.0, col().gap(4.0).child(first).children(tail))
        }
    };
    let line = row()
        .w_full()
        .items_start()
        .gap(12.0)
        .padding(8.0)
        .radius(radius::SM)
        .child(
            row()
                .w(44.0)
                .child(text(clock(at, true)).font(xs().medium()).color(t.quiet)),
        )
        .child(body.grow(1.0).flex_basis(0.0).min_w(0.0));
    if on {
        line.fill(t.selected).border(1.0, t.hairline)
    } else {
        line
    }
}
