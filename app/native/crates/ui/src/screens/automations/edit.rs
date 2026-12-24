//! Making an automation, or changing one: what it does, on which schedule, and its webhook.

use link::calls::automations::Ask;
use rune::{Cx, El, col, row};

use super::form::{At, REPEATS, Repeat};
use super::{Doing, Open, act, back, cron, list, mine, words};
use crate::State as App;
use crate::kit::field::{Field, field};
use crate::kit::said;
use crate::screens::settings::parts::{Leaf, Tone, card, choice, leaf, switch_row, words_button};
use crate::theme;

const ABOUT: &str = "Something the lead does on a schedule or from a webhook. Reviews and approvals still apply. A run \
     missed while the workspace is down runs once when it is back.";
/// Monday first.
const WEEK: [(usize, &str); 7] = [(1, "Mon"), (2, "Tue"), (3, "Wed"), (4, "Thu"), (5, "Fri"), (6, "Sat"), (0, "Sun")];

fn save(s: &mut App) {
    let mine = mine(s);
    let form = &mut mine.form;
    (form.tried, form.error) = (true, None);
    let id = form.id().to_string();
    let (ask, name) = match &form.was {
        Some(was) => {
            let Ok(edit) = form.changes(was) else { return };
            if edit == Default::default() {
                mine.open = Open::List;
                return;
            }
            (Ask::Update(id.clone(), edit), was.name.clone())
        }
        None => {
            let (Ok(new), Some(bot)) = (form.made(), mine.of.clone()) else {
                return;
            };
            let name = new.name.clone();
            (Ask::Create(bot, new), name)
        }
    };
    act(s, &id, Doing::Save(name), ask);
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let form = &s.screens.automations.form;
    let tried = |why: Option<String>| why.filter(|_| form.tried);
    let mut name = field(cx, "automations.name", "Name", &form.name, |s| &mut mine(s).form.name)
        .placeholder("Weekly dependency check")
        .error(tried(form.wrong_name()))
        .on_submit(|s, _| save(s));
    if form.was.is_none() {
        name = name.autofocus();
    }
    let prompt = field(cx, "automations.prompt", "Prompt", &form.prompt, |s| &mut mine(s).form.prompt)
        .rows(4, 14)
        .placeholder("Check the dependencies for updates and open one PR with the safe ones.")
        .error(tried(form.wrong_prompt()));
    let texts = col().w_full().gap(16.0).py(8.0).child(name.build()).child(prompt.build());
    let mut timed = switch_row(cx, "automations.scheduled", "On a schedule", form.scheduled, |s: &mut App| {
        let form = &mut mine(s).form;
        form.scheduled = !form.scheduled;
    });
    if form.scheduled {
        timed = timed.below(schedule(s, cx));
    }
    let webhook = switch_row(cx, "automations.webhook", "Webhook", form.webhook, |s: &mut App| {
        let form = &mut mine(s).form;
        form.webhook = !form.webhook;
    });
    let has = form.was.as_ref().is_some_and(|a| a.webhook);
    let webhook = match (has, form.webhook) {
        (false, true) => webhook.line("A URL to POST to, shown once when you save."),
        (true, false) => webhook.says(Tone::Warning, "Off removes its URL when you save."),
        _ => webhook.hint("A URL to POST to: a run starts with the request body as context."),
    };
    let label = if form.was.is_some() { "Save" } else { "Create" };
    let card = card(cx, "What it does and when")
        .hint(ABOUT)
        .child(texts)
        .child(timed)
        .child(webhook)
        .child(list::foot(s, cx, form.id(), label, form.error.as_ref(), save));
    let title = form.was.as_ref().map_or("New automation".into(), |a| format!("Edit {}", a.name));
    let from = form.was.as_ref().map_or("automations.add".into(), |a| list::key(&a.id));
    leaf().title(title).back("Automations", from, |s, _| back(s)).child(card)
}

/// How it repeats, with the few fields that way needs, and what it comes to in words.
fn schedule(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let form = &s.screens.automations.form;
    let picked = form.schedule();
    let wrong = |at: At| match &picked {
        Err((on, why)) if *on == at => Some(why.clone()),
        _ => None,
    };
    let time = |label| {
        let time = field(cx, "automations.time", label, &form.time, |s| &mut mine(s).form.time);
        sized(time.error(wrong(At::Time)).on_submit(|s, _| save(s)), 140.0)
    };
    let pick = |s: &mut App, repeat| mine(s).form.picks(repeat);
    let mut out = col()
        .w_full()
        .gap(12.0)
        .items_start()
        .child(choice(cx, "automations.repeat", "Repeats", &REPEATS, form.repeat, pick));
    out = match form.repeat {
        Repeat::Hour => out,
        Repeat::Day | Repeat::Weekdays => out.child(time("At")),
        Repeat::Week => {
            let pick = |s: &mut App, day| mine(s).form.weekday = day;
            out.child(choice(cx, "automations.weekday", "Day", &WEEK, form.weekday, pick)).child(time("At"))
        }
        Repeat::Once => {
            let day = field(cx, "automations.day", "Day", &form.day, |s| &mut mine(s).form.day);
            let day = sized(day.error(wrong(At::Day)).on_submit(|s, _| save(s)), 180.0);
            out.child(row().gap(12.0).items_start().child(day).child(time("At")))
        }
        Repeat::Cron => {
            let cron = field(cx, "automations.cron", "Cron", &form.cron, |s| &mut mine(s).form.cron)
                .mono()
                .describe("Minute, hour, day of month, month, day of week.")
                .error(wrong(At::Cron))
                .on_submit(|s, _| save(s));
            out.child(cron.build())
        }
    };
    // What it comes to, always with whose time it is.
    if let Ok(Some(it)) = &picked
        && let Ok(says) = words::schedule(it)
    {
        let mut says = cron::capital(&says);
        if it.at.is_some() {
            says += ". A new time runs it again.";
        }
        let line = said(t, &says, theme::sm(), t.quiet).wrap().role("status");
        out = out.child(line.key("automations.says"));
    }
    let here = s.screens.automations.list.last.as_ref().map_or("", |l| &*l.zone);
    if !here.is_empty() && here != form.zone {
        let to = String::from(here);
        let mine_now = move |s: &mut App| mine(s).form.zone = to.clone();
        let label = format!("Use your time zone ({here})");
        out = out.child(words_button(cx, "automations.zone", label, Tone::Quiet, true, mine_now).ml(-10.0));
    }
    out
}

fn sized(field: Field, width: f32) -> El {
    field.build().w(width)
}
