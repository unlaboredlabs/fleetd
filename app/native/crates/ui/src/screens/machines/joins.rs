//! A machine that joins by itself: the line to paste in its terminal, and the six digits a Mac takes. Either works once
//! and for a while; it is shown while its card is open, and what is kept of it goes with the card.

use link::calls::machines::{Act, Code, CodeState, Heard, Line, Standing};
use link::model::Conn;
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::adding::{View, back_button, done_button, foot};
use super::{State, able, act, busy, copy_button, failed, guide, open};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::kit::{self, Kind, Selects, field::field};
use crate::screens::settings::parts::{Tone, card, live, note, notice};
use crate::theme::{self, Weight, radius};
use crate::words;

#[derive(Default)]
pub(super) struct Mine {
    name: TextEdit,
    /// What is wrong with the name is said once it was tried.
    tried: bool,
    /// The name a line is being made for.
    asked: Option<String>,
    line: Option<Made<Line>>,
    code: Option<Made<Code>>,
    /// How the workspace has the code.
    taken: Option<CodeState>,
    /// Agents were asked to run on the machine that joined.
    moved: bool,
}

/// What was made to join a machine with, and what became of that machine since.
struct Made<T> {
    it: T,
    machine: String,
    /// It was online already: then only a new start of its fleetd says that it joined.
    was_online: bool,
    back: bool,
}

/// How long what a Mac gets for its code works: a join that isn't done by then has stopped.
const JOINING_MS: i64 = 15 * 60_000;

impl<T> Made<T> {
    fn new(mine: &State, it: T, machine: String) -> Self {
        let was_online = online(mine, &machine);
        Self { it, machine, was_online, back: false }
    }

    fn joined(&self, mine: &State) -> bool {
        online(mine, &self.machine) && (!self.was_online || self.back)
    }
}

fn online(mine: &State, id: &str) -> bool {
    mine.computer(id).is_some_and(|m| m.status != Standing::Offline)
}

/// Why a name can't be a machine's.
fn wrong(name: &str) -> Option<&'static str> {
    let fine = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
    if name.is_empty() {
        return Some("Give it a name: how the workspace and its agents will call it.");
    }
    (name.len() > 32 || !name.chars().all(fine)).then_some("Lower-case letters, digits and dashes, up to 32.")
}

/// Whether only the workspace's own computer reaches this address.
fn only_here(url: &str) -> bool {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let at = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = match at.strip_prefix('[') {
        Some(six) => six.split(']').next().unwrap_or_default(),
        None => at.split(':').next().unwrap_or_default(),
    };
    let host = host.to_ascii_lowercase();
    let own = host.starts_with("127.") && host.chars().all(|c| c.is_ascii_digit() || c == '.');
    matches!(&*host, "localhost" | "0.0.0.0" | "::" | "::1") || host.ends_with(".localhost") || own
}

// What happens

pub(super) fn opens_line(s: &mut App, machine: Option<String>, mac: bool, tx: &mut Tx) {
    let repairs = machine.is_some();
    let mine = &mut s.screens.machines.adds;
    let name = machine.clone().unwrap_or_else(|| if mac { "mac".into() } else { String::new() });
    mine.goes(Some(View::Line { machine, mac }));
    mine.joins.name = TextEdit::new(&name);
    if repairs {
        // It has its name: the command comes at once.
        make(s);
    }
    tx.focus_when_shown(if repairs { "add.back" } else { "add.name" }, tx.by_keys());
}

pub(super) fn opens_mac(s: &mut App, tx: &mut Tx) {
    s.screens.machines.adds.goes(Some(View::Mac));
    new_code(s);
    tx.focus_when_shown("add.back", tx.by_keys());
}

/// One code at a time: a new one ends the one before.
fn new_code(s: &mut App) {
    let at = match &s.conn {
        Conn::Live { hub, .. } => Some(hub.clone()),
        _ => None,
    };
    act(s, Act::Code { at });
}

/// A name that is a machine's already, which only a repair or the agents' Mac may take over.
fn exists(mine: &State, name: &str) -> bool {
    mine.computer(name).is_some()
}

fn make(s: &mut App) {
    let mine = &mut s.screens.machines;
    let Some(View::Line { machine, mac }) = mine.adds.view.clone() else { return };
    let name = mine.adds.joins.name.text.trim().to_string();
    let there = exists(mine, &name);
    mine.adds.joins.tried = true;
    let taken = there && machine.is_none() && !mac;
    if wrong(&name).is_some() || taken || mine.busy.iter().any(is_line) {
        return;
    }
    mine.adds.joins.asked = Some(name.clone());
    act(s, Act::Line { machine: name, again: machine.is_some() || there, mac });
}

fn is_line(act: &Act) -> bool {
    matches!(act, Act::Line { .. })
}
fn is_code(act: &Act) -> bool {
    matches!(act, Act::Code { .. })
}

/// What the workspace made, for the card that asked for it; and what it says of either since.
pub(super) fn heard(mine: &mut State, it: Heard) {
    match (it, mine.adds.view.as_ref()) {
        (Heard::Line(it), Some(View::Line { .. })) => {
            let Some(asked) = mine.adds.joins.asked.take() else { return };
            if it.machine.as_ref().is_none_or(|made| *made == asked) {
                mine.adds.joins.line = Some(Made::new(mine, it, asked));
            }
        }
        (Heard::Code(it), Some(View::Mac)) => {
            let machine = it.machine.clone();
            mine.adds.joins.code = Some(Made::new(mine, it, machine));
            mine.adds.joins.taken = None;
        }
        (Heard::CodeIs(state), Some(View::Mac)) => mine.adds.joins.taken = state,
        (Heard::Back(id), _) => restarted(mine, |machine| machine == id),
        _ => {}
    }
}

/// A machine that is offline now comes back only with its fleetd started anew.
pub(super) fn missed(mine: &mut State) {
    let machines = mine.status.last.iter().flat_map(|s| &s.machines);
    let off: Vec<_> = machines.filter(|m| m.status == Standing::Offline).map(|m| m.id.clone()).collect();
    restarted(mine, |machine| off.iter().any(|id| id == machine));
}

fn restarted(mine: &mut State, which: impl Fn(&str) -> bool) {
    let joins = &mut mine.adds.joins;
    if let Some(line) = joins.line.as_mut().filter(|m| which(&m.machine)) {
        line.back = true;
    }
    if let Some(code) = joins.code.as_mut().filter(|m| which(&m.machine)) {
        code.back = true;
    }
}

// How they stand

#[derive(Clone, Copy, Debug, PartialEq)]
enum Stands {
    Waiting,
    /// Still on the setup it had.
    Online,
    /// The Mac took its code.
    Used,
    Joined,
    /// It took the code, and never joined.
    Stalled,
    Expired,
    Closed,
    Revoked,
}

impl Stands {
    /// Nothing can join with it any more.
    fn over(self) -> bool {
        matches!(self, Self::Stalled | Self::Expired | Self::Closed | Self::Revoked)
    }
}

fn of_line(mine: &State, made: &Made<Line>, now: i64) -> Stands {
    if made.joined(mine) {
        return Stands::Joined;
    }
    match now >= made.it.until.0 {
        true => Stands::Expired,
        false if online(mine, &made.machine) => Stands::Online,
        false => Stands::Waiting,
    }
}

fn of_code(mine: &State, made: &Made<Code>, now: i64) -> Stands {
    if made.joined(mine) {
        return Stands::Joined;
    }
    match &mine.adds.joins.taken {
        Some(CodeState::Used) if now >= made.it.until.0 + JOINING_MS => Stands::Stalled,
        Some(CodeState::Used) => Stands::Used,
        Some(CodeState::Closed) => Stands::Closed,
        Some(CodeState::Revoked) => Stands::Revoked,
        Some(CodeState::Expired) => Stands::Expired,
        _ if now >= made.it.until.0 => Stands::Expired,
        _ => Stands::Waiting,
    }
}

// Drawn

/// A mark and a line, still: it changes by itself.
fn says(cx: &Cx<App>, how: Stands, words: String) -> El {
    let t = theme::of(cx);
    let mark = match how {
        Stands::Joined => Glyph::Done,
        Stands::Used => Glyph::Working,
        _ if how.over() => Glyph::Failed,
        _ => Glyph::Queued,
    };
    let color = if how.over() { t.danger } else { t.text };
    let mark = row().size(14.0, 20.0).center().shrink_by(0.0).child(glyph(t, mark, "add.stands", 3.0));
    let words = text(words).font(theme::md()).color(color).wrap().min_w(0.0).shrink();
    row().w_full().gap(8.0).items_start().py(6.0).role("status").child(mark).child(words)
}

/// It works until then, by this computer's clock; the card is drawn again when it doesn't.
fn until(cx: &Cx<App>, at: i64) -> String {
    if cx.unix_ms() < at {
        cx.wake_at_unix(at);
    }
    format!("The code works once, until {}.", words::clock(at, cx.uses_24_hour_time()))
}

fn quiet(cx: &Cx<App>, words: impl Into<String>) -> El {
    text(words.into()).font(theme::sm()).color(theme::of(cx).quiet).wrap()
}

fn problem(s: &App, cx: &Cx<App>, of: impl Fn(&Act) -> bool) -> Option<El> {
    let why = failed(s, of)?;
    Some(col().w_full().py(6.0).child(notice(cx, Tone::Danger, why, None)))
}

/// Goes to the page of the one that joined.
fn opens(cx: &Cx<App>, id: &str, label: String) -> El {
    let id = id.to_string();
    let go = move |s: &mut App, tx: &mut Tx| {
        open(s, &id);
        tx.focus_when_shown("settings.back", tx.by_keys());
    };
    kit::button(cx, "add.open", label, Kind::Primary, go).build()
}

pub(super) fn line(s: &App, cx: &Cx<App>, repairs: Option<&str>, mac: bool) -> El {
    let mine = &s.screens.machines;
    let joins = &mine.adds.joins;
    let made = joins.line.as_ref();
    let how = made.map(|made| of_line(mine, made, cx.unix_ms()));
    let title = match repairs {
        Some(id) => format!("Repair {}", mine.computer(id).map_or(id, |m| &m.name)),
        None if mac => "A Mac for agents".into(),
        None => "Any other machine".into(),
    };
    let intro = match (mac, repairs) {
        (true, _) => "Use Terminal or SSH as the Mac's signed-in user. For the first two permissions, connect with Apple Screen Sharing.",
        (_, Some(_)) => "Run this command in a terminal on it: it installs this workspace's fleetd again and joins the machine with a new code.",
        _ => "Run one command in a terminal on it: it installs this workspace's fleetd, and Claude Code if it isn't there, and joins. The machine must be able to reach the workspace.",
    };
    let guide = if mac { guide::parts(mine) } else { &[] };
    let mut out = card(cx, title).intro(intro);
    // The Mac's guide goes around the command: what comes before it, then, once it is made, what comes after.
    out = out.children(guide.first().map(|it| guide::part(s, cx, 1, it)));
    if repairs.is_none() {
        out = out.child(name(s, cx, mac, how));
    }
    out = out.children(problem(s, cx, is_line));
    match made {
        Some(made) => out = out.child(command(s, cx, made, mac)),
        None if busy(s, is_line) && repairs.is_some() => out = out.child(note(cx, "Making the command…")),
        None => {}
    }
    if mac {
        // What to do about the machine it replaces, only where it replaces one: a repair is of the agents' Mac itself.
        let replaces = repairs.is_none() && exists(mine, joins.name.text.trim());
        let after = guide.iter().skip(2).take(if replaces { 2 } else { 1 }).filter(|_| made.is_some());
        out = out.children(after.enumerate().map(|(ix, it)| guide::part(s, cx, ix + 2, it)));
        let own = "Agents act as this Mac account. To keep them out of yours, give them their own user.";
        out = out.child(col().w_full().py(6.0).child(quiet(cx, own)));
    }
    let machine = made.map(|made| &*made.machine).unwrap_or_default();
    out = out.children(how.map(|how| {
        let words = match how {
            Stands::Joined => format!("{machine} joined."),
            Stands::Online => format!("{machine} is online with its old setup. Run the command on it: it joins again once fleetd restarts there."),
            Stands::Expired => "The code expired before the command ran. Make a new one.".into(),
            _ => format!("Waiting for {machine}…"),
        };
        says(cx, how, words)
    }));
    let joined = how == Some(Stands::Joined);
    if joined && !mac && repairs.is_none() {
        out = out.children(offer(s, cx, machine));
    }
    let mut next = Vec::new();
    if joined && repairs.is_none() {
        next.push(opens(cx, machine, if mac { "Open Mac setup".into() } else { format!("Open {machine}") }));
    }
    let unmade = made.is_none() && failed(s, is_line).is_some();
    if repairs.is_some() && (how == Some(Stands::Expired) || unmade) {
        let label = if busy(s, is_line) { "Making…" } else { "Make a new command" };
        let make = kit::button(cx, "add.make", label, Kind::Primary, |s: &mut App| make(s));
        next.push(make.disabled(!able(s, is_line)).build());
    }
    next.push(if joined { done_button(cx) } else { back_button(cx) });
    out.child(foot(next)).into()
}

/// Its name in fleetd, and the button that makes its command.
fn name(s: &App, cx: &Cx<App>, mac: bool, how: Option<Stands>) -> El {
    let mine = &s.screens.machines;
    let joins = &mine.adds.joins;
    let typed = joins.name.text.trim();
    let there = how.is_none() && exists(mine, typed);
    let describe = match mac {
        true if there => format!("{typed} is a machine already: its line makes it the agents' Mac, keeping its name and history."),
        true => "Its name in fleetd. If this Mac runs fleetd already, give the name it has there: this command replaces that setup and keeps its history.".into(),
        false => "Its name in fleetd: lower-case letters, digits and dashes.".into(),
    };
    let taken = (there && !mac).then(|| format!("{typed} is a machine already: Repair it from the list."));
    let error = joins.tried.then(|| wrong(typed).map(String::from).or(taken)).flatten();
    let going = busy(s, is_line);
    // It is that machine's command from then on, till it can't be used any more.
    let set = going || how.is_some_and(|how| how != Stands::Expired);
    let at: fn(&mut App) -> &mut TextEdit = |s| &mut s.screens.machines.adds.joins.name;
    let it = field(cx, "add.name", "Name", &joins.name, at).mono().placeholder("laptop").describe(describe);
    let it = it.error(error).disabled(set).on_submit(|s, _| make(s)).build();
    let (label, kind) = match how {
        None => ("Make the command", Kind::Primary),
        Some(_) => ("Make a new command", Kind::Secondary),
    };
    let label = if going { "Making…" } else { label };
    let button = kit::button(cx, "add.make", label, kind, |s: &mut App| make(s)).disabled(going || !live(s));
    let button = how.is_none_or(|how| how == Stands::Expired).then(|| button.build());
    col().w_full().max_w(360.0).items_start().gap(12.0).py(6.0).child(it).children(button)
}

/// The command, whole, and how long it is good for.
fn command(s: &App, cx: &Cx<App>, made: &Made<Line>, mac: bool) -> El {
    let t = theme::of(cx);
    let line = &made.it.line.0;
    let words = text(line).font(theme::xs().mono().lh(20.0)).color(t.text).wrap_anywhere().selects(t);
    let copy = copy_button(s, cx, "add.line.copy".into(), "Copy", line);
    let shown = row().w_full().items_start().gap(12.0).pl(16.0).pr(12.0).py(12.0).radius(radius::MD).fill(t.inset);
    let shown = shown.role("group").label("The command").child(words.grow(1.0).min_w(0.0)).child(copy.shrink_by(0.0));
    let ends = until(cx, made.it.until.0);
    let more = match (mac, &made.it.commits_as) {
        (true, _) => "Paste it in Terminal or SSH. Keep Screen Sharing open for macOS prompts.".into(),
        (_, Some(who)) => format!("It joins as {}, committing as {who}.", made.machine),
        _ => format!("It joins as {}.", made.machine),
    };
    let at = &made.it.address;
    let near = only_here(at).then(|| {
        let words = format!("The workspace is only at {at}, which no other machine can reach, so this command works only on the workspace's own computer. For another machine, give the workspace its Tailscale or local network address with fleetd init --listen on the workspace's computer (Settings › Machines shows where it listens), then make the command again.");
        notice(cx, Tone::Warning, words, None)
    });
    col().w_full().gap(8.0).py(6.0).child(shown).child(quiet(cx, format!("{ends} {more}"))).children(near)
}

/// Where agents run on fleetd's computers alone, a machine that joined gets none until the person says so.
fn offer(s: &App, cx: &Cx<App>, machine: &str) -> Option<El> {
    let boxes = s.screens.machines.boxes.last.as_ref()?;
    let ours = |act: &Act| *act == Act::Where("ours_first".into());
    let going = busy(s, ours);
    let theirs = boxes.provided && boxes.linux.is_some() && boxes.linux.as_ref() == boxes.providers.first().map(|p| &p.id);
    if s.screens.machines.adds.joins.moved && !going && !theirs {
        return Some(quiet(cx, format!("Agents run on {machine} first now, then on fleetd's computers.")));
    }
    if !theirs {
        return None;
    }
    let go = |s: &mut App, _: &mut Tx| {
        s.screens.machines.adds.joins.moved = true;
        act(s, Act::Where("ours_first".into()));
    };
    let label = if going { "Moving…" } else { "Run agents here too" };
    let button = kit::button(cx, "add.offer", label, Kind::Secondary, go).disabled(going || !live(s)).build();
    let words = format!("Agents still run on fleetd's computers. Run them on {machine} too?");
    let words = text(words).font(theme::sm()).color(theme::of(cx).text).wrap().min_w(0.0).shrink();
    let why = failed(s, ours).map(|why| notice(cx, Tone::Danger, format!("Not changed: {why}"), None));
    let asks = row().w_full().flex_wrap().items_center().gap(8.0).child(words).child(button);
    Some(col().w_full().gap(8.0).py(6.0).child(asks).children(why))
}

/// Six digits in two halves, to read across a desk.
fn halves(code: &str) -> String {
    match code.len() == 6 && code.is_ascii() {
        true => format!("{} {}", &code[..3], &code[3..]),
        false => code.into(),
    }
}

pub(super) fn code(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let mine = &s.screens.machines;
    let made = mine.adds.joins.code.as_ref();
    let how = made.map(|made| of_code(mine, made, cx.unix_ms()));
    let mut out = card(cx, "A Mac for agents")
        .intro("It runs no agents and holds none of your keys. Your own account on it is fine.");
    let steps = [
        "No display? Enable Apple Screen Sharing once, in person or through device management. Connect and choose Set up this Mac for agents in fleetd.",
        "Type this code there:",
    ];
    let steps = steps.into_iter().enumerate().map(|(ix, words)| {
        let number = text(format!("{}.", ix + 1)).font(theme::sm()).color(t.quiet).w(16.0).shrink_by(0.0);
        let words = text(words).font(theme::sm()).color(t.text).wrap().min_w(0.0).shrink();
        row().w_full().role("listitem").child(number).child(words)
    });
    out = out.child(col().w_full().gap(4.0).py(4.0).role("list").children(steps));
    if let (Some(made), Some(how)) = (made, how) {
        let digits = if how.over() { "––– –––".into() } else { halves(&made.it.code.0) };
        let gone = matches!(how, Stands::Expired | Stands::Joined);
        let style = rune::TextStyle::new(34.0, 400.0).mono().strong().lh(40.0).tracking(4.0);
        let digits = text(digits).key("add.code").font(style).color(if gone { t.faint } else { t.text }).selects(t);
        let at = match &made.it.address {
            Some(at) => format!("Joins as {}. Should the Mac ask for the workspace: {at}", made.machine),
            None => made.it.next.clone().unwrap_or_default(),
        };
        let at = (!at.is_empty()).then(|| text(at).font(theme::xs()).color(t.quiet).wrap_anywhere());
        out = out.child(col().w_full().items_start().gap(4.0).py(6.0).child(digits).children(at));
        out = out.child(says(cx, how, code_says(cx, made, how)));
    } else if busy(s, is_code) {
        out = out.child(note(cx, "Making a code…"));
    }
    out = out.children(problem(s, cx, is_code));
    let mut next = Vec::new();
    let joined = how == Some(Stands::Joined);
    if let Some(made) = made.filter(|_| joined) {
        next.push(opens(cx, &made.machine, "Open Mac setup".into()));
    }
    let none = made.is_none() && !busy(s, is_code);
    if none || how.is_some_and(|how| how.over() || how == Stands::Used) {
        let label = if busy(s, is_code) { "Making…" } else { "New code" };
        let kind = if how == Some(Stands::Used) { Kind::Secondary } else { Kind::Primary };
        let new = kit::button(cx, "add.code.new", label, kind, |s: &mut App| new_code(s));
        next.push(new.disabled(!able(s, is_code)).build());
    }
    if joined {
        next.push(done_button(cx));
    } else {
        next.push(back_button(cx));
        let line = |s: &mut App, tx: &mut Tx| opens_line(s, None, true, tx);
        next.push(kit::button(cx, "add.terminal", "Use Terminal instead", Kind::Ghost, line).build());
    }
    out.child(foot(next)).into()
}

fn code_says(cx: &Cx<App>, made: &Made<Code>, how: Stands) -> String {
    let (machine, end) = (&made.machine, made.it.until.0);
    match how {
        Stands::Joined => format!("{machine} joined. Follow the live checks to finish setup."),
        Stands::Used | Stands::Online => {
            if cx.unix_ms() < end + JOINING_MS {
                cx.wake_at_unix(end + JOINING_MS);
            }
            format!("The Mac took the code and is joining as {machine}… Should its window say setup stopped, make a new code.")
        }
        Stands::Stalled => format!("The Mac took the code but {machine} never joined, so setup stopped there. Make a new one."),
        Stands::Expired => "This code expired before the Mac used it. Make a new one.".into(),
        Stands::Closed => "Ten wrong codes were tried while this one was open, so it closed. Make a new one.".into(),
        Stands::Revoked => "A newer code replaced this one, or it was taken back. Make a new one.".into(),
        Stands::Waiting => format!("Waiting for the Mac… {}", until(cx, end)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_an_address_and_a_code() {
        assert_eq!(wrong("mac-mini-2"), None);
        for name in ["Mac", "a b", "é", &"a".repeat(33)] {
            assert!(wrong(name).is_some_and(|why| why.starts_with("Lower")), "{name}");
        }
        for url in ["http://127.0.0.1:4680", "http://localhost", "http://a.localhost:1/x", "http://[::1]:80", "http://0.0.0.0:4680"] {
            assert!(only_here(url), "{url}");
        }
        for url in ["https://devbox.example", "http://192.168.1.4:4680", "http://[fd00::1]:80", "https://127.example.com"] {
            assert!(!only_here(url), "{url}");
        }
        assert_eq!(halves("123456"), "123 456");
    }
}
