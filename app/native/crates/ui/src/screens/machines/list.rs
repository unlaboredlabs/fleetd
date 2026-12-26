//! The page itself: every computer and what it does now, the most agents all bots run, and where the workspace listens.

use link::calls::machines::{Act, Computer, Role, SetupDone, Slots, Status};
use rune::{Cx, El, Tx, el, text};

use super::{State, act, adding, busy, failed, look, moving, open, places, updates};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{
    Leaf, Row, Tone, card, empty, entry, input, leaf, list, live, note, notice, plain_card, setting,
};
use crate::screens::trouble;
use crate::screens::settings::{self, Page, admin, cloud};
use crate::theme;

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let mine = &s.screens.machines;
    let what = "the machines";
    let none = mine.status.last.as_ref().is_some_and(|all| look::computers(all).is_empty());
    let mut rows = mine.status.view(s, cx, what, super::again, |all| computers(s, cx, all));
    if let Some(slots) = mine.slots() {
        rows.push(most(s, cx, slots));
    }
    let listens = listens(s, cx);
    // What is asked for on a machine's own page is found on the list that leads there; what isn't read yet, or this
    // workspace doesn't say, where it would stand.
    let mut names = vec!["hub.roles", "hub.screens", "hub.caps"];
    names.extend(mine.slots().is_none().then_some("hub.fleet-cap"));
    names.extend(listens.is_none().then_some("hub.listen"));
    rows.extend(listens);
    let providers = places::providers(s, cx);
    let runs = places::runs(s, cx);
    let kept = mine.roles.last.as_ref().is_some_and(|all| all.kept.is_some());
    let missing = [
        ("hub.sandboxes", providers.is_some()),
        ("hub.where", runs.is_some()),
        ("hub.recordings", runs.is_some() && kept),
    ];
    names.extend(missing.into_iter().filter(|(_, there)| !there).map(|(name, _)| name));
    let mut page = leaf().children(adding::shown(s, cx)).child(found(names, card(cx, "Computers").children(rows)));
    if !none {
        page = page.aside(add(s, cx));
    }
    page = page.children(providers).children(runs).children(updates::card(s, cx));
    page.child(elsewhere(s, cx)).children(moving::line(s, cx))
}

/// The names a search lands on this by, besides its own.
pub(super) fn found(names: impl IntoIterator<Item = &'static str>, out: impl Into<El>) -> El {
    names.into_iter().fold(out.into(), |out, name| el().w_full().key(name).child(out))
}

fn add(s: &App, cx: &Cx<App>) -> El {
    let out = kit::button(cx, "hub.add-machine", "Add machine", Kind::Secondary, adding::start);
    out.icon(&icons::PLUS).disabled(!live(s) || s.screens.machines.adds.ways).build()
}

fn computers(s: &App, cx: &Cx<App>, all: &Status) -> Vec<El> {
    let all = look::computers(all);
    if all.is_empty() {
        return vec![empty(cx, "No machines yet", add(s, cx))];
    }
    let mut out = Vec::new();
    if trouble::lost(s, cx) {
        out.push(note(cx, "Not live: reconnecting"));
    }
    let rows: Vec<_> = all.into_iter().map(|m| computer(s, cx, m)).collect();
    out.push(list("Machines", rows));
    out
}

fn computer(s: &App, cx: &Cx<App>, m: &Computer) -> El {
    let (t, mine) = (theme::of(cx), &s.screens.machines);
    let checks = mine.checks.last.as_deref();
    let needs = look::needs(m, checks, cx.unix_ms(), cx.uses_24_hour_time());
    let works = mine.works(&m.id);
    let agents = match works {
        Some(it) if !it.roles.contains(&Role::Agents) => None,
        _ => mine.slots().and_then(|all| all.of(&m.id)).map(|seat| seat.running),
    };
    let screens = works.filter(|it| it.screens() || it.mac.is_some()).map(|it| it.live);
    let tone = if needs.is_some() { Tone::Warning } else { Tone::Quiet };
    let ends = needs.unwrap_or_else(|| look::load(agents, screens));
    let color = if tone == Tone::Warning { t.warning } else { t.quiet };
    let room = if cx.window_size().0 <= 1024.0 { 256.0 } else { 340.0 };
    let ends = text(ends.clone()).font(theme::sm()).color(color).truncate().max_w(room);
    let id = m.id.clone();
    let mut row = entry(cx, format!("machine.{id}"), &m.name).dot(tone);
    if let Some(word) = works.and_then(look::role) {
        row = row.meta(word);
    }
    if m.id != m.name {
        row = row.line(&m.id);
    }
    row.control(ends).opens(move |s: &mut App, tx: &mut Tx| {
        open(s, &id);
        // The row is gone with the list: the keyboard goes on at the way back.
        tx.focus_when_shown("settings.back", tx.by_keys());
    }).into()
}

/// The field for the most agents says what is set, until something is typed over it.
pub(super) fn cap_is(mine: &mut State) {
    if let Some(slots) = mine.slots() {
        let set = slots.set.unwrap_or_else(|| top(slots)).to_string();
        mine.cap.now(set);
    }
}

/// As far as a bot's or a machine's own number goes.
pub(super) fn top(slots: &Slots) -> u64 {
    if slots.machines.is_none() {
        return slots.cap;
    }
    // Room to raise past what the machines fit.
    slots.set.unwrap_or_else(|| slots.cap.max(64))
}

const MOST: &str = "The most agents all bots together can run at once; no bot's Max agents can go higher. 1 to 1000.";

fn most(s: &App, cx: &Cx<App>, slots: &Slots) -> El {
    let mine = &s.screens.machines;
    let typed = mine.cap.edit.text.trim();
    let n = typed.parse::<u64>().ok().filter(|n| (1..=1000).contains(n));
    let changed = typed != mine.cap.set;
    let sends = busy(s, |a| matches!(a, Act::Cap(_)));
    let able = live(s) && !sends;
    let ready = able && changed && n.is_some();
    let title = "Max agents for all bots";
    let field = input(cx, "hub.cap", title, &mine.cap.edit, changed && n.is_none(), |s| {
        &mut s.screens.machines.cap.edit
    });
    let field = field.w(76.0).h(30.0).px(10.0).py(5.0).disabled(!able);
    let field = field.on_submit(|s: &mut App, _: &mut Tx| save(s));
    let button = kit::button(cx, "hub.cap.save", if sends { "Saving…" } else { "Save" }, Kind::Secondary, save);
    let row = setting(cx, title).reveal("hub.fleet-cap").hint(MOST);
    let row = row.control(field).control(button.disabled(!ready));
    let tells = failed(s, |a| matches!(a, Act::Cap(_)));
    let row: Row = if let Some(why) = tells {
        row.below(notice(cx, Tone::Danger, format!("Not changed. {why}"), None))
    } else if changed && n.is_none() {
        row.says(Tone::Danger, "Type a whole number from 1 to 1000.")
    } else {
        match rests(slots) {
            Some(words) => row.line(words),
            None => row,
        }
    };
    row.into()
}

fn rests(slots: &Slots) -> Option<String> {
    let Some(set) = slots.set else {
        let top = top(slots);
        return Some(format!(
            "Not set: a bot's Max agents goes up to {top}, and each machine runs as many as it has room for."
        ));
    };
    let room: u64 = slots.machines.iter().flatten().map(|m| m.cap).sum();
    match room {
        0 => Some(format!("All bots together run at most {}.", look::count(set, "agent"))),
        _ if set >= room => None,
        _ => Some(format!(
            "All bots together run at most {}, below the {room} the machines have room for.",
            look::count(set, "agent")
        )),
    }
}

fn save(s: &mut App) {
    let mine = &s.screens.machines;
    let typed = mine.cap.edit.text.trim();
    let n = typed.parse().ok().filter(|n| (1..=1000).contains(n));
    if let Some(n) = n.filter(|_| typed != mine.cap.set) {
        act(s, Act::Cap(n));
    }
}

/// Where the workspace of one's own listens, and what is wrong with it.
fn listens(s: &App, cx: &Cx<App>) -> Option<El> {
    if cloud(s) {
        return None;
    }
    let step = s.screens.machines.setup.iter().find(|step| step.id == "address")?;
    let mut values = step.parts.iter().flat_map(|part| &part.values);
    let at = values.find(|v| !v.plain && !v.command && !v.filled);
    let row = setting(cx, &step.title).reveal("hub.listen");
    let row = match at.and_then(|v| v.note.as_ref()) {
        Some(why) => row.hint(why),
        None => row,
    };
    let at = at.map(|v| &*v.value);
    let row = match &step.said {
        Some(said) if step.status == SetupDone::Look => {
            let tone = if step.failing { Tone::Danger } else { Tone::Warning };
            let row = row.says(tone, said);
            match at {
                Some(at) => {
                    let t = theme::of(cx);
                    row.below(text(at.to_string()).font(theme::sm()).color(t.quiet).selectable(true))
                }
                None => row,
            }
        }
        _ => row.line(at.unwrap_or_default()),
    };
    Some(row.into())
}

/// The pages about machines that stand on their own.
fn elsewhere(s: &App, cx: &Cx<App>) -> El {
    let to = |page| move |s: &mut App| settings::show(s, page);
    let share = entry(cx, "machines.share", "Share links").opens(to(Page::Share));
    let share = share.hint("Dev servers your agents shared as links, and stopping them.");
    let out = plain_card(cx).child(share);
    if !cloud(s) || !admin(s) {
        return out.into();
    }
    let hint = "Send your agents' browser traffic through one of your computers or your own proxy.";
    let route = entry(cx, "machines.browser", "Route browser traffic").hint(hint);
    out.child(route.opens(to(Page::Browser))).into()
}
