//! A computer's own page: what is wrong with it, what it is for, how much it takes on, and taking it out.

use link::calls::machines::{Act, Check, Computer, Level, Standing};
use rune::{Cx, El, Tx, text};

use super::look::{self, Problem};
use super::{act, adding, busy, capacity, command, look::sentence, mac, screens, shut, signs};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::screens::admin;
use crate::screens::settings::parts::{Leaf, Tone, card, leaf, live, loading, note, notice, plain_card, setting, words_button};
use crate::screens::settings::{cloud, version};
use crate::theme;

/// Its checks, or none where some haven't come: the hub makes them now rather than in its next round. Once a page.
pub(super) fn tick(s: &mut App) -> bool {
    let mine = &s.screens.machines;
    let Some(id) = mine.on().filter(|_| !mine.checked && live(s)) else {
        return false;
    };
    let there = mine.computer(id).is_some_and(|m| m.status != Standing::Offline);
    let Some(all) = mine.checks.last.as_ref().filter(|_| there && !mine.shows.is_empty()) else {
        return false;
    };
    let mut its = all.iter().filter(|c| c.machine.as_deref() == Some(id)).peekable();
    if its.peek().is_some() && its.all(|c| c.status != Level::Unknown) {
        return false;
    }
    s.screens.machines.checked = true;
    act(s, Act::Check);
    true
}

/// Back to the list once the machine that was taken out is gone from it.
pub(super) fn here(s: &mut App) {
    let mine = &s.screens.machines;
    if mine.removed && mine.on().is_some_and(|id| mine.computer(id).is_none()) {
        shut(s);
    }
}

pub(super) fn page(s: &App, cx: &Cx<App>, id: &str, name: &str) -> Leaf {
    let mine = &s.screens.machines;
    let out = leaf().back("Machines", format!("machine.{id}"), |s, _| shut(s));
    let Some(m) = mine.computer(id) else {
        let words = match (&mine.status.last, mine.removed) {
            (_, true) => format!("Removed {name}."),
            (Some(_), _) => "This workspace has no such machine. It may have been removed.".into(),
            _ => return out.title(name).child(loading(cx)),
        };
        return out.title(name).child(note(cx, words));
    };
    let checks = mine.checks.last.as_deref();
    let works = mine.works(id);
    let offline = m.status == Standing::Offline;
    let mut out = out.title(&*m.name).child(state(cx, m, checks));
    if m.status != Standing::Online {
        let id = id.to_string();
        let press = move |s: &mut App, tx: &mut Tx| adding::repair(s, &id, tx);
        let button = kit::button(cx, "machine.repair", "Repair…", Kind::Secondary, press);
        let able = live(s) && mine.adds.view.is_none();
        let help = "Installs fleetd on this machine again and connects it with a new code.";
        out = out.aside(button.disabled(!able).build().help(help));
    }
    out = out.children(adding::shown(s, cx));
    out = out.children(admin::people::paused_on(s, cx, id));
    // As the Mac says them itself, else as the workspace checked them last.
    let its = mine.macs.iter().find(|(machine, _)| machine == id).map(|(_, all)| &all[..]).or(checks);
    let is_mac = m.mac || works.is_some_and(|w| w.mac.is_some()) || its.is_some_and(|all| mac::checked(all, id));
    if is_mac && offline {
        let login = checks.and_then(|all| look::check(all, id, "mac_login"));
        let login = login.filter(|c| c.status == Level::Fail).map(|c| c.message.clone());
        let words = login.unwrap_or_else(|| format!("If this Mac restarted, {}", mac::BACK));
        out = out.child(notice(cx, Tone::Warning, words, None));
    } else if is_mac {
        out = out.child(mac::setup(s, cx, its.unwrap_or_default(), id));
    }
    out = out.children(wrong(s, cx, m, checks));
    out = out.child(capacity::cards(s, cx, id, &m.name));
    if let Some(works) = works {
        out = out.children(screens::screens(s, cx, m, works)).children(screens::phone(s, cx, works));
    }
    let ask = |s: &mut App| s.screens.machines.removing = true;
    let idle = live(s) && !busy(s, |a| matches!(a, Act::Remove { .. }));
    let hint = match cloud(s) {
        true => "Leads running there carry on on another machine or fleetd's computers.",
        false => "Leads running there carry on on another machine. Its repos and working copies stay.",
    };
    let button = words_button(cx, "machine.remove.ask", "Remove…", Tone::Danger, idle, ask);
    out.child(plain_card(cx).child(setting(cx, format!("Remove {}", m.name)).hint(hint).control(button)))
}

/// How it stands, and which fleetd it runs.
fn state(cx: &Cx<App>, m: &Computer, checks: Option<&[Check]>) -> El {
    let t = theme::of(cx);
    let (now, h24) = (cx.unix_ms(), cx.uses_24_hour_time());
    let online = m.status == Standing::Online;
    let tone = match look::needs(m, checks, now, h24) {
        None => t.quiet,
        Some(_) => t.warning,
    };
    let words = text(look::stands(m, now, h24)).font(theme::md()).wrap().min_w(0.0).shrink();
    let words = words.color(if online { t.quiet } else { t.warning });
    let runs = version::label(&m.version).map(|v| text(format!("· fleetd {v}")).font(theme::md()).color(t.quiet));
    let words = rune::row().min_w(0.0).shrink().items_center().gap(4.0).child(words).children(runs);
    rune::row().w_full().items_center().gap(8.0).child(kit::dot(tone, 8.0)).child(words)
}

/// Only what is wrong: nothing while its checks pass, load, or wait for the hub.
fn wrong(s: &App, cx: &Cx<App>, m: &Computer, checks: Option<&[Check]>) -> Option<El> {
    let mine = &s.screens.machines;
    if let Some(why) = mine.checks.trouble.as_ref().filter(|_| live(s)) {
        let again = kit::button(cx, "checks.again", "Try again", Kind::Secondary, super::again).build();
        let words = format!("Couldn't read {}'s checks: {}", m.name, crate::screens::settings::parts::said(why));
        return Some(notice(cx, Tone::Danger, words, Some(again)));
    }
    let all = look::problems(checks?, &m.id);
    if all.is_empty() {
        return None;
    }
    let going = busy(s, |a| *a == Act::Check);
    let label = if going { "Checking…" } else { "Check again" };
    let again = kit::button(cx, "checks.run", label, Kind::Link, |s: &mut App| act(s, Act::Check));
    let rows = all.iter().map(|p| match p.login {
        true => signs::claude(s, cx, &m.name, p),
        false => problem(s, cx, m, p),
    });
    let again = again.disabled(going || !live(s)).build();
    Some(card(cx, "Checks").aside(again).children(rows).into())
}

/// One thing wrong and its one fix: what to do, where its command runs, and the command.
fn problem(s: &App, cx: &Cx<App>, m: &Computer, p: &Problem) -> El {
    let mut row = setting(cx, &p.words);
    if p.screens {
        // Where that kind of screen turns on.
        let shown = s.screens.machines.works(&m.id).is_some_and(|w| w.mac.is_some() || w.sims.is_some() || w.screens());
        let to = if shown { "hub.screens" } else { "hub.roles" };
        let go = move |_: &mut App, tx: &mut Tx| tx.scroll_into_view(to);
        row = row.control(kit::button(cx, format!("check.{}", p.key), "Screens", Kind::Secondary, go).build());
    }
    let Some(fix) = p.fix else {
        return row.into();
    };
    let hosts = s.screens.machines.hosts.last.as_deref();
    let place = fix.command.as_ref().and_then(|_| look::place(fix, &m.name, hosts));
    let what = Some(sentence(&fix.label)).filter(|w| !w.is_empty());
    let run = place.map(|p| format!("Run on {p}:"));
    let line: Vec<_> = what.into_iter().chain(run).collect();
    if !line.is_empty() {
        row = row.says(Tone::Quiet, line.join(" "));
    }
    match &fix.command {
        Some(line) => row.below(command(s, cx, &format!("check.{}.fix", p.key), line)).into(),
        None => row.into(),
    }
}
