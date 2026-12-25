//! The last steps of the turn that runs, over the line beside the bot that says the newest one.

use link::calls::agents::{Ask, Step};
use link::conn::CallError;
use link::model::BotId;
use rune::{Align, Cx, El, Side, Tx, col, row, text};

use super::{App, Look, beside};
use crate::kit;
use crate::screens::panel::steps::{self, Label};
use crate::screens::panel::{label, spoken};
use crate::theme::{self, QUICK, Theme, radius};

const LINE: &str = "beside.line";
const PANEL: &str = "beside.steps";
/// How many are shown.
const LAST: usize = 6;
/// How long they may take to be read before a word says so in their place. Most come sooner, and then what opens is
/// already as large as it stays.
const SOON: f64 = 0.25;

#[derive(Default)]
pub(super) struct Steps {
    /// What it did, in words, oldest first; none until it is read.
    all: Option<Vec<Label>>,
    failed: Option<String>,
    /// Since when they are waited for, and whether that took long.
    asked: Option<f64>,
    late: bool,
}

impl Steps {
    /// Says whether a word is due in their place, and until when to wait for that.
    pub(super) fn tick(&mut self, now: f64) -> (bool, Option<f64>) {
        if self.late || self.all.is_some() || self.failed.is_some() {
            return (false, None);
        }
        let at = *self.asked.get_or_insert(now) + SOON;
        self.late = now >= at;
        (self.late, (!self.late).then_some(at))
    }
}

pub(super) fn close(s: &mut App) {
    if s.screens.chat.beside.steps.take().is_some() {
        s.send(Ask::Turn(false).into());
    }
}

fn read(s: &mut App) {
    s.send(Ask::Turn(true).into());
}

pub(crate) fn took(s: &mut App, bot: &BotId, got: Result<Vec<Step>, CallError>) {
    let Some(mine) = s.screens.chat.beside.steps.as_mut().filter(|_| s.open.as_ref() == Some(bot)) else {
        return;
    };
    match got {
        Ok(steps) => {
            let words = |step: Step| Some(Label { at: step.at.0, ..label(step.action.as_ref()?)? });
            let all = steps.into_iter().filter_map(words).filter(|l| !l.prose);
            *mine = Steps {
                all: Some(all.collect()),
                ..Steps::default()
            };
        }
        // Those that are known stay, paler.
        Err(why) => mine.failed = Some(why.message.trim().into()),
    }
}

/// What it did since then: what still runs last, and steps that read as one as one.
fn last(all: &[Label], since: i64) -> Vec<Label> {
    let mut of: Vec<&Label> = all.iter().filter(|l| l.at >= since).collect();
    of.sort_by_key(|l| (l.running, l.at));
    let mut rows = steps::merge(of.into_iter().cloned());
    rows.drain(..rows.len().saturating_sub(LAST));
    rows
}

/// "0:07", "12:40", "1:02:03" into the turn.
fn into_it(ms: i64) -> String {
    let s = (ms / 1000).max(0);
    match s / 3600 {
        0 => format!("{}:{:02}", s / 60, s % 60),
        h => format!("{h}:{:02}:{:02}", s % 3600 / 60, s % 60),
    }
}

/// The line as the button that opens them.
pub(super) fn opener(words: El, open: bool, t: &Theme) -> El {
    let line = row()
        .key(LINE)
        .role("button")
        .label(if open { "Hide the bot’s steps" } else { "The bot’s steps this turn" })
        .expanded(open)
        .focusable(true)
        .min_w(0.0)
        .max_w_full()
        .items_baseline()
        .ml(-8.0)
        .px(8.0)
        .py(4.0)
        .radius(radius::SM)
        .hover_fill(t.row_hover)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, 0.0, t.focus)
        .on_press(|s: &mut App, tx: &mut Tx| {
            if s.screens.chat.beside.steps.is_some() {
                close(s);
            } else {
                s.screens.chat.beside.steps = Some(Steps::default());
                read(s);
                // The clock may be old by now: the wait is timed from the next look.
                tx.wake_after_key(crate::wake::TURN, std::time::Duration::ZERO);
            }
            tx.animated();
        })
        .child(words);
    if open { line.fill(t.row_hover) } else { line }
}

pub(super) fn panel(s: &App, cx: &Cx<App>, l: &Look) -> Option<[El; 2]> {
    let b = &s.screens.chat.beside;
    let mine = b.steps.as_ref()?;
    let live = matches!(s.conn, link::model::Conn::Live { .. });
    if live && !mine.late && mine.all.is_none() && mine.failed.is_none() {
        return None;
    }
    let t = l.t;
    let note = |words: &str| text(words.to_string()).font(theme::md()).color(t.quiet).wrap().wrap_anywhere();
    let quiet = |words: &str| col().w_full().px(8.0).py(4.0).role("status").child(note(b.doing().unwrap_or(words)));
    let since = beside::since(s);
    let rows = mine.all.as_deref().zip(since).map(|(all, since)| last(all, since)).unwrap_or_default();
    let count = rows.len();
    let list = (count > 0).then(|| {
        let since = since.unwrap_or(l.now);
        let each = rows.iter().enumerate().map(|(i, step)| {
            let now = i + 1 == count && mine.failed.is_none() && live;
            let at = into_it(step.at.min(l.now) - since);
            let failed = step.failed.as_ref();
            let plain = steps::plain(&step.text);
            let said = [Some(&plain), failed, Some(&at)].into_iter().flatten().cloned().collect::<Vec<_>>();
            row()
                .key(format!("{PANEL}.{i}"))
                .role("listitem")
                .label(said.join(", "))
                .help(step.raw.clone().unwrap_or(plain))
                .w_full()
                .items_baseline()
                .justify_between()
                .gap(12.0)
                .px(8.0)
                .py(4.0)
                .child(
                    row()
                        .min_w(0.0)
                        .shrink()
                        .items_baseline()
                        .gap(6.0)
                        .child(spoken(&step.text, theme::md()).color(if now { t.text } else { t.quiet }).truncate().min_w(0.0).shrink())
                        .children(failed.map(|f| text(format!("· {f}")).font(theme::md()).color(t.danger).nowrap())),
                )
                .child(text(at).font(theme::xs().features("'tnum' 1")).color(t.faint).nowrap())
        });
        col().w_full().role("list").children(each)
    });
    let failed = mine.failed.as_ref().filter(|_| live).map(|why| {
        let head = if count == 0 { "Couldn’t read its steps." } else { "Couldn’t update its steps." };
        let again = text("Try again")
            .font(theme::Weight::medium(theme::md()))
            .color(t.text)
            .key("beside.steps.again")
            .role("button")
            .focusable(true)
            .radius(radius::XS)
            .focus_ring(2.0, 2.0, t.focus)
            .on_press(|s: &mut App, _: &mut Tx| {
                // What failed stays until there is something in its place.
                s.screens.chat.beside.steps = Some(Steps { late: true, ..Steps::default() });
                s.send(Ask::Turn(false).into());
                read(s);
            });
        col().w_full().items_start().gap(4.0).px(8.0).py(4.0).role("status").child(note(format!("{head} {why}").trim())).child(again)
    });
    let away = (!live).then(|| note("Waiting for the workspace to reconnect."));
    let away = away.map(|n| col().w_full().px(8.0).py(4.0).role("status").child(n));
    let words = (count == 0 && mine.failed.is_none() && live).then(|| {
        quiet(if mine.all.is_none() && since.is_some() { "Reading its steps…" } else { "No steps yet." })
    });
    let body = col().w(300.0).children(list).children(failed).children(words).children(away);
    let [over, card] = kit::popover(cx, PANEL, LINE, Side::Top, Align::Start, body, |s: &mut App, tx: &mut Tx| {
        close(s);
        tx.animated();
    });
    Some([over, card.label("The bot’s steps this turn").padding(6.0)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_that_come_soon_open_at_their_size_and_a_word_stands_in_for_late_ones() {
        let mut steps = Steps::default();
        assert_eq!(steps.tick(9.0), (false, Some(9.0 + SOON)));
        assert_eq!(steps.tick(9.1), (false, Some(9.0 + SOON)));
        assert_eq!(steps.tick(9.3), (true, None));
        assert_eq!(steps.tick(9.4), (false, None));
        let mut read = Steps { all: Some(Vec::new()), ..Steps::default() };
        assert_eq!(read.tick(9.0), (false, None));
    }

    #[test]
    fn the_last_six_of_this_turn_show_and_what_still_runs_is_the_last() {
        let step = |at: i64, running: bool| Label {
            text: format!("Step {at}"),
            at,
            running,
            ..Label::default()
        };
        let mut all: Vec<Label> = (1..=9).map(|at| step(at, at == 4)).collect();
        all.push(Label { text: "Step 9".into(), ..step(10, false) });
        let rows = last(&all, 3);
        assert_eq!(rows.iter().map(|l| l.at).collect::<Vec<_>>(), [5, 6, 7, 8, 9, 4]);
        assert_eq!((into_it(67_000), into_it(3_723_000)), ("1:07".into(), "1:02:03".into()));
    }
}
