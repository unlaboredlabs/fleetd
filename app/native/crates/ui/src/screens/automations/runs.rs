//! What one automation has done: each run, how it ended, and the way to it in the chat.

use link::calls::automations::{Ask, Run, State as RunState};
use link::model::BotId;
use rune::{Color, Cx, El, col, row, text};

use super::{back, list, mine, words};
use crate::State as App;
use crate::kit;
use crate::screens::settings::parts::{Leaf, card, leaf, list as listed, note};
use crate::theme::{self, QUICK, Theme, radius};

pub(super) fn page(s: &App, cx: &mut Cx<App>, bot: &BotId, id: &str, name: &str) -> Leaf {
    let retry = |s: &mut App| {
        let on = match &mine(s).open {
            super::Open::Runs { id, .. } => Some(id.clone()),
            _ => None,
        };
        s.send(Ask::Runs(on).into());
    };
    let (now, h24) = (list::now(s), cx.uses_24_hour_time());
    let rows = s.screens.automations.runs.view(s, cx, "its runs", retry, |all| {
        if all.is_empty() {
            return vec![note(cx, "No runs yet.")];
        }
        let rows = all.iter().map(|it| run(cx, bot, it, now, h24));
        vec![listed("Runs", rows)]
    });
    leaf()
        .title(format!("{name}: runs"))
        .back("Automations", list::key(id), |s, _| back(s))
        .child(card(cx, "Run history").children(rows))
}

fn tone(t: &Theme, state: &RunState) -> Color {
    match state {
        RunState::Running => t.accent,
        RunState::Done => t.success,
        RunState::Failed => t.danger,
        _ => t.quiet,
    }
}

fn run(cx: &Cx<App>, bot: &BotId, it: &Run, now: i64, h24: bool) -> El {
    let t = theme::of(cx);
    let words = |words: &str| text(words).font(theme::sm()).color(t.quiet);
    let when = words::when(it.at.0, now, h24);
    let state = words::state(&it.state);
    let color = tone(t, &it.state);
    let chip = row()
        .items_center()
        .gap(6.0)
        .child(kit::dot(color, 6.0))
        .child(text(state).font(theme::sm()).color(t.text));
    let mut note = words::said(it).unwrap_or_default();
    if let Some(cost) = words::cost(it) {
        let part = if note.is_empty() { "" } else { " · " };
        note = format!("{note}{part}{cost}");
    }
    let trigger = words::trigger(&it.trigger);
    let label = format!("{when}, {trigger}, {state}. {note}");
    let out = row()
        .key(format!("run.{}", it.id))
        .items_start()
        .gap(8.0)
        .py(5.0)
        .label(label.trim_end().to_string())
        .child(words(&when).color(t.text).w(144.0).shrink_by(0.0))
        .child(words(trigger).w(72.0).shrink_by(0.0))
        .child(col().w(88.0).shrink_by(0.0).items_start().child(chip))
        .child(words(&note).grow(1.0).min_w(0.0).wrap());
    let Some(message) = it.message.clone() else {
        return out.w_full().role("listitem");
    };
    let bot = bot.clone();
    out.role("button")
        .focusable(true)
        .hover(t.hover)
        .press(t.selected)
        .hover_motion(QUICK, QUICK)
        .radius(radius::SM)
        .focus_ring(2.0, -2.0, t.focus)
        .help("Open it in the chat")
        .px(8.0)
        .mx(-8.0)
        .on_press(move |s: &mut App| s.open_chat(bot.clone(), Some(message.clone())))
}
