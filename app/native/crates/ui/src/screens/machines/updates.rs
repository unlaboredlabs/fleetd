//! Updates: which fleetd the workspace and its machines run, how an update goes, and how the next one comes. One status
//! at a time, with the one button that helps.

use std::cmp::Ordering;

use link::calls::machines::{Act, Going, Part, PartKind, Release, Stage, Standing, Update};
use link::model::Trouble;
use rune::{Cx, El};

use super::look::{computers, count, sentence};
use super::{State, act, busy, failed};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{
    self, Entry, Kept, Tone, choice, entry, list, live, setting, switch_row,
};
use crate::screens::settings::{self, version};
use crate::theme;

#[derive(Default)]
pub(super) struct Mine {
    pub kept: Kept<Update>,
    /// When its run last changed, as this window saw it.
    moved: i64,
}

impl Mine {
    pub fn heard(&mut self, got: Result<Update, Trouble>) {
        let run = |it: Option<&Update>| it.and_then(|it| it.run.clone());
        if let Ok(new) = &got
            && (self.moved == 0 || run(self.kept.last.as_ref()) != new.run)
        {
            self.moved = crate::now();
        }
        self.kept.heard(got);
    }
}

/// How long a run goes unchanged before it counts as stopped: a machine is back from its own restart well within it.
const STALE_MS: i64 = 10 * 60_000;
/// How long a finished one is news; one that left something to do, until its admin had a day to read it.
const NEWS_MS: i64 = 15 * 60_000;
const LEFT_MS: i64 = 24 * 60 * 60_000;

/// `1.2.3`, then what comes before it as a pre-release.
fn parts(version: &str) -> Option<([u64; 3], &str)> {
    let version = version.trim();
    let version = version.strip_prefix('v').unwrap_or(version);
    let bare = version.split('+').next()?;
    let (core, pre) = bare.split_once('-').unwrap_or((bare, ""));
    let mut numbers = core.split('.').map(|n| n.parse().ok());
    let core = [numbers.next()??, numbers.next()??, numbers.next()??];
    numbers.next().is_none().then_some((core, pre))
}

/// Which of two builds is newer; none when either says no version. A nightly build is an Edge one from before its name.
fn compare(a: &str, b: &str) -> Option<Ordering> {
    let ((a, pre), (b, other)) = (parts(a)?, parts(b)?);
    let series = |pre: &str| -> Vec<String> {
        let word = |(at, word): (usize, &str)| if at == 0 && word == "nightly" { "edge" } else { word }.into();
        pre.split('.').enumerate().map(word).collect()
    };
    let word = |a: &String, b: &String| match (a.parse::<u64>(), b.parse::<u64>()) {
        (Ok(a), Ok(b)) => a.cmp(&b),
        (Ok(_), _) => Ordering::Less,
        (_, Ok(_)) => Ordering::Greater,
        _ => a.cmp(b),
    };
    Some(a.cmp(&b).then_with(|| match (pre.is_empty(), other.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        _ => {
            let (a, b) = (series(pre), series(other));
            let first = a.iter().zip(&b).map(|(a, b)| word(a, b)).find(|o| o.is_ne());
            first.unwrap_or_else(|| a.len().cmp(&b.len()))
        }
    }))
}

/// Whether it says which build it is; one made by hand says 0.0.0.
fn known(version: &str) -> bool {
    parts(version).is_some_and(|(core, pre)| core != [0; 3] || !pre.is_empty())
}

fn behind(version: &str, of: &str) -> bool {
    known(version) && known(of) && compare(version, of) == Some(Ordering::Less)
}

fn named(version: &str) -> String {
    format!("fleetd {}", version::label(version).unwrap_or_else(|| version.trim().into()))
}

/// The hub's words with its longer Edge labels as this app says them: no time zone, no commit.
fn short(words: &str) -> String {
    let Some(at) = words.find("Edge · ") else {
        return words.into();
    };
    let Some(utc) = words[at..].find(" UTC").map(|n| at + n) else {
        return words.into();
    };
    let rest = &words[utc + 4..];
    let commit = rest.strip_prefix(" · ").and_then(|r| r.get(..7).map(|c| (c, &r[7..])));
    let rest = match commit {
        Some((commit, after)) if commit.bytes().all(|b| b.is_ascii_hexdigit()) => after,
        _ => rest,
    };
    format!("{}{}", &words[..utc], short(rest))
}

/// Why a part didn't come through, by where it stopped. Installing and starting fail for reasons only the workspace
/// can name, so those are its own words.
fn why(p: &Part) -> String {
    let message = p.message.as_deref().unwrap_or_default();
    match p.stage {
        _ if p.state == Going::RolledBack => OLD_ONE.into(),
        Some(Stage::Health) => OLD_ONE.into(),
        Some(Stage::Checksum) => "The download didn't match its checksum, so nothing changed.".into(),
        Some(Stage::Download) if message.starts_with("GitHub's downloads are failing right now") => {
            "GitHub's downloads are failing right now. Try again later.".into()
        }
        Some(Stage::Download) if message.starts_with("this machine can't reach") => {
            "Couldn't reach GitHub. Check the machine's connection, then try again.".into()
        }
        Some(Stage::Download) => "Couldn't download the new build.".into(),
        _ if message.is_empty() => "It stopped.".into(),
        _ => sentence(&short(message)),
    }
}
const OLD_ONE: &str = "Didn't start on the new build, so its old one runs again.";

/// Its fleetd is from before a workspace could update it: the one command to run there is in the workspace's words.
fn by_hand(p: &Part) -> bool {
    let said = p.message.as_deref().unwrap_or_default();
    let old = ["workspace", "hub"].map(|of| said.contains(&format!("too old to update from the {of}")));
    p.state == Going::Skipped && old.contains(&true)
}

/// How things stand, as one row and the machines to look at.
#[derive(Debug, PartialEq)]
struct Says {
    tone: Option<Tone>,
    title: String,
    line: String,
    button: Option<Button>,
    rows: Vec<Look>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Button {
    Update,
    /// It comes by itself later: this is only sooner.
    Now,
    Again,
    Over,
}

#[derive(Debug, PartialEq)]
struct Look {
    machine: String,
    name: String,
    why: String,
    failed: bool,
}

impl Says {
    fn new(tone: Option<Tone>, title: impl Into<String>, line: impl Into<String>) -> Says {
        Says {
            tone,
            title: title.into(),
            line: line.into(),
            button: None,
            rows: Vec::new(),
        }
    }
    fn with(mut self, button: Button) -> Says {
        self.button = Some(button);
        self
    }
}

/// What it is told from.
struct Now<'a> {
    update: Option<&'a Update>,
    /// When its run last changed.
    moved: i64,
    /// The workspace's own build; none until it said so.
    hub: Option<&'a str>,
    machines: Vec<Machine<'a>>,
    live: bool,
    /// An update was just asked for; or why it didn't start.
    starting: bool,
    refused: Option<&'a str>,
    now: i64,
    h24: bool,
}

struct Machine<'a> {
    id: &'a str,
    name: &'a str,
    version: &'a str,
    online: bool,
}

fn says(it: &Now) -> Says {
    let ready = it.update.and_then(|u| u.ready.as_deref()).filter(|_| it.live);
    if let Some(refused) = it.refused {
        let line = sentence(&short(refused));
        return Says::new(Some(Tone::Danger), "The update didn't start", line).with(Button::Again);
    }
    if it.starting {
        let to = ready.map(named).unwrap_or_default();
        return Says::new(Some(Tone::Quiet), "Updating the workspace…", to);
    }
    let run = it.update.and_then(|u| u.run.as_ref()).filter(|run| shown(run, ready, it.now));
    if let Some(run) = run.filter(|run| run.finished.is_none()) {
        return going(run, it);
    }
    if !it.live {
        return Says::new(None, "Not connected", "Updates show here once the workspace answers.");
    }
    let hub = it.hub.unwrap_or_default();
    let at_least = |to: &String| known(hub) && compare(hub, to) == Some(Ordering::Greater);
    let about = run.filter(|run| !run.to.as_ref().is_some_and(at_least));
    let of = |kind, machine: Option<&str>| {
        let all = about.into_iter().flat_map(|run| &run.parts);
        all.into_iter().find(|p| p.kind == kind && (machine.is_none() || p.machine.as_deref() == machine))
    };
    let there = about.and_then(|run| run.to.as_ref()).is_some_and(|to| {
        known(hub) && compare(hub, to) == Some(Ordering::Equal)
    });
    if let Some(part) = of(PartKind::Workspace, None).filter(|p| p.bad() && !there) {
        return Says::new(Some(Tone::Danger), "The workspace didn't update", why(part)).with(Button::Again);
    }
    let settings = it.update.and_then(|u| u.settings.as_ref());
    let auto = settings.is_some_and(|s| s.auto);
    let held = it.update.is_some_and(|u| u.held.is_some());
    let at = it.update.and_then(|u| u.at).filter(|_| auto && !held);
    let offer = |title: String, line: String| match at {
        Some(at) => {
            let line = format!("Installs by itself at {}.", crate::words::clock(at.0, it.h24));
            Says::new(Some(Tone::Quiet), title, line).with(Button::Now)
        }
        None => Says::new(Some(Tone::Warning), title, line).with(Button::Update),
    };
    if let Some(ready) = ready {
        return offer("Update available".into(), named(ready));
    }
    let (mut rows, mut online, mut hands) = (Vec::new(), 0, 0);
    for m in &it.machines {
        let (node, claude) = (of(PartKind::Machine, Some(m.id)), of(PartKind::Claude, Some(m.id)));
        let late = behind(m.version, hub);
        let same = known(m.version) && known(hub) && !late;
        let (why, failed) = match (node.filter(|p| p.bad() && !same), claude.filter(|p| p.bad())) {
            (Some(node), _) => (why(node), true),
            (_, Some(claude)) => {
                let said = claude.message.as_deref().unwrap_or("the install failed");
                (format!("Claude Code: {}", sentence(&short(said))), true)
            }
            _ if !late => continue,
            _ if !m.online && auto => ("Offline. It updates when it's back.".into(), false),
            _ if !m.online => ("Offline. Update it when it's back.".into(), false),
            _ => match node.filter(|p| by_hand(p)) {
                Some(node) => {
                    hands += 1;
                    (sentence(&short(node.message.as_deref().unwrap_or_default())), false)
                }
                None => {
                    online += 1;
                    (named(m.version), false)
                }
            },
        };
        let (machine, name) = (m.id.into(), m.name.into());
        rows.push(Look { machine, name, why, failed });
    }
    let bad = rows.iter().filter(|r| r.failed).count() as u64;
    let are = |n: u64| format!("{} {} behind", count(n, "machine"), if n == 1 { "is" } else { "are" });
    let out = if bad > 0 {
        let title = format!("{} didn't update", count(bad, "machine"));
        Says::new(Some(Tone::Danger), title, "").with(Button::Again)
    } else if online > 0 {
        offer(are(online + hands), String::new())
    } else if hands > 0 {
        Says::new(Some(Tone::Warning), are(hands), "")
    } else if known(hub) {
        Says::new(Some(Tone::Quiet), "Up to date", named(hub))
    } else if hub.is_empty() {
        Says::new(None, "Version unknown", "The workspace hasn't said which fleetd it runs.")
    } else {
        Says::new(None, "Version unknown", "The workspace runs a local build, which doesn't update itself.")
    };
    Says { rows, ..out }
}

/// Whether it is still worth saying: it goes on, or it ended lately and nothing newer is there.
fn shown(run: &Release, ready: Option<&str>, now: i64) -> bool {
    let Some(ended) = run.finished else {
        return true;
    };
    let left = run.parts.iter().any(|p| p.bad() || by_hand(p));
    let newer = matches!((ready, &run.to), (Some(a), Some(b)) if compare(a, b) == Some(Ordering::Greater));
    !newer && now - ended.0 < if left { LEFT_MS } else { NEWS_MS }
}

/// One that goes on: the workspace itself first, then its machines.
fn going(run: &Release, it: &Now) -> Says {
    let to = run.to.as_deref().map(named).unwrap_or_default();
    let own = run.parts.iter().find(|p| p.kind == PartKind::Workspace);
    if own.is_some_and(Part::going) {
        return Says::new(Some(Tone::Quiet), "Updating the workspace…", to);
    }
    // The machines that wait for their agents, and when the last of them installs whatever runs.
    let waits = |p: &&Part| p.kind == PartKind::Machine && p.state == Going::Waiting && p.until.is_some();
    let waiting: Vec<_> = run.parts.iter().filter(waits).filter(|_| !run.now).collect();
    let by = waiting.iter().filter_map(|p| p.until).map(|at| at.0).max();
    let since = it.now - it.moved;
    let left = it.update.is_some_and(|u| u.left_over);
    let is_in = own.is_some_and(|p| matches!(p.state, Going::Done | Going::Current));
    if it.live && is_in && by.is_none() && (left || since >= STALE_MS) {
        let line = if left {
            "Nothing in the workspace is moving it forward any more.".into()
        } else {
            format!("Nothing has changed for {} minutes.", since / 60_000)
        };
        return Says::new(Some(Tone::Danger), "The update stopped", line).with(Button::Over);
    }
    let nodes: Vec<_> = run.parts.iter().filter(|p| p.kind == PartKind::Machine).collect();
    let done = |machine: &Option<String>| {
        let mut its = run.parts.iter().filter(|p| p.kind != PartKind::Workspace && p.machine == *machine);
        its.all(|p| !p.going())
    };
    let title = match &nodes[..] {
        [] => "Updating…".into(),
        [one] => format!("Updating {}…", one.name),
        all => {
            let done = all.iter().filter(|p| done(&p.machine)).count();
            format!("Updating the machines · {done} of {}", all.len())
        }
    };
    let line = by.map_or(to, |by| {
        let by = crate::words::clock(by, it.h24);
        match waiting.iter().filter_map(|p| p.agents).sum::<u64>() {
            0 => format!("Waiting for what runs there to end, {by} at the latest."),
            1 => format!("Waiting for 1 agent to finish its step, {by} at the latest."),
            n => format!("Waiting for {n} agents to finish their step, {by} at the latest."),
        }
    });
    Says::new(Some(Tone::Quiet), title, line)
}

fn updates(a: &Act) -> bool {
    matches!(a, Act::Update { .. })
}
fn sets(a: &Act) -> bool {
    matches!(a, Act::Auto(_) | Act::Fast(_))
}

fn status(s: &App, cx: &Cx<App>, mine: &State) -> Says {
    let machines = mine.status.last.as_ref().map(computers).unwrap_or_default();
    let mut machines: Vec<_> = machines
        .into_iter()
        .map(|m| Machine {
            id: &m.id,
            name: &m.name,
            version: &m.version,
            online: m.status != Standing::Offline,
        })
        .collect();
    machines.sort_by_cached_key(|m| m.name.to_lowercase());
    let refused = failed(s, updates);
    says(&Now {
        update: mine.updates.kept.last.as_ref(),
        moved: mine.updates.moved,
        hub: Some(&*settings::about(s).version).filter(|v| !v.is_empty()),
        machines,
        live: live(s),
        starting: busy(s, updates),
        refused: refused.as_deref(),
        now: cx.unix_ms(),
        h24: cx.uses_24_hour_time(),
    })
}

/// None in the cloud, which updates itself.
pub(super) fn card(s: &App, cx: &Cx<App>) -> Option<El> {
    if !settings::about(s).serves("hub_update_status") {
        return None;
    }
    let mine = &s.screens.machines;
    let kept = &mine.updates.kept;
    let mut rows = Vec::new();
    if kept.last.is_none() {
        rows = kept.view(s, cx, "how updates stand", super::again, |_| Vec::new());
    } else {
        rows.push(row(s, cx, status(s, cx, mine)));
    }
    if let Some(it) = kept.last.as_ref().and_then(|u| u.settings.as_ref()) {
        rows.extend(coming(cx, it, kept.last.as_ref().and_then(|u| u.held.as_deref())));
    }
    let speed = kept.last.as_ref().and_then(|u| u.settings.as_ref()).is_some_and(|it| it.speed.is_some());
    let names = (!speed).then_some("hub.update_speed");
    Some(super::list::found(names, parts::card(cx, "Updates").reveal("hub.updates").children(rows)))
}

fn row(s: &App, cx: &Cx<App>, it: Says) -> El {
    let mut out = entry(cx, "updates.status", it.title);
    if let Some(tone) = it.tone {
        out = out.dot(tone);
    }
    out = lined(cx, out, &it.line);
    if let Some(button) = it.button {
        let (label, kind, over) = match button {
            Button::Update => ("Update", Kind::Primary, false),
            Button::Now => ("Update now", Kind::Secondary, false),
            Button::Again => ("Try again", Kind::Secondary, false),
            Button::Over => ("Start over", Kind::Secondary, true),
        };
        let press = move |s: &mut App| act(s, Act::Update { over });
        out = out.control(kit::button(cx, "updates.act", label, kind, press).disabled(!live(s)));
    }
    let looks = it.rows.into_iter().map(|look| {
        let tone = if look.failed { Tone::Danger } else { Tone::Warning };
        let row = entry(cx, format!("updates.{}", look.machine), look.name).dot(tone);
        lined(cx, row, &look.why).into()
    });
    let looks: Vec<El> = looks.collect();
    let status = rune::col().w_full().role("status").child(El::from(out));
    if looks.is_empty() {
        return status;
    }
    status.child(list("Machines to look at", looks))
}

/// A line that may have `code` in it.
fn lined(cx: &Cx<App>, row: Entry, words: &str) -> Entry {
    if words.contains('`') {
        let t = theme::of(cx);
        row.below(kit::said(t, words, theme::sm(), t.quiet).wrap().mt(-6.0))
    } else if words.is_empty() {
        row
    } else {
        row.line(words)
    }
}

const SPEED: &str = "Which builds of fleetd this workspace takes. Every build first passes a self-check on a fresh test workspace and runs on fleetd's cloud, then reaches workspaces in stages.\nFast: each build within hours of passing those checks (the default).\nSteady: only builds that have been out 2 days with no problems.";

/// How the next ones come.
fn coming(cx: &Cx<App>, it: &link::calls::machines::Settings, held: Option<&str>) -> Vec<El> {
    let on = it.auto;
    let turn = move |s: &mut App| {
        if live(s) && !busy(s, sets) {
            act(s, Act::Auto(!on));
        }
    };
    let auto = switch_row(cx, "hub.auto_update", "Update automatically", on, turn);
    let auto = match held.filter(|_| on) {
        Some(held) => auto.line(sentence(&short(held))),
        None => auto,
    };
    let mut out = vec![auto.into()];
    if let Some(speed) = &it.speed {
        let fast = speed != "steady";
        let pick = move |s: &mut App, to: bool| {
            if to != fast && live(s) && !busy(s, sets) {
                act(s, Act::Fast(to));
            }
        };
        let choice = choice(cx, "updates.speed", "Update speed", &[(true, "Fast"), (false, "Steady")], fast, pick);
        let row = setting(cx, "Update speed").reveal("hub.update_speed").hint(SPEED);
        out.push(row.control(choice).into());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_newer_of_two_builds() {
        let newer = |a, b| compare(a, b) == Some(Ordering::Greater);
        assert!(newer("0.10.0", "0.9.9") && newer("1.0.0", "1.0.0-edge.4"));
        assert!(newer("1.0.0-edge.10", "1.0.0-nightly.9"), "a nightly is an Edge one");
        assert_eq!(compare("v1.0.0+abc", "1.0.0"), Some(Ordering::Equal));
        assert_eq!(compare("mine", "1.0.0"), None);
        assert!(!behind("0.0.0", "1.0.0"), "one made by hand says nothing");
    }

    #[test]
    fn an_edge_build_is_named_without_its_zone_and_commit() {
        assert_eq!(short("On Edge · 3 Nov 14:00 UTC · a1b2c3d now"), "On Edge · 3 Nov 14:00 now");
        assert_eq!(short("On 0.9.0"), "On 0.9.0");
    }
}
