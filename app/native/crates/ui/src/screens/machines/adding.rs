//! Add machine: the ways in, the machines the workspace reaches over SSH, what would run on one, and how that goes.
//!
//! It is a card over the list, behind the page's button, and over a machine's own page for its Repair. One that goes on
//! in the workspace, or failed and wasn't left, shows by itself.

use link::calls::machines::{Act, Found, From, HERE, Here, How, Plan, Run, Standing, Step, StepState};
use link::model::Trouble;
use rune::{Cx, El, Tx, col, row, text};

use super::look::{capital, sentence};
use super::{State, act, busy, command, here, joins, open};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::icons;
use crate::kit::{self, Kind, Selects};
use crate::screens::settings::parts::{Tone, card, list, live, loading, note, notice, said, setting};
use crate::screens::settings::about;
use crate::theme::{self, radius};

#[derive(Default)]
pub(super) struct Mine {
    pub view: Option<View>,
    /// The ways in stand behind what is on show; without them, what goes back is the page.
    pub ways: bool,
    /// This computer's own first, then the workspace's.
    pub runs: Option<Vec<Run>>,
    /// The runs that were left.
    pub left: Vec<String>,
    /// What this computer is.
    pub here: Option<Here>,
    plan: Option<Plan>,
    /// The steps show what they run.
    commands: bool,
    pub joins: joins::Mine,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum View {
    Choose,
    Hosts,
    Plan(Found),
    /// By its id.
    Run(String),
    /// The command one joins with by itself; with a machine, what makes that one work again. `mac`: the agents' Mac.
    Line { machine: Option<String>, mac: bool },
    /// The digits the agents' Mac joins with.
    Mac,
}

impl Mine {
    /// Another page: what was open on the one before goes, but not that a run was left.
    pub fn leave(&mut self) {
        self.ways = false;
        self.goes(None);
    }

    /// What was made to join with goes with its card.
    pub fn goes(&mut self, view: Option<View>) {
        (self.view, self.plan, self.commands, self.joins) = (view, None, false, Default::default());
    }

    /// The run on show doesn't come back by itself.
    fn done_with(&mut self) {
        if let Some(View::Run(id)) = &self.view {
            self.left.push(id.clone());
        }
    }

    /// The run that goes on, or the newest if it failed, so its Retry is a click away.
    pub fn follow(&mut self) {
        let all = self.runs.as_deref().unwrap_or_default();
        let going = all.iter().find(|r| r.state == How::Running);
        let run = going.or_else(|| all.first().filter(|r| r.state == How::Failed));
        let run = run.filter(|r| !self.left.contains(&r.id));
        if let Some(run) = run.filter(|_| self.view.is_none()) {
            self.view = Some(View::Run(run.id.clone()));
        }
    }
}

pub(super) fn runs(s: &mut App, mut runs: Vec<Run>) {
    let mine = &mut s.screens.machines;
    let own = mine.adds.runs.take().into_iter().flatten().find(|r| r.id == HERE);
    runs.splice(..0, own);
    mine.adds.runs = Some(runs);
    if mine.open.is_none() {
        mine.adds.follow();
    }
}

/// The one just started: it is on show unless the person went elsewhere meanwhile, or on to another machine's plan.
pub(super) fn run(mine: &mut Mine, run: Run) {
    let shows = match &mine.view {
        Some(View::Plan(it)) => it.host == run.host,
        Some(View::Choose | View::Run(_)) => true,
        _ => false,
    };
    if shows {
        mine.goes(Some(View::Run(run.id.clone())));
    }
    let all = mine.runs.get_or_insert_default();
    all.retain(|r| r.id != run.id);
    all.insert(0, run);
}

pub(super) fn plan(mine: &mut Mine, plan: Plan) {
    if matches!(&mine.view, Some(View::Plan(it)) if it.host == plan.host) {
        mine.plan = Some(plan);
    }
}

/// The page's button.
pub(super) fn start(s: &mut App, tx: &mut Tx) {
    let first = if has_hosts(s) { "add.hosts" } else { "add.line" };
    let mine = &mut s.screens.machines.adds;
    mine.ways = true;
    mine.goes(Some(View::Choose));
    tx.focus_when_shown(first, tx.by_keys());
}

/// What makes this machine work again: the steps for one the workspace reaches, else the command to run on it. The
/// agents' Mac always joins by itself.
pub(super) fn repair(s: &mut App, id: &str, tx: &mut Tx) {
    if s.screens.machines.computer(id).is_some_and(|m| m.mac) {
        return joins::opens_line(s, Some(id.into()), true, tx);
    }
    let hosts = s.screens.machines.hosts.last.as_deref().unwrap_or_default();
    let host = hosts.iter().find(|h| h.machine == id && (h.from == From::Itself || h.host.is_some()));
    if let Some(host) = host {
        let host = Found { joined: true, ..host.clone() };
        return plans(s, host, tx);
    }
    joins::opens_line(s, Some(id.into()), false, tx);
}

pub(super) fn has_hosts(s: &App) -> bool {
    about(s).serves("machine_hosts")
}

fn plans(s: &mut App, host: Found, tx: &mut Tx) {
    let ask = Act::Plan(host.host.clone());
    s.screens.machines.adds.goes(Some(View::Plan(host)));
    act(s, ask);
    tx.focus_when_shown("add.back", tx.by_keys());
}

fn close(s: &mut App, tx: &mut Tx) {
    let mine = &mut s.screens.machines.adds;
    mine.done_with();
    mine.leave();
    let to = if s.screens.machines.on().is_some() { "machine.repair" } else { "hub.add-machine" };
    tx.focus_when_shown(to, tx.by_keys());
}

/// One step back: to the ways in where they were opened, else off the page.
fn back(s: &mut App, tx: &mut Tx) {
    let mine = &mut s.screens.machines.adds;
    if !mine.ways {
        return close(s, tx);
    }
    mine.done_with();
    let (view, to) = match mine.view {
        Some(View::Plan(_)) => (View::Hosts, "add.back"),
        _ => (View::Choose, "add.close"),
    };
    mine.goes(Some(view));
    tx.focus_when_shown(to, tx.by_keys());
}

fn online(mine: &State, id: &str) -> bool {
    mine.computer(id).is_some_and(|m| m.status != Standing::Offline)
}

// Drawn

pub(super) fn shown(s: &App, cx: &Cx<App>) -> Option<El> {
    let mine = &s.screens.machines.adds;
    Some(match mine.view.as_ref()? {
        View::Choose => choose(s, cx),
        View::Hosts => hosts(s, cx),
        View::Line { machine, mac } => joins::line(s, cx, machine.as_deref(), *mac),
        View::Mac => joins::code(s, cx),
        View::Plan(host) => planned(s, cx, host),
        View::Run(id) => match (mine.runs.as_ref(), mine.runs.iter().flatten().find(|r| r.id == *id)) {
            (_, Some(run)) => goes(s, cx, run),
            (Some(_), None) => {
                let words = "The workspace restarted and lost track of this setup. Add the machine again; steps already done are skipped.";
                card(cx, "Add machine").child(note(cx, words)).child(foot([back_button(cx)])).into()
            }
            _ => card(cx, "Add machine").child(loading(cx)).into(),
        },
    })
}

pub(super) fn back_button(cx: &Cx<App>) -> El {
    kit::button(cx, "add.back", "Back", Kind::Secondary, back).build()
}

pub(super) fn done_button(cx: &Cx<App>) -> El {
    kit::button(cx, "add.done", "Done", Kind::Secondary, close).build()
}

/// What to do next, at the card's foot.
pub(super) fn foot(buttons: impl IntoIterator<Item = El>) -> El {
    row().w_full().flex_wrap().items_center().gap(8.0).pt(6.0).pb(7.0).children(buttons)
}

fn choose(s: &App, cx: &Cx<App>) -> El {
    let able = live(s);
    let line = match able {
        true => "Runs agents, their browsers and devices. Joining installs Claude Code if it isn't there.",
        false => "Connect to the workspace to add a machine.",
    };
    let mut out = card(cx, "Add machine").intro(line);
    out = out.aside(kit::icon_button(cx, "add.close", &icons::X, "Close", 28.0, close));
    out = out.child(here::row(s, cx)).children(not_started(s, cx));
    if has_hosts(s) {
        let go = |s: &mut App, tx: &mut Tx| {
            s.screens.machines.adds.goes(Some(View::Hosts));
            tx.focus_when_shown("add.back", tx.by_keys());
        };
        let button = kit::button(cx, "add.hosts", "Choose…", Kind::Secondary, go).disabled(!able);
        let row = setting(cx, "A machine the workspace can reach").hint("One the workspace can reach over SSH.");
        out = out.child(row.control(button));
    }
    let (other, hint) = match has_hosts(s) {
        true => ("Any other machine", "Any computer that reaches the workspace, with one command in its terminal."),
        false => ("Another machine", "One command to paste in its terminal. On fleetd cloud, machines join this way, not over SSH."),
    };
    let go = |s: &mut App, tx: &mut Tx| joins::opens_line(s, None, false, tx);
    let button = kit::button(cx, "add.line", "Get the command…", Kind::Secondary, go).disabled(!able);
    out = out.child(setting(cx, other).hint(hint).control(button));
    let button = kit::button(cx, "add.mac", "Set up…", Kind::Secondary, joins::opens_mac).disabled(!able);
    out.child(setting(cx, "A Mac for agents").hint("For iOS builds and simulators.").control(button)).into()
}

/// The machine the workspace itself runs on, where a command that lets it reach another one runs.
fn home(s: &App) -> &str {
    let hosts = s.screens.machines.hosts.last.as_deref().unwrap_or_default();
    let own = hosts.iter().find(|h| h.from == From::Itself);
    own.map_or("the workspace's machine", |h| &h.machine)
}

/// Where the workspace found it, and its address where that says more than its name.
fn from(host: &Found) -> String {
    let from = match &host.from {
        From::Itself => "the workspace's own machine",
        From::SetUp => "set up from this workspace",
        From::Config => "~/.ssh/config",
        From::Tailnet => "tailnet",
        From::Other(word) => word,
    };
    match host.host.as_ref().filter(|at| **at != host.machine) {
        Some(at) => format!("{at} · {from}"),
        None => from.into(),
    }
}

fn hosts(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let words = "The workspace connects with its own SSH keys, so `ssh <host> true` must work from the workspace without a password.";
    let words = kit::said(t, words, theme::sm(), t.quiet).wrap();
    let out = card(cx, "A machine the workspace can reach").child(col().w_full().mt(-8.0).pb(8.0).child(words));
    let kept = &s.screens.machines.hosts;
    let body = match (&kept.trouble, &kept.last) {
        (Some(why), _) if live(s) => {
            let again = kit::button(cx, "add.hosts.again", "Try again", Kind::Secondary, super::again).build();
            notice(cx, Tone::Danger, format!("Couldn't list them: {}", said(why)), Some(again))
        }
        (_, None) => note(cx, "Looking…"),
        (_, Some(all)) if all.is_empty() => {
            let home = home(s);
            let words = format!("The workspace finds none. Name the machine in ~/.ssh/config on {home}, or add it as any other machine.");
            note(cx, words)
        }
        (_, Some(all)) => {
            // Those that aren't machines yet first, each group as the workspace listed it.
            let (old, new): (Vec<_>, Vec<_>) = all.iter().partition(|h| h.joined);
            list("Hosts", new.into_iter().chain(old).map(|h| host(s, cx, h)))
        }
    };
    out.child(body).child(foot([back_button(cx)])).into()
}

fn host(s: &App, cx: &Cx<App>, it: &Found) -> El {
    let (label, kind, more) = match it.joined {
        true => ("Repair…", Kind::Quiet, " · a machine already"),
        false => ("Plan…", Kind::Secondary, ""),
    };
    let found = it.clone();
    let go = move |s: &mut App, tx: &mut Tx| plans(s, found.clone(), tx);
    let button = kit::button(cx, format!("add.plan.{}", it.machine), label, kind, go).disabled(!live(s));
    setting(cx, &*it.machine).line(format!("{}{more}", from(it))).control(button).into()
}

fn planned(s: &App, cx: &Cx<App>, host: &Found) -> El {
    let mine = &s.screens.machines;
    let name = &host.machine;
    let ask = Act::Plan(host.host.clone());
    let why = mine.failed.iter().find(|(a, _)| *a == ask).map(|(_, why)| why);
    let verb = if host.joined { "Repair" } else { "Add" };
    let line = match &mine.adds.plan {
        Some(plan) => format!("{} · {}. Nothing has changed on it yet.", plan.platform, from(host)),
        None => format!("Reading {name} over SSH; nothing changes on it."),
    };
    let mut out = card(cx, format!("{verb} {name}")).intro(line);
    let add = Act::Add(host.host.clone());
    let able = live(s) && !busy(s, |a| matches!(a, Act::Add(_)));
    let main = match (why, &mine.adds.plan) {
        (Some(why), _) => {
            out = out.child(unread(s, cx, host.host.as_deref(), why));
            let again = move |s: &mut App, _: &mut Tx| act(s, ask.clone());
            kit::button(cx, "add.again", "Try again", Kind::Primary, again).disabled(!able)
        }
        (None, plan) => {
            out = match plan {
                Some(plan) => out.child(steps(s, cx, &plan.steps)).children(notes(cx, &plan.notes)),
                None => out.child(note(cx, "Reading the machine…")),
            };
            let ready = able && plan.is_some();
            let go = move |s: &mut App, _: &mut Tx| act(s, add.clone());
            kit::button(cx, "add.go", format!("{verb} {name}"), Kind::Primary, go).disabled(!ready)
        }
    };
    out = out.children(not_started(s, cx));
    out.child(foot([main.build(), back_button(cx)])).into()
}

/// Why the workspace didn't start on the machine at all.
fn not_started(s: &App, cx: &Cx<App>) -> Option<El> {
    let why = super::failed(s, |a| matches!(a, Act::Add(_)))?;
    Some(col().w_full().py(6.0).child(notice(cx, Tone::Danger, why, None)))
}

/// Why the workspace couldn't read the machine, and what to run on its own for it; else the workspace's words.
fn unread(s: &App, cx: &Cx<App>, host: Option<&str>, why: &Trouble) -> El {
    let out = col().w_full().gap(12.0).py(6.0);
    let Some((line, then)) = host.and_then(|host| over_ssh(host, &why.message)) else {
        return out.child(notice(cx, Tone::Danger, said(why), None));
    };
    let first = why.message.lines().next().unwrap_or_default();
    let quiet = |words: String| text(words).font(theme::sm()).color(theme::of(cx).quiet).wrap();
    out.child(notice(cx, Tone::Danger, sentence(first), None))
        .child(quiet(format!("Run on {}:", home(s))))
        .child(command(s, cx, "add.ssh", &line))
        .child(quiet(then))
}

const UNREACHABLE: [&str; 9] = [
    "could not resolve hostname",
    "name or service not known",
    "connection refused",
    "connection timed out",
    "operation timed out",
    "no route to host",
    "network is unreachable",
    "connection closed by remote host",
    "host is down",
];

/// What to run on the workspace's machine when ssh itself failed, which ends with 255, and what comes of it. Any other
/// failure is of the machine that was read.
fn over_ssh(host: &str, message: &str) -> Option<(String, String)> {
    let said = message.to_lowercase();
    let has = |words: &str| said.contains(words);
    if !has("(exit 255)") {
        return None;
    }
    Some(if has("remote host identification has changed") {
        (
            format!("ssh-keygen -R {host} && ssh {host} true"),
            format!("{host}'s host key changed, as when it is reinstalled. If you expected that, this forgets the old key and shows the new one: check it, answer yes, then Try again."),
        )
    } else if has("host key verification failed") {
        (
            format!("ssh {host} true"),
            format!("It shows {host}'s host key: check it, answer yes, then Try again."),
        )
    } else if has("permission denied") || has("too many authentication failures") {
        (
            format!("ssh-copy-id {host}"),
            format!("It asks for {host}'s password once, then the workspace logs in with its key. Then Try again."),
        )
    } else if UNREACHABLE.iter().any(|words| has(words)) {
        (
            format!("ssh {host} true"),
            format!("{host} didn't answer: check it is on and awake, on the workspace's network or tailnet, and has SSH on (a Mac: System Settings › General › Sharing › Remote Login). This tries it again from the workspace; then Try again."),
        )
    } else {
        return None;
    })
}

/// How a run goes, or went.
fn goes(s: &App, cx: &Cx<App>, run: &Run) -> El {
    let (mine, name) = (&s.screens.machines, &run.machine);
    let own = run.id == HERE;
    let title = match &run.host {
        None if own => format!("{name}, this computer"),
        None => format!("{name}, the workspace's own machine"),
        Some(host) if host == name => name.clone(),
        Some(host) => format!("{name} · {host}"),
    };
    let line = match run.state {
        How::Failed => format!("Couldn't add {name}."),
        How::Done if online(mine, name) => format!("{name} is online."),
        How::Done => format!("{name} is set up; waiting for it to come online."),
        _ => format!("Adding {name}. You can leave this page: it carries on, and comes back here."),
    };
    let mut all = run.steps.clone();
    all.extend(own.then(|| here::waits(run, online(mine, name))));
    let mut out = card(cx, title).intro(line).child(steps(s, cx, &all));
    if run.state == How::Failed {
        let t = theme::of(cx);
        let first = run.message.as_deref().and_then(|m| m.lines().next()).map(sentence).unwrap_or_default();
        let fix = run.fix.as_deref().map(sentence).unwrap_or_default();
        let fix = (!fix.is_empty()).then(|| kit::said(t, &fix, theme::sm(), t.quiet).wrap());
        let why = (!first.is_empty()).then(|| notice(cx, Tone::Danger, first, None));
        out = out.child(col().w_full().gap(8.0).py(6.0).children(why).children(fix));
    }
    out = out.children(notes(cx, &run.notes)).children(not_started(s, cx));
    match run.state {
        How::Failed => {
            let again = Act::Add(run.host.clone());
            let able = live(s) && !busy(s, |a| *a == again);
            let name = name.clone();
            let go = move |s: &mut App, _: &mut Tx| match own {
                true => here::join(s, name.clone()),
                false => act(s, again.clone()),
            };
            let retry = kit::button(cx, "add.retry", "Retry", Kind::Primary, go).disabled(!able).build();
            out.child(foot([retry, back_button(cx)])).into()
        }
        How::Done => {
            let opens = online(mine, name).then(|| {
                let id = name.clone();
                let go = move |s: &mut App, tx: &mut Tx| {
                    open(s, &id);
                    tx.focus_when_shown("settings.back", tx.by_keys());
                };
                kit::button(cx, "add.open", format!("Open {name}"), Kind::Primary, go).build()
            });
            out.child(foot(opens.into_iter().chain([done_button(cx)]))).into()
        }
        _ => out.into(),
    }
}

/// What runs there, each a mark and a word; their commands when asked for, and always the failed one's.
fn steps(s: &App, cx: &Cx<App>, all: &[Step]) -> El {
    let shows = s.screens.machines.adds.commands;
    let rows = all.iter().map(|it| step(cx, it, shows || it.state == StepState::Failed));
    let rows = col().w_full().gap(8.0).role("list").label("Steps").children(rows);
    let more = all.iter().any(|it| it.command.is_some()).then(|| {
        let label = if shows { "Hide commands" } else { "Show commands" };
        let turn = |s: &mut App| s.screens.machines.adds.commands ^= true;
        kit::button(cx, "add.commands", label, Kind::Link, turn).build()
    });
    col().w_full().items_start().gap(4.0).pt(2.0).pb(8.0).child(rows).children(more)
}

/// The longest command that is shown whole.
const LONG: usize = 240;

fn step(cx: &Cx<App>, it: &Step, command: bool) -> El {
    let t = theme::of(cx);
    let (mark, color) = match it.state {
        StepState::Running => (Glyph::Working, t.text),
        StepState::Done => (Glyph::Done, t.text),
        StepState::Failed => (Glyph::Failed, t.danger),
        _ => (Glyph::Queued, t.quiet),
    };
    let mono = || theme::xs().mono().lh(18.0);
    let line = it.command.as_ref().filter(|_| command).map(|line| {
        let words = match line.char_indices().nth(LONG) {
            Some((end, _)) => format!("{}…", &line[..end]),
            None => line.clone(),
        };
        text(words).font(mono()).color(t.faint).wrap_anywhere().selects(t)
    });
    let output = it.output.as_deref().map(str::trim).filter(|out| !out.is_empty());
    let output = output.and_then(|out| match it.state {
        // One short line worth showing ("enrolled"), never a file's content.
        StepState::Done if !out.contains('\n') && out.chars().count() < 120 => {
            Some(text(format!("→ {out}")).font(mono()).color(t.quiet).wrap_anywhere())
        }
        StepState::Failed => {
            let words = text(out.to_string()).font(mono()).color(t.text).wrap_anywhere().selects(t);
            let out = col().key(format!("step.{}.output", it.title)).w_full().max_h(240.0).scroll(rune::ScrollSpec::default());
            Some(out.px(12.0).py(8.0).radius(radius::SM).fill(t.inset).child(words))
        }
        _ => None,
    });
    let title = text(capital(&it.title)).font(theme::sm()).color(color).wrap();
    let words = col().grow(1.0).min_w(0.0).items_start().gap(2.0).child(title).children(line).children(output);
    let mark = row().size(10.0, theme::sm().line_height).items_center().shrink_by(0.0).child(glyph(t, mark, &it.title, 2.0));
    row().w_full().gap(12.0).items_start().role("listitem").child(mark).child(words)
}

fn notes(cx: &Cx<App>, notes: &[String]) -> Option<El> {
    let t = theme::of(cx);
    let one = |words: &String| kit::said(t, words, theme::sm(), t.quiet).wrap();
    (!notes.is_empty()).then(|| col().w_full().gap(4.0).pb(8.0).children(notes.iter().map(one)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_to_run_when_ssh_itself_failed() {
        let run = |said: &str| over_ssh("nas", &format!("ssh nas failed (exit 255): {said}")).map(|(line, _)| line);
        assert_eq!(run("Permission denied (publickey).").as_deref(), Some("ssh-copy-id nas"));
        assert_eq!(run("Host key verification failed.").as_deref(), Some("ssh nas true"));
        let changed = run("@ REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.");
        assert_eq!(changed.as_deref(), Some("ssh-keygen -R nas && ssh nas true"));
        assert_eq!(run("connect to host nas port 22: Connection refused").as_deref(), Some("ssh nas true"));
        assert_eq!(run("something else"), None);
        assert_eq!(over_ssh("nas", "sh: uname: not found (exit 127): Permission denied"), None);
    }
}
