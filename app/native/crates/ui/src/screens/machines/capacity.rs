//! What a machine is for, and how many agents it runs at once.

use link::calls::machines::{Act, Role, Seat, Works};
use link::model::Trouble;
use rune::{Cx, El, Tx, col, row, text};

use super::look::sentence;
use super::slider::{By, slider};
use super::{State, able, act, busy, failed, follows, list, signs};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{Tone, card, choice, live, note, notice, setting, switch_row};
use crate::theme::{self, Weight};

/// The most agents of the machine on show, as its thumb is moved.
#[derive(Default)]
pub(super) struct Slide {
    /// Where the thumb is, until the workspace has that number.
    at: Option<u64>,
    rests: Option<Rest>,
    /// The change on its way, and what it was before.
    goes: Option<Change>,
    done: Option<Change>,
}

#[derive(Clone)]
struct Change {
    act: Act,
    from: u64,
    to: u64,
    /// What was set before; none: it followed what fits.
    before: Option<u64>,
    /// It takes the change before it back: nothing is left to undo.
    back: bool,
}

/// A change by the keys is made once they rest, so that 6 to 3 is one.
enum Rest {
    Pressed,
    Until(f64),
}
const REST: f64 = 0.6;

fn agents(a: &Act) -> bool {
    matches!(a, Act::Agents { .. })
}

/// Makes a change by the keys once they rest.
pub(super) fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let slide = &mut s.screens.machines.slide;
    match slide.rests {
        None => return false,
        Some(Rest::Pressed) => {
            slide.rests = Some(Rest::Until(now + REST));
            tx.wake_after_key(crate::wake::SETTINGS, std::time::Duration::from_secs_f64(REST));
            return false;
        }
        Some(Rest::Until(at)) if now + 0.001 < at => return false,
        Some(Rest::Until(_)) => {}
    }
    apply(s);
    true
}

/// Another page: what the keys chose last still counts.
pub(super) fn leave(s: &mut App) {
    if s.screens.machines.slide.rests.is_some() {
        apply(s);
    }
    s.screens.machines.slide = Slide::default();
}

pub(super) fn done(slide: &mut Slide, act: &Act, why: Option<&Trouble>) {
    if !slide.goes.as_ref().is_some_and(|it| it.act == *act) {
        return;
    }
    let it = slide.goes.take();
    if slide.rests.is_none() {
        slide.at = None;
    }
    slide.done = it.filter(|it| why.is_none() && !it.back);
}

/// The machine on show, how many it runs at once now, and what of that is set.
fn seat(s: &App) -> Option<(String, &Seat)> {
    let mine = &s.screens.machines;
    let id = mine.on()?;
    Some((id.into(), mine.slots()?.of(id)?))
}

fn moved(s: &mut App, to: u64, by: By) {
    let mine = &mut s.screens.machines;
    mine.failed.retain(|(a, _)| !agents(a));
    let slide = &mut mine.slide;
    slide.done = None;
    slide.at = Some(to);
    slide.rests = None;
    match by {
        By::Hold => {}
        By::Drop => slide.at = None,
        By::Key => slide.rests = Some(Rest::Pressed),
        By::Let => apply(s),
    }
}

/// Where the thumb is now is what it runs from here on.
fn apply(s: &mut App) {
    let to = s.screens.machines.slide.at;
    s.screens.machines.slide.rests = None;
    let now = seat(s).map(|(_, seat)| seat.cap);
    match to.filter(|to| Some(*to) != now) {
        Some(to) => change(s, to, Some(to), false),
        None => s.screens.machines.slide.at = None,
    }
}

/// `most` none: what it fits, which is `to`.
fn change(s: &mut App, to: u64, most: Option<u64>, back: bool) {
    let Some((machine, seat)) = seat(s) else {
        return;
    };
    let (from, before) = (seat.cap, seat.set);
    let act_of = Act::Agents { machine, most };
    let slide = &mut s.screens.machines.slide;
    slide.at = Some(to);
    slide.done = None;
    slide.goes = Some(Change { act: act_of.clone(), from, to, before, back });
    act(s, act_of);
}

/// What it is for, how many agents at once, and who they sign in to Google with.
pub(super) fn cards(s: &App, cx: &Cx<App>, id: &str, name: &str) -> El {
    let mine = &s.screens.machines;
    let rows = mine.roles.view(s, cx, "what it is for", super::again, |_| match mine.works(id) {
        Some(works) => used_for(s, cx, works, name),
        None => Vec::new(),
    });
    let out = card(cx, "Roles & capacity").reveal("hub.roles").children(rows);
    match mine.works(id) {
        Some(works) if !works.agents() => out.into(),
        works => {
            let google = works.filter(|w| w.google).map(|_| signs::google(s, cx, name));
            out.child(at_once(s, cx, mine, id, name)).children(google).into()
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum For {
    Agents,
    Screens,
    Both,
}

const FOR: [(For, &str); 3] = [(For::Agents, "Agents"), (For::Screens, "Screens"), (For::Both, "Both")];

fn used_for(s: &App, cx: &Cx<App>, works: &Works, name: &str) -> Vec<El> {
    let id = works.machine.clone();
    if let Some(mac) = &works.mac {
        let on = mac.on;
        let is = |a: &Act| matches!(a, Act::Mac { .. });
        let turn = move |s: &mut App| {
            if able(s, is) {
                act(s, Act::Mac { machine: id.clone(), on: !on });
            }
        };
        let row = switch_row(cx, "mac.agents", "Agents may use this Mac", on, turn);
        let row = row.hint("Agents build iOS apps and run simulators here. It runs no agents itself.");
        let row = match &mac.note {
            Some(note) => row.line(note),
            None => row,
        };
        return vec![follows(s, cx, row, is).into()];
    }
    let on = match (works.roles.contains(&Role::Agents), works.screens()) {
        (true, true) => For::Both,
        (false, true) => For::Screens,
        _ => For::Agents,
    };
    let hint = match on {
        For::Agents => "Runs agents. Their browser and device screens open on a machine that hosts screens.",
        For::Screens => "Hosts screens. Browser and device screens for agents on any machine. It runs no agents.",
        For::Both => "Runs agents and hosts screens. Its own agents' screens come first.",
    };
    let is = |a: &Act| matches!(a, Act::Uses { .. });
    let pick = move |s: &mut App, to: For| {
        if to != on && able(s, is) {
            let (agents, screens) = (to != For::Screens, to != For::Agents);
            act(s, Act::Uses { machine: id.clone(), agents, screens });
        }
    };
    let choice = choice(cx, "machine.for", &format!("What {name} is for"), &FOR, on, pick);
    vec![follows(s, cx, setting(cx, "Used for").hint(hint).control(choice), is).into()]
}

fn at_once(s: &App, cx: &Cx<App>, mine: &State, id: &str, name: &str) -> El {
    let t = theme::of(cx);
    let Some(slots) = mine.slots() else {
        return note(cx, "Loading…");
    };
    let Some(seat) = slots.of(id) else {
        return note(cx, "This machine hasn't said how many agents it can run yet.").key("hub.caps");
    };
    let top = list::top(slots).max(seat.cap).max(1);
    let slide = &mine.slide;
    let now = slide.at.unwrap_or(seat.cap);
    let hint = match seat.set {
        Some(_) => sentence(&format!("Set by you. Auto would be {}: {}", seat.fits, seat.why)),
        None => sentence(&format!("Auto: {}", seat.why)),
    };
    let quiet = |words: String| text(words).font(theme::md()).color(t.quiet);
    let mut out = setting(cx, "At once").reveal("hub.caps").hint(hint);
    let idle = able(s, agents);
    if seat.set.is_some() {
        let fits = seat.fits;
        let auto = move |s: &mut App| change(s, fits, None, false);
        out = out.control(kit::button(cx, "agents.auto", "Use auto", Kind::Quiet, auto).disabled(!idle));
    }
    let value = text(now.to_string()).font(theme::md().medium()).color(t.text);
    out = out.control(quiet(format!("{} running", seat.running))).control(value);
    let can = live(s) && top > 1;
    let label = format!("Agents {name} runs at once");
    let mut under = col().w_full().gap(8.0);
    under = under.child(slider(cx, "agents.slide".into(), label, (now, top), can.then_some(moved)));
    if let Some(why) = failed(s, agents) {
        let again = mine.failed.iter().find(|(a, _)| agents(a)).map(|(a, _)| a.clone());
        let press = move |s: &mut App| {
            if let Some(Act::Agents { most, .. }) = again.clone() {
                let fits = seat_fits(s);
                change(s, most.unwrap_or(fits), most, false);
            }
        };
        let button = kit::button(cx, "agents.again", "Try again", Kind::Secondary, press);
        let button = button.disabled(!idle).build();
        under = under.child(notice(cx, Tone::Danger, format!("Not changed. {why}"), Some(button)));
    } else if let Some(it) = slide.done.as_ref().filter(|it| it.to == now) {
        let auto = if matches!(it.act, Act::Agents { most: None, .. }) { ", auto" } else { "" };
        let words = format!("{name}{auto}: {}, was {}.", it.to, it.from);
        let words = text(words).font(theme::sm()).color(t.quiet).role("status").wrap();
        let (from, before) = (it.from, it.before);
        let undo = move |s: &mut App| change(s, from, before, true);
        let undo = kit::button(cx, "agents.undo", "Undo", Kind::Link, undo).disabled(!idle);
        under = under.child(row().items_center().gap(12.0).child(words).child(undo.build()));
    } else if busy(s, agents) {
        under = under.busy(true);
    }
    out.below(under).into()
}

fn seat_fits(s: &App) -> u64 {
    seat(s).map_or(1, |(_, seat)| seat.fits)
}
