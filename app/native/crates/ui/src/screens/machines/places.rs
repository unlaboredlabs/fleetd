//! Where things run: the providers whose computers the workspace pays for itself, and which of all these agents go to.

use link::calls::machines::{Act, Boxes, Computer, Hosting, Off, Provider, Recordings, Standing, Works};
use rune::{Cx, El, Tx, text};

use super::look::sentence;
use super::{State, able, act, busy, connect, failed, follows};
use crate::State as App;
use crate::kit::menu::item;
use crate::kit::{self, Kind};
use crate::screens::admin::{boxed, sells};
use crate::screens::settings::parts::{Tone, card, entry, list, live, more_button, note, notice, setting};
use crate::screens::settings::{self, Page, cloud};
use crate::theme;

const OURS: &str = "Your machines";
/// Theirs, as people know them.
const THEIRS: &str = "fleetd's computers";

/// What the workspace calls them.
fn theirs() -> &'static str {
    include_str!("theirs.json").trim().trim_matches('"')
}

/// A provider as a person reads it; one this app doesn't know is called by its id.
pub(super) fn named(id: &str) -> &str {
    if id == theirs() { THEIRS } else { id }
}

fn runs_what(id: &str) -> &'static str {
    if id == theirs() { "Agents · Browser · Linux desktop · Android" } else { "Agents" }
}

const PAID: &str = "Your workspace's own accounts, which bill you while they run. Agents go to the connected ones in the order listed once your machines are full, up to each one's limit. Keys are stored encrypted and never shown again.";
const WHOLE: &str = "fleetd's computers: each agent gets a whole computer of its own, with a browser, Linux desktop and Android.";

/// None in the cloud, whose computers come with it, or where there are none to connect.
pub(super) fn providers(s: &App, cx: &Cx<App>) -> Option<El> {
    let mine = &s.screens.machines;
    if cloud(s) || !settings::about(s).serves("sandbox_get") {
        return None;
    }
    let what = "the providers";
    let out = card(cx, "Providers").reveal("hub.sandboxes").hint(PAID);
    let Some(boxes) = &mine.boxes.last else {
        // Most workspaces have none: that it is still being read isn't worth a card.
        mine.boxes.trouble.as_ref()?;
        return Some(out.children(mine.boxes.view(s, cx, what, super::again, |_| Vec::new())).into());
    };
    if boxes.provided || boxes.providers.is_empty() && boxes.removed.is_empty() {
        return None;
    }
    let mut rows = mine.boxes.view(s, cx, what, super::again, |boxes| {
        boxes.removed.iter().map(|gone| note(cx, &**gone)).collect()
    });
    let all: Vec<_> = boxes.providers.iter().map(|p| provider(s, cx, boxes, p)).collect();
    if !all.is_empty() {
        rows.push(list("Providers", all));
    }
    Some(out.children(rows).into())
}

/// What the button of a provider's row does about how it stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mend {
    /// Signs its agents in with a Claude account.
    Claude,
    /// Tries its key once more, and with it its computers.
    Try,
    TestAgain,
}

/// How one stands, in a line; the first thing wrong is the one said.
fn stands(p: &Provider, runner: Option<&Computer>, running: Option<u64>, h24: bool) -> (Tone, String, Option<Mend>) {
    let name = named(&p.id);
    let with = |words: String, fix: &Option<String>| match fix {
        Some(fix) => format!("{} {}", sentence(&words), sentence(fix)),
        None => words,
    };
    if let Some(check) = p.check.as_ref().filter(|c| !c.ok) {
        let said = check.message.clone().filter(|m| !m.is_empty());
        let said = said.unwrap_or_else(|| format!("{} didn't take the key.", name));
        return (Tone::Danger, with(said, &check.fix), Some(Mend::TestAgain));
    }
    if let Some(t) = &p.trouble {
        if t.reason.as_deref() == Some("limit") && t.what == "start" {
            let again = t.again.map(|at| format!("; they start again at {}", crate::words::clock(at.0, h24)));
            let words = format!("{} can't start more right now{}.", name, again.unwrap_or_default());
            return (Tone::Danger, words, None);
        }
        let said = match &*t.what {
            "keep_alive" => sentence(&t.message),
            _ => format!("Couldn't start: {}", sentence_as_is(&t.message)),
        };
        return (Tone::Danger, with(said, &t.fix), Some(Mend::Try));
    }
    if let Some(runner) = runner.filter(|r| r.status != Standing::Online) {
        let cause = runner.cause.as_deref().unwrap_or_default();
        if runner.status == Standing::Degraded && cause == "claude_login" {
            return (Tone::Warning, "Needs a Claude account".into(), Some(Mend::Claude));
        }
        let why = runner.reason.as_deref().unwrap_or_default().trim();
        let begins = why.to_lowercase();
        let begins = ["checking", "starting"].iter().any(|w| begins.starts_with(w));
        if runner.status == Standing::Offline || cause == "starting" || begins {
            return (Tone::Quiet, "Starting…".into(), None);
        }
        let why = why.split(" Fix:").next().unwrap_or_default().trim().trim_end_matches(['.', ':']);
        let words = match why {
            "" => "Couldn't start.".into(),
            why => format!("Couldn't start: {}", sentence_as_is(why)),
        };
        return (Tone::Danger, words, None);
    }
    let running = running.or(p.running).unwrap_or(0);
    (Tone::Quiet, format!("Ready · {running} of {} running", p.limit), None)
}

/// With a full stop, and no capital: it goes on after a colon.
fn sentence_as_is(words: &str) -> String {
    let words = words.trim();
    if words.ends_with(['.', '!', '?', '…']) { words.into() } else { format!("{words}.") }
}

/// Of this provider: what [`failed`] and [`busy`] are asked.
fn of(id: &str) -> impl Fn(&Act) -> bool + '_ {
    move |a| match a {
        Act::Try(p) | Act::Disconnect(p) | Act::Connect(p) | Act::Limit { provider: p, .. } => p == id,
        _ => false,
    }
}

/// How many run at once: none, then up to 500.
const LIMITS: [u64; 20] = [
    0, 1, 2, 3, 4, 5, 8, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200, 300, 500,
];

fn at_once(n: u64) -> String {
    if n == 0 { "None at once".into() } else { format!("{n} at once") }
}

fn provider(s: &App, cx: &Cx<App>, boxes: &Boxes, p: &Provider) -> El {
    let mine = &s.screens.machines;
    let (id, name) = (&*p.id, named(&p.id));
    let out = entry(cx, format!("hub.sandbox.{id}"), name);
    // Beside the name where there is room for all of it.
    let narrow = cx.window_size().0 <= 1024.0;
    let mut out = if narrow { out.line(runs_what(id)) } else { out.meta(runs_what(id)) };
    if id == theirs() {
        out = out.hint(WHOLE);
    }
    if !p.connected {
        if mine.connects.asks(id) {
            return out.below(connect::form(s, cx, &boxes.key, id)).into();
        }
        let opens = id.to_string();
        let press = move |s: &mut App, tx: &mut Tx| connect::open(s, tx, &opens);
        let button = kit::button(cx, format!("connect.{id}"), "Connect", Kind::Secondary, press);
        return out.control(button.disabled(!live(s)).build()).into();
    }
    let going = |what: &str| match what {
        "test" => busy(s, |a| *a == Act::Try(id.into())),
        _ => busy(s, |a| *a == Act::Disconnect(id.into())),
    };
    let idle = able(s, of(id));
    let runner = mine.status.last.iter().flat_map(|all| &all.machines).find(|m| m.runner);
    let running = mine.slots().and_then(|all| all.hosted.iter().find(|h| h.provider == id));
    let (tone, words, mend) = stands(p, runner, running.map(|h| h.running), cx.uses_24_hour_time());
    out = out.dot(tone);
    let not = failed(s, |a| *a == Act::Try(id.into())).map(|why| format!("Not tested: {why}"));
    let not = not.or_else(|| {
        failed(s, |a| *a == Act::Disconnect(id.into())).map(|why| format!("Not disconnected: {why}"))
    });
    let not = not.or_else(|| failed(s, of(id)).map(|why| format!("Not changed: {why}")));
    out = if going("test") {
        out.line("Testing…")
    } else if going("disconnect") {
        out.line("Disconnecting…")
    } else if let Some(not) = not {
        out.below(notice(cx, Tone::Danger, not, None))
    } else if tone == Tone::Quiet {
        out.line(words)
    } else {
        let mend = mend.map(|mend| {
            let label = match mend {
                Mend::Claude => "Connect",
                Mend::Try => "Try again",
                Mend::TestAgain => "Test again",
            };
            let id = id.to_string();
            let press = move |s: &mut App| match mend {
                Mend::Claude => settings::show(s, Page::Models),
                _ => act(s, Act::Try(id.clone())),
            };
            let out = kit::button(cx, format!("mend.{}", p.id), label, Kind::Secondary, press);
            out.disabled(!idle).build()
        });
        out.below(notice(cx, tone, words, mend))
    };
    let label = format!("Agents at once in {name}");
    let (whose, now) = (id.to_string(), p.limit);
    let limit = boxed(cx, format!("limit.{id}"), label, at_once(now), idle, move |_| {
        let mut all = LIMITS.to_vec();
        if !all.contains(&now) {
            all.push(now);
            all.sort_unstable();
        }
        let one = |most: u64| {
            let provider = whose.clone();
            let pick = move |s: &mut App, _: &mut Tx| {
                if most != now {
                    act(s, Act::Limit { provider: provider.clone(), most });
                }
            };
            item(at_once(most), pick).checked(most == now).into()
        };
        all.into_iter().map(one).collect()
    });
    let whose = id.to_string();
    let more = more_button(cx, format!("more.{id}"), name, move |s| {
        let off = !able(s, of(&whose));
        let (tries, ends) = (Act::Try(whose.clone()), Act::Disconnect(whose.clone()));
        vec![
            item("Test", move |s, _| act(s, tries.clone())).disabled(off).into(),
            item("Disconnect", move |s, _| act(s, ends.clone())).danger().disabled(off).into(),
        ]
    });
    out.control(limit).control(more).into()
}

const RUNS: &str = "The Linux machine runs agents, and their browser, Linux desktop and Android run where each agent runs. The Mac machine runs Mac screens and iOS simulators.";

/// Whether one of the team's own runs agents, and whether one lends its Mac. Not known yet counts as yes.
fn ours(mine: &State) -> (bool, bool) {
    let Some(roles) = &mine.roles.last else {
        return (true, true);
    };
    let runner = |it: &Works| mine.computer(&it.machine).is_some_and(|m| m.runner);
    let mac = |it: &Works| {
        let hosts = it.hosts.iter().any(|h| h.host == Hosting::Mac && h.off != Some(Off::Unsupported));
        it.sims.is_some() || hosts && (it.screens() || it.mac.is_some())
    };
    let agents = roles.machines.iter().any(|it| it.agents() && !runner(it));
    (agents, roles.machines.iter().any(mac))
}

/// Where agents may run: what the workspace calls it, and what a person does. One or none: nothing to choose.
fn choices(boxes: &Boxes, ours: bool) -> Vec<(String, String)> {
    let now = boxes.linux.as_deref().unwrap_or("ours_first");
    if boxes.provided {
        let id = boxes.providers.first().map_or(theirs(), |p| &p.id);
        if !ours {
            return vec![(id.into(), THEIRS.into())];
        }
        return vec![
            ("ours_only".into(), OURS.into()),
            ("ours_first".into(), format!("{OURS} first, then {THEIRS}")),
            (id.into(), format!("{THEIRS} only")),
        ];
    }
    let on: Vec<_> = boxes.providers.iter().filter(|p| p.connected).map(|p| &*p.id).collect();
    let names: Vec<_> = on.iter().map(|id| named(id)).collect();
    if let ([name], false, "ours_first") = (&names[..], ours, now) {
        // Your own first, of which there are none, is this one.
        return vec![("ours_first".into(), (*name).into())];
    }
    let mut out: Vec<(String, String)> = Vec::new();
    if ours {
        out.push(("ours_only".into(), OURS.into()));
    }
    if ours && !on.is_empty() {
        out.push(("ours_first".into(), format!("{OURS} first, then {}", names.join(", then "))));
    }
    out.extend(on.iter().map(|id| ((*id).into(), format!("{} only", named(id)))));
    // What holds stays listed when it no longer can be picked, so it can be moved off.
    if now != "ours_first" && !out.iter().any(|(value, _)| value == now) {
        let words = if now == "ours_only" { OURS.into() } else { format!("{} only", named(now)) };
        out.push((now.into(), words));
    }
    out
}

/// What runs where: the Linux machine, the Mac, and how long recordings stay.
pub(super) fn runs(s: &App, cx: &Cx<App>) -> Option<El> {
    let (agents, mac) = ours(&s.screens.machines);
    let row = setting(cx, "Mac");
    let row = if mac { row } else { row.hint("Add a Mac for agents with Add machine above.") };
    let theirs = cloud(s) && (sells(s) || s.screens.machines.boxes.last.as_ref().is_some_and(|b| b.provided));
    let row = if theirs { row.line("fleetd's computers don't run Macs") } else { row };
    let row = row.control(value(cx, if mac { OURS } else { "None yet" }));
    let out = card(cx, "What runs where").reveal("hub.where").hint(RUNS);
    Some(out.child(linux(s, cx, agents, theirs)).child(row).children(recordings(s, cx)).into())
}

/// Nothing to choose: where it runs, as a word.
fn value(cx: &Cx<App>, words: &str) -> El {
    text(words.to_string()).font(theme::md()).color(theme::of(cx).quiet)
}

fn linux(s: &App, cx: &Cx<App>, ours: bool, theirs: bool) -> El {
    let row = setting(cx, "Linux machine");
    let boxes = s.screens.machines.boxes.last.as_ref();
    let all = boxes.map(|b| choices(b, ours)).unwrap_or_default();
    if all.len() < 2 {
        let words = match all.into_iter().next() {
            Some((_, words)) => words,
            None if theirs && ours => format!("{OURS} and {THEIRS}"),
            None if theirs => THEIRS.into(),
            None if ours => OURS.into(),
            None => {
                let hint = "Add a machine with Add machine above, or connect a provider.";
                return row.hint(hint).control(value(cx, "None yet")).into();
            }
        };
        return row.control(value(cx, &words)).into();
    }
    let now = boxes.and_then(|b| b.linux.clone()).unwrap_or_else(|| "ours_first".into());
    let words = all.iter().find(|(value, _)| *value == now).map(|(_, words)| words.clone());
    let words = words.unwrap_or_default();
    let is = |a: &Act| matches!(a, Act::Where(_));
    let label = "Where agents and their Linux screens run";
    let room = if cx.window_size().0 <= 1024.0 { 260.0 } else { 380.0 };
    let pick = boxed(cx, "where.linux", label, words, able(s, is), move |_| {
        let one = |(value, words): &(String, String)| {
            let (to, on) = (value.clone(), *value == now);
            let pick = move |s: &mut App, _: &mut Tx| {
                if !on {
                    act(s, Act::Where(to.clone()));
                }
            };
            item(words.clone(), pick).checked(on).into()
        };
        all.iter().map(one).collect()
    });
    follows(s, cx, row.control(pick.max_w(room)), is).into()
}

const DAYS: [u64; 7] = [7, 14, 30, 60, 90, 180, 365];

fn recordings(s: &App, cx: &Cx<App>) -> Option<El> {
    let roles = &s.screens.machines.roles;
    let Some(all) = &roles.last else {
        let why = roles.trouble.as_ref().filter(|_| live(s))?;
        let words = format!("Couldn't read how long recordings stay: {}", super::said(why));
        return Some(notice(cx, Tone::Danger, words, None));
    };
    let title = "Keep screen recordings for";
    let Some(Recordings { days: now, gb }) = all.kept else {
        let updates = settings::about(s).serves("hub_update") && !cloud(s);
        return updates.then(|| note(cx, "Update the workspace's fleetd to change how long recordings stay."));
    };
    let words = |days: u64| super::look::count(days, "day");
    let is = |a: &Act| matches!(a, Act::Keep(_));
    let pick = boxed(cx, "recordings.days", "Keep recordings for", words(now), able(s, is), move |_| {
        let mut all = DAYS.to_vec();
        if !all.contains(&now) {
            all.push(now);
            all.sort_unstable();
        }
        let one = |days: u64| {
            let pick = move |s: &mut App, _: &mut Tx| {
                if days != now {
                    act(s, Act::Keep(Recordings { days, gb }));
                }
            };
            item(words(days), pick).checked(days == now).into()
        };
        all.into_iter().map(one).collect()
    });
    Some(follows(s, cx, setting(cx, title).reveal("hub.recordings").control(pick), is).into())
}

#[cfg(test)]
mod tests {
    use link::calls::machines::Trial;

    use super::*;

    fn acme(connected: bool) -> Provider {
        Provider {
            id: "acme".into(),
            connected,
            limit: 5,
            running: Some(1),
            check: None,
            trouble: None,
        }
    }
    fn boxes(linux: Option<&str>, provided: bool, providers: Vec<Provider>) -> Boxes {
        let linux = linux.map(String::from);
        Boxes { key: String::new(), providers, linux, provided, removed: Vec::new() }
    }

    #[test]
    fn a_provider_says_the_first_thing_wrong_and_what_mends_it() {
        let mut p = acme(true);
        assert_eq!(stands(&p, None, Some(3), true).1, "Ready · 3 of 5 running");
        assert_eq!(stands(&p, None, None, true).1, "Ready · 1 of 5 running");
        p.trouble = Some(link::calls::machines::Bother {
            what: "start".into(),
            reason: None,
            message: "no room".into(),
            fix: Some("try later".into()),
            until: None,
            again: None,
        });
        let (tone, words, mend) = stands(&p, None, None, true);
        assert_eq!((tone, &*words, mend), (Tone::Danger, "Couldn't start: no room. Try later.", Some(Mend::Try)));
        p.trouble.as_mut().unwrap().reason = Some("limit".into());
        assert_eq!(stands(&p, None, None, true).1, "acme can't start more right now.");
        p.check = Some(Trial { ok: false, message: None, fix: None });
        let (_, words, mend) = stands(&p, None, None, true);
        assert_eq!((&*words, mend), ("acme didn't take the key.", Some(Mend::TestAgain)));
    }

    #[test]
    fn where_agents_run_is_a_choice_only_where_there_is_one() {
        let words = |b: &Boxes, ours| choices(b, ours).into_iter().map(|(_, w)| w).collect::<Vec<_>>();
        assert_eq!(words(&boxes(None, false, vec![acme(false)]), true), ["Your machines"]);
        assert_eq!(words(&boxes(None, false, vec![acme(true)]), false), ["acme"]);
        let all = ["Your machines", "Your machines first, then acme", "acme only"];
        assert_eq!(words(&boxes(None, false, vec![acme(true)]), true), all);
        assert_eq!(words(&boxes(Some("gone"), false, Vec::new()), true), ["Your machines", "gone only"]);
        assert_eq!(words(&boxes(None, true, vec![acme(true)]), false), ["fleetd's computers"]);
        assert_eq!(words(&boxes(None, true, vec![acme(true)]), true).len(), 3);
    }
}
