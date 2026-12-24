//! What a machine lends agents beside their work: screens, a Mac's simulators, and the iPhone plugged into it.

use link::calls::machines::{Act, Computer, Host, Hosting, Off, Phone, Standing, Works};
use rune::{Cx, El, Tx, text};

use super::look::{count, sentence};
use super::mac::word;
use super::{able, act, command, follows};
use crate::State as App;
use crate::kit::menu::item;
use crate::screens::admin::boxed;
use crate::screens::settings::parts::{Tone, card, entry, list, note, notice, setting, switch_row};
use crate::theme;

/// In the page's order. iOS isn't one: the agents' Mac lends its simulators instead.
const KINDS: [(Hosting, &str); 4] = [
    (Hosting::Browser, "Browser"),
    (Hosting::Android, "Android"),
    (Hosting::Linux, "Linux desktop"),
    (Hosting::Mac, "Agents' Mac"),
];

/// Those it could host that need someone now, with the command that helps where one does.
fn needs<'a>(works: &'a Works, name: &str) -> Vec<(&'static str, String, Option<&'a str>)> {
    let one = |(kind, label): (Hosting, &'static str)| {
        if works.mac.is_some() && kind != Hosting::Mac {
            return None;
        }
        let it = works.hosts.iter().find(|h| h.host == kind).filter(|h| !h.ready)?;
        match it.off {
            Some(Off::Unsupported | Off::Installing) => None,
            Some(Off::Off) => Some((label, format!("Off until {name}'s fleetd is updated."), None)),
            _ => Some((label, sentence(&it.detail), it.fix.as_deref())),
        }
    };
    KINDS.into_iter().filter_map(one).collect()
}

/// When a screen nobody uses ends.
fn idle(works: &Works) -> String {
    let of = |h: &Host| h.idle;
    if works.mac.is_some() {
        let mac = works.hosts.iter().find(|h| h.host == Hosting::Mac).and_then(of).unwrap_or(5);
        let minutes = count(mac, "minute");
        return format!("An idle Mac screen ends after {minutes}, so the next agent gets it.");
    }
    let minutes = works.hosts.iter().find_map(of).unwrap_or(30);
    let after = if minutes % 60 == 0 { count(minutes / 60, "hour") } else { count(minutes, "minute") };
    format!("An idle screen ends after {after}.")
}

/// Why what it can host isn't known, or why it keeps to its own agents.
fn keeps(works: &Works, online: bool) -> Option<String> {
    if !works.screens() {
        return None;
    }
    if works.hosts.is_empty() {
        let words = if online {
            "Hasn't said which screens it can run yet."
        } else {
            "Offline: what it can host shows once it is back."
        };
        return Some(words.into());
    }
    let other = || "It hosts only its own agents' screens.".into();
    (!works.others).then(|| works.others_note.clone().unwrap_or_else(other))
}

/// None where it hosts nothing.
pub(super) fn screens(s: &App, cx: &Cx<App>, m: &Computer, works: &Works) -> Option<El> {
    if works.mac.is_none() && works.sims.is_none() && !works.screens() {
        return None;
    }
    let t = theme::of(cx);
    let online = m.status != Standing::Offline;
    let mut out = card(cx, "Screens").reveal("hub.screens");
    let wants = if online { needs(works, &m.name) } else { Vec::new() };
    for (label, line, fix) in wants {
        let row = setting(cx, label).says(Tone::Warning, line);
        out = out.child(match fix {
            Some(fix) => {
                let on = text(format!("Run on {}:", m.name)).font(theme::sm()).color(t.quiet);
                row.below(on).below(command(s, cx, &format!("screens.fix.{label}"), fix))
            }
            None => row,
        });
    }
    let is = |a: &Act| matches!(a, Act::Screens { .. });
    let why = if works.screens_why == "set" { "you set it" } else { &works.screens_why };
    let auto = match works.screens_set {
        None => format!("Auto ({})", works.screens),
        Some(_) => "Auto".into(),
    };
    let label = format!("Most screens {} hosts at once", m.name);
    let id = works.machine.clone();
    let most = move |most| Act::Screens { machine: id.clone(), most };
    let pick = numbers(s, cx, "screens.most", label, (works.screens_set, 16, auto), is, most);
    let open = text(format!("{} open", works.live)).font(theme::md()).color(t.quiet);
    let row = setting(cx, "At once").control(open).control(pick);
    let row = row.hint(format!("The most screens it hosts at once ({why}). {}", idle(works)));
    let row = match keeps(works, online) {
        Some(words) => row.line(words),
        None => row,
    };
    out = out.child(follows(s, cx, row, is));
    if let Some(sims) = &works.sims {
        let is = |a: &Act| matches!(a, Act::Sims { .. });
        let auto = match sims.set {
            None => format!("Default ({})", sims.max),
            Some(_) => "Default".into(),
        };
        let label = format!("iOS simulators {} runs at once", m.name);
        let id = works.machine.clone();
        let most = move |most| Act::Sims { machine: id.clone(), most };
        let pick = numbers(s, cx, "sims.most", label, (sims.set, 8, auto), is, most);
        let hint = "How many iPhone and iPad simulators agents and people run on this Mac at once. Each takes about 3 GB of memory.";
        let row = setting(cx, "iOS simulators at once").hint(hint).control(pick);
        out = out.child(follows(s, cx, row, is));
    }
    Some(out.into())
}

/// A number from 1 to the most, or what it is by itself, said in `auto`.
fn numbers(
    s: &App,
    cx: &Cx<App>,
    key: &str,
    label: String,
    (set, most, auto): (Option<u64>, u64, String),
    is: impl Fn(&Act) -> bool,
    change: impl Fn(Option<u64>) -> Act + Clone + 'static,
) -> El {
    let words = set.map_or_else(|| auto.clone(), |n| n.to_string());
    boxed(cx, key, label, words, able(s, is), move |_| {
        let mut all: Vec<_> = std::iter::once(None).chain((1..=most).map(Some)).collect();
        if set.is_some_and(|n| n > most) {
            all.push(set);
        }
        let one = |to: Option<u64>| {
            let words = to.map_or_else(|| auto.clone(), |n| n.to_string());
            let change = change.clone();
            let pick = move |s: &mut App, _: &mut Tx| {
                if to != set {
                    act(s, change(to));
                }
            };
            item(words, pick).checked(to == set).into()
        };
        all.into_iter().map(one).collect()
    })
}

const HOLDS: &str = "While an agent holds the phone it can see and use anything on it: its apps, messages, photos and accounts. A spare test phone is best.";
const LENT: &str = "Agents borrow it one at a time to install and test apps on a real phone. The Phone tab beside each bot's chat shows who holds it, and lets you watch, end a lend or use the phone yourself.";

/// The phone plugged into a Mac: whether agents may use it, and what still stands in the way.
pub(super) fn phone(s: &App, cx: &Cx<App>, works: &Works) -> Option<El> {
    let phone: &Phone = works.phone.as_ref()?;
    let is = |a: &Act| matches!(a, Act::Phone { .. });
    let (id, on) = (works.machine.clone(), phone.on);
    let turn = move |s: &mut App| {
        if able(s, is) {
            act(s, Act::Phone { machine: id.clone(), on: !on });
        }
    };
    let row = switch_row(cx, "phone.agents", "Agents may use an iPhone plugged into this Mac", on, turn);
    let out = card(cx, "iPhone").child(follows(s, cx, row.hint(LENT).line(HOLDS), is));
    if !on {
        return Some(out.into());
    }
    let one = |c: &link::calls::machines::PhoneCheck| {
        let tone = if c.ok { Tone::Quiet } else { Tone::Warning };
        let row = entry(cx, format!("phone.{}", c.id), &*c.label).dot(tone);
        let row = row.control(word(cx, if c.ok { "Done" } else { "To do" }));
        match if c.ok { &c.detail } else { &c.fix } {
            Some(words) => row.line(&**words).into(),
            None => row.into(),
        }
    };
    let rows: Vec<El> = phone.checks.iter().map(one).collect();
    let out = if rows.is_empty() { out.child(note(cx, "Looking for an iPhone…")) } else { out.child(list("Its setup", rows)) };
    let problem = phone.problem.as_ref().map(|why| rune::col().w_full().pt(6.0).child(notice(cx, Tone::Warning, &**why, None)));
    Some(out.children(problem).into())
}
