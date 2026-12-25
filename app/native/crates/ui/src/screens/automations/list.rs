//! The bot's automations and watchers, and what is asked before one goes.

use link::calls::automations::{Ask, Automation, Kind, List, State as RunState, fresh};
use link::model::BotId;
use rune::{Cx, El, Tx, text};

use super::form::{self, Form, Watcher};
use super::{Address, CHECK_IN, Deleting, Doing, Open, What, act, mine, pause, run, show_runs, words};
use crate::State as App;
use crate::kit::menu::{Item, item};
use crate::kit::{self, Dialog, Kind as Look, Selects, dialog};
use crate::screens::settings::parts::{
    Entry, Leaf, Tone, add_button, card, entry, leaf, list, live, more_button, note, notice, setting, words_button,
};
use crate::screens::settings::{admin, bot};
use crate::theme;

const ADD: &str = "automations.add";
const ADD_WATCHER: &str = "automations.watch";
/// How long a button says "Copied".
const COPIED_MS: i64 = 2000;
const ADMINS: &str = "Only admins can change this.";

/// The time the page goes by: a picture's own, or now.
pub(super) fn now(s: &App) -> i64 {
    s.shell.now.unwrap_or_else(crate::now)
}

pub(super) fn key(id: &str) -> String {
    format!("automation.{id}")
}

pub(super) fn checks_in(a: &Automation) -> bool {
    a.watch.as_ref().is_some_and(|w| w.kind == Kind::CheckIn)
}

pub(super) fn page(s: &App, cx: &mut Cx<App>, of: &BotId) -> Leaf {
    let it = &s.screens.automations;
    let own = it.addresses.iter().filter(|a| a.bot == *of);
    let made: Vec<El> = own.map(|a| address(cx, a)).collect();
    leaf().children(made).child(watching(s, cx)).child(automations(s, cx))
}

fn retry(s: &mut App) {
    let of = mine(s).of.clone();
    s.send(Ask::Show(of).into());
}

fn zone(s: &App) -> String {
    let last = s.screens.automations.list.last.as_ref();
    last.map(|l| l.zone.clone()).unwrap_or_default()
}

/// A webhook's address, which nothing shows again.
fn address(cx: &mut Cx<App>, it: &Address) -> El {
    let until = it.copied + COPIED_MS;
    let copied = cx.unix_ms() < until;
    if copied {
        cx.wake_at_unix(until);
    }
    let (id, url) = (it.id.clone(), it.url.clone());
    let copy = move |s: &mut App, tx: &mut Tx| {
        tx.copy(&url);
        let of = mine(s).addresses.iter_mut().find(|a| a.id == id);
        if let Some(a) = of {
            a.copied = crate::now();
        }
    };
    let id = it.id.clone();
    let done = move |s: &mut App| mine(s).addresses.retain(|a| a.id != id);
    let t = theme::of(cx);
    let url = text(it.url.clone()).font(theme::sm().mono()).color(t.text);
    let url = url.selects(t).wrap_anywhere();
    let key = key(&it.id);
    let label = if copied { "Copied" } else { "Copy" };
    let row = setting(cx, format!("Webhook URL for {}", it.name))
        .hint("POST to it to start a run with the request body as context. Rotate makes a new one and the old one stops working.")
        .says(Tone::Warning, "It holds a secret and is shown only now: copy it.")
        .control(kit::button(cx, format!("{key}.copy"), label, Look::Primary, copy))
        .control(kit::button(cx, format!("{key}.kept"), "Done", Look::Secondary, done))
        .below(url);
    card(cx, "Webhook URL").child(row).into()
}

fn watching(s: &App, cx: &mut Cx<App>) -> El {
    let it = &s.screens.automations;
    let last = it.list.last.as_ref();
    let can = last.and_then(|l| l.watchable.as_deref());
    let kinds = last.map(|l| words::offered(can, &l.automations)).unwrap_or_default();
    let may = live(s) && !kinds.is_empty();
    let begin = move |s: &mut App| {
        let zone = zone(s);
        let mine = mine(s);
        mine.watcher = Watcher::new(kinds.clone(), zone);
        mine.open = Open::Watch;
    };
    let rows = it.list.view(s, cx, "its watchers", retry, |l: &List| {
        let mut rows = l.automations.iter().filter(|a| a.watch.is_some() && !checks_in(a)).peekable();
        if rows.peek().is_none() {
            return vec![note(cx, "Nothing watched yet.")];
        }
        vec![list("Watchers", rows.map(|a| watcher(s, cx, l, a)).collect::<Vec<_>>())]
    });
    let mut out = card(cx, "Watching").hint(words::watching(can));
    if admin(s) {
        out = out.aside(add_button(cx, ADD_WATCHER, "New watcher", may, begin));
    }
    out.children(rows).into()
}

/// What came of the last press on it.
fn echoed(s: &App, cx: &Cx<App>, id: &str, row: Entry) -> Entry {
    match s.screens.automations.echo.get(id) {
        None => row,
        Some((false, why)) => row.below(notice(cx, Tone::Danger, why, None)),
        Some((true, says)) => {
            let t = theme::of(cx);
            row.below(text(says.clone()).font(theme::sm()).color(t.quiet).wrap().role("status"))
        }
    }
}

fn working(a: &Automation) -> bool {
    a.last.as_ref().is_some_and(|r| r.state == RunState::Running)
}

fn edits(s: &mut App, id: &str) {
    let (zone, now) = (zone(s), now(s));
    let mine = mine(s);
    let Some(a) = mine.find(id).cloned() else {
        return;
    };
    if a.watch.is_some() {
        mine.watcher = Watcher::of(&a);
        mine.open = Open::Watch;
    } else {
        mine.form = Form::of(&a, zone, now);
        mine.open = Open::Edit;
    }
}

fn asks(s: &mut App, id: &str, what: What) {
    let mine = mine(s);
    let Some(name) = mine.find(id).map(|a| a.name.clone()) else {
        return;
    };
    mine.deleting = Some(Deleting {
        id: id.into(),
        name,
        what,
        error: None,
    });
}

/// A row of a menu that does `run` with this automation.
fn does(label: &str, id: &str, off: bool, run: fn(&mut App, &str)) -> Item {
    let id = String::from(id);
    item(label, move |s: &mut App, _| run(s, &id)).disabled(off).into()
}

fn watcher(s: &App, cx: &Cx<App>, l: &List, a: &Automation) -> El {
    let it = &s.screens.automations;
    let row = key(&a.id);
    let mut out = entry(cx, &row, &a.name).line(words::watcher(a, &l.zone));
    if working(a) {
        out = out.state("Looking", Tone::Accent);
    }
    out = echoed(s, cx, &a.id, out);
    if admin(s) {
        let (id, on) = (a.id.clone(), !it.paused(a));
        let toggle = move |s: &mut App| pause(s, &id, on);
        let off = !live(s) || matches!(it.is(&a.id), Some(d) if !matches!(d, Doing::Pause(_)));
        out = out.control(kit::switch(cx, format!("{row}.on"), format!("Watch {}", a.name), on, off, toggle));
    }
    let id = a.id.clone();
    let more = more_button(cx, format!("{row}.more"), &a.name, move |s| {
        let off = busy(s, &id);
        let mut out = vec![does("Look now", &id, off, run)];
        if admin(s) {
            out.push(does("Edit", &id, off, edits));
        }
        out.push(does("Runs", &id, !live(s), show_runs));
        if admin(s) {
            out.push(Item::Line);
            out.push(delete(&id, off, |s, id| asks(s, id, What::Watcher)));
        }
        out
    });
    out.control(more).into()
}

fn delete(id: &str, off: bool, run: fn(&mut App, &str)) -> Item {
    let id = String::from(id);
    item("Delete…", move |s: &mut App, _| run(s, &id)).danger().disabled(off).into()
}

/// Nothing can be asked of it now.
fn busy(s: &App, id: &str) -> bool {
    !live(s) || s.screens.automations.is(id).is_some()
}

fn automations(s: &App, cx: &mut Cx<App>) -> El {
    let it = &s.screens.automations;
    let name = bot(s).map_or("This bot", |b| &b.title);
    let rows = it.list.view(s, cx, "its automations", retry, |l: &List| {
        let own = || l.automations.iter().filter(|a| a.watch.is_none());
        let there = l.automations.iter().find(|a| checks_in(a));
        let mut out: Vec<El> = match there {
            Some(a) => vec![check_in(s, cx, l, a)],
            None if admin(s) => vec![no_check_in(s, cx)],
            None => Vec::new(),
        };
        out.extend(own().map(|a| automation(s, cx, l, a)));
        if there.is_none() && own().next().is_none() {
            let says = note(cx, format!("{name} has no automations yet."));
            if out.is_empty() {
                return vec![says];
            }
            return vec![list("Automations", out), says];
        }
        vec![list("Automations", out)]
    });
    let mut out = card(cx, "Automations").reveal("automations.list");
    if admin(s) {
        let can = live(s) && it.list.last.is_some();
        out = out.aside(add_button(cx, ADD, "New automation", can, begin));
    } else {
        out = out.intro(ADMINS);
    }
    out.children(rows).into()
}

fn begin(s: &mut App) {
    let (zone, now) = (zone(s), now(s));
    let mine = mine(s);
    mine.form = Form::new(zone, now);
    mine.open = Open::Edit;
}

fn add_check_in(s: &mut App) {
    let zone = zone(s);
    let mine = mine(s);
    let Some(of) = mine.of.clone() else { return };
    mine.echo.remove(CHECK_IN);
    // The same request until it is there: tried again after a lost answer, it isn't added twice.
    let id = mine.adding().map_or_else(fresh, String::from);
    if mine.adding().is_none() {
        mine.check_in.push((of.clone(), id.clone()));
    }
    let new = form::check_in(id, &zone);
    act(s, &new.id.clone(), Doing::CheckIn, Ask::Create(of, new));
}

/// Until the bot has one, turning it on makes it.
fn no_check_in(s: &App, cx: &Cx<App>) -> El {
    let it = &s.screens.automations;
    let on = it.adding().is_some() && !it.echo.contains_key(CHECK_IN);
    let add = kit::switch(cx, "automations.checkin.on", words::CHECK_IN, on, on || !live(s), add_check_in);
    let row = entry(cx, "automations.checkin", words::CHECK_IN)
        .hint(words::CHECK_IN_ABOUT)
        .line("Once a day, the lead offers to pick up what waits.")
        .control(add);
    echoed(s, cx, CHECK_IN, row).into()
}

fn check_in(s: &App, cx: &Cx<App>, l: &List, a: &Automation) -> El {
    let it = &s.screens.automations;
    // Its name in the search's words, whichever it has.
    let row = "automations.checkin";
    let on = !it.paused(a);
    let said = Automation {
        paused: !on,
        ..a.clone()
    };
    let mut out = entry(cx, row, words::CHECK_IN).hint(words::CHECK_IN_ABOUT);
    let line = words::check_in(&said, &l.zone, now(s), cx.uses_24_hour_time());
    if !line.is_empty() {
        out = out.line(line);
    }
    out = echoed(s, cx, &a.id, out);
    if admin(s) {
        let id = a.id.clone();
        let toggle = move |s: &mut App| pause(s, &id, on);
        let off = !live(s) || matches!(it.is(&a.id), Some(d) if !matches!(d, Doing::Pause(_)));
        out = out.control(kit::switch(cx, format!("{row}.on"), words::CHECK_IN, on, off, toggle));
    }
    let id = a.id.clone();
    let more = more_button(cx, format!("{row}.more"), words::CHECK_IN, move |s| {
        let off = busy(s, &id);
        let mut out = Vec::new();
        let there = s.screens.automations.find(&id);
        if there.is_some_and(|a| !a.paused) {
            out.push(does("Check in now", &id, off, run));
        }
        out.push(does("Runs", &id, !live(s), show_runs));
        if admin(s) {
            out.push(Item::Line);
            out.push(delete(&id, off, |s, id| asks(s, id, What::CheckIn)));
        }
        out
    });
    out.control(more).into()
}

fn automation(s: &App, cx: &Cx<App>, l: &List, a: &Automation) -> El {
    let row = key(&a.id);
    let paused = s.screens.automations.paused(a);
    let mut out = entry(cx, &row, &a.name);
    out = match (working(a), a.done, paused) {
        (true, ..) => out.state("Running", Tone::Accent),
        (_, Some(_), _) => out.state("Done", Tone::Success),
        (.., true) => out.state("Paused", Tone::Quiet),
        _ => out,
    };
    let said = Automation {
        paused,
        ..a.clone()
    };
    out = out
        .line(words::triggers(a, &l.zone))
        .line(words::runs(&said, &l.zone, now(s), cx.uses_24_hour_time()));
    out = echoed(s, cx, &a.id, out);
    let (id, of) = (a.id.clone(), a.id.clone());
    let going = s.screens.automations.is(&a.id) == Some(&Doing::Run);
    let runs = kit::button(cx, format!("{row}.run"), "Run now", Look::Secondary, move |s: &mut App| run(s, &id));
    let runs = runs.busy(going).disabled(busy(s, &a.id)).build().label(format!("Run {} now", a.name));
    let shows = move |s: &mut App| show_runs(s, &of);
    let shows = words_button(cx, format!("{row}.runs"), "Runs", Tone::Quiet, live(s), shows);
    let shows = shows.label(format!("{}: runs", a.name));
    out = out.control(runs).control(shows);
    if !admin(s) {
        return out.into();
    }
    let id = a.id.clone();
    let more = more_button(cx, format!("{row}.more"), &a.name, move |s| {
        let off = busy(s, &id);
        let Some(a) = s.screens.automations.find(&id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        // One that ran its once has nothing to pause.
        if a.paused {
            out.push(does("Resume", &id, off, |s, id| pause(s, id, false)));
        } else if a.done.is_none() {
            out.push(does("Pause", &id, off, |s, id| pause(s, id, true)));
        }
        out.push(does("Edit", &id, off, edits));
        if a.webhook {
            let rotate = |s: &mut App, id: &str| act(s, id, Doing::Rotate, Ask::Rotate(id.into()));
            out.push(does("Rotate webhook URL", &id, off, rotate));
        }
        out.push(Item::Line);
        out.push(delete(&id, off, |s, id| asks(s, id, What::Automation)));
        out
    });
    out.control(more).into()
}

/// Asks before one goes.
pub(super) fn deleting(s: &App, cx: &mut Cx<App>, it: &Deleting) -> El {
    let busy = s.screens.automations.is(&it.id).is_some();
    let close = |s: &mut App| {
        let mine = mine(s);
        let going = mine.deleting.as_ref().is_some_and(|d| mine.doing.contains_key(&d.id));
        if !going {
            mine.deleting = None;
        }
    };
    let go = |s: &mut App| {
        let Some(it) = &mut mine(s).deleting else {
            return;
        };
        it.error = None;
        let id = it.id.clone();
        act(s, &id, Doing::Delete, Ask::Delete(id.clone()));
    };
    let (title, words) = match it.what {
        What::Watcher => (
            format!("Stop watching {}?", it.name),
            "It stops looking, and its run history goes. What it said in the chat stays.",
        ),
        What::Automation => (
            format!("Delete {}?", it.name),
            "Its schedule and webhook stop, and its run history goes. Orders its runs opened stay.",
        ),
        What::CheckIn => (
            "Delete the daily check-in?".into(),
            "The lead stops offering, and the history of its check-ins goes. The switch only pauses it.",
        ),
    };
    let keep = kit::button(cx, "automations.delete.keep", "Keep it", Look::Secondary, close);
    let sure = kit::button(cx, "automations.delete.sure", "Delete", Look::Danger, go);
    let d = Dialog {
        title,
        words: Some(words.into()),
        body: it.error.iter().map(|why| notice(cx, Tone::Danger, why, None)).collect(),
        foot: vec![
            keep.disabled(busy).into(),
            sure.busy(busy).disabled(!live(s)).into(),
        ],
        width: 520.0,
    };
    dialog(cx, "automations.delete", d, close)
}

/// The line of an editor's foot: its button, "Cancel", and why it isn't saved.
pub(super) fn foot(
    s: &App,
    cx: &mut Cx<App>,
    id: &str,
    label: &str,
    error: Option<&String>,
    save: fn(&mut App),
) -> El {
    let saving = s.screens.automations.is(id).is_some();
    let label = if saving { "Saving…" } else { label };
    let save = kit::button(cx, "automations.save", label, Look::Primary, save);
    let cancel = words_button(cx, "automations.cancel", "Cancel", Tone::Quiet, !saving, super::back);
    let buttons = rune::row()
        .w_full()
        .gap(8.0)
        .child(save.busy(saving).disabled(!live(s)).build())
        .child(cancel);
    let why = error.map(|why| notice(cx, Tone::Danger, why, None));
    rune::col().w_full().gap(12.0).pt(8.0).pb(8.0).children(why).child(buttons)
}
