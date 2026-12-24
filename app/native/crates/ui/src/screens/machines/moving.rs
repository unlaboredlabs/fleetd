//! Move to the cloud: a workspace of one's own, whole, into one on fleetd cloud. The foot of Machines opens a sheet: the
//! account's workspaces, those that can take it to pick from; then how the move goes, as the workspace says it. Once it
//! has moved, a line over every screen says which copy is the live one.

use link::calls::machines::{Act, Ask, Heard, Move, Mover, Phase, Rejoin, Takes, Target};
use link::model::{Command, Trouble, Workspace};
use rune::{Cx, El, LoopSpec, Tx, col, el, row, text};

use super::{act, busy, failed};
use crate::State as App;
use crate::kit::{self, Dialog, Kind};
use crate::screens::admin::ago;
use crate::screens::settings::parts::{Tone, live, notice, plain_card, said, setting};
use crate::screens::settings::{admin, cloud};
use crate::screens::signin::account::offered;
use crate::theme::{self, QUICK, Weight, radius};

const TITLE: &str = "Move to the cloud";

#[derive(Default)]
pub(super) struct Mine {
    /// How it goes, as the workspace said last; none on one that can't move.
    is: Option<Move>,
    sheet: Option<Sheet>,
    /// What is asked over the line on a moved copy.
    asks: Option<Asks>,
}

/// What can't be taken back with a press: each says first what it does.
#[derive(Clone, Copy, PartialEq)]
enum Asks {
    /// This copy leaves the app.
    Remove,
    /// This copy runs again.
    Undo,
}

/// What the sheet keeps, from when it opens until it closes.
#[derive(Default)]
struct Sheet {
    at: At,
    all: Vec<Target>,
    /// The one picked; none: a new one.
    into: Option<Target>,
    /// This sheet began the move, so its end is followed into the workspace.
    began: bool,
    /// The failure there was is read, and another try goes on.
    aside: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
enum At {
    #[default]
    Finding,
    /// Whether there was a sign-in here that has ended.
    SignIn { ended: bool },
    Signing { ended: bool },
    Pick,
    Handing,
    Refused(String),
}

/// Whether the row is here, and what it opens.
pub(crate) fn offers(s: &App) -> bool {
    admin(s) && !cloud(s) && offered(s) && s.screens.machines.moving.is.is_some()
}

pub(super) fn line(s: &App, cx: &Cx<App>) -> Option<El> {
    let it = s.screens.machines.moving.is.as_ref().filter(|_| offers(s))?;
    let hint = "Moves this workspace, whole, into an empty fleetd cloud workspace: its bots, their memory and history, and its people. Its machines join the cloud workspace by themselves.";
    let label = if it.phase == Phase::Idle { "Move…" } else { "Open" };
    let open = kit::button(cx, "hub.move.open", label, Kind::Secondary, open);
    Some(plain_card(cx).child(setting(cx, TITLE).reveal("hub.move").hint(hint).control(open)).into())
}

fn open(s: &mut App) {
    s.screens.machines.moving.sheet = Some(Sheet::default());
    s.send(Ask::Near(true).into());
    let moving = &s.screens.machines.moving;
    if moving.shown().is_none() {
        s.send(Ask::Targets.into());
    }
}

/// The sheet goes. What was only being got ready goes with it; a move that has begun goes on.
pub(super) fn shut(s: &mut App) {
    let Some(sheet) = s.screens.machines.moving.sheet.take() else { return };
    if matches!(sheet.at, At::Signing { .. }) {
        s.send(Command::CloudHereCancel);
    }
    s.send(Ask::Near(false).into());
}

fn at(s: &mut App, at: At) {
    if let Some(sheet) = &mut s.screens.machines.moving.sheet {
        sheet.at = at;
    }
}

fn find(s: &mut App) {
    at(s, At::Finding);
    s.send(Ask::Targets.into());
}

impl Mine {
    #[cfg(test)]
    pub(super) fn picked(&self) -> Option<String> {
        self.sheet.as_ref()?.into.as_ref().map(|to| to.id.clone())
    }

    fn at(&self) -> Option<&At> {
        self.sheet.as_ref().map(|sheet| &sheet.at)
    }

    /// The move the sheet is about, rather than the workspaces it could go into.
    fn shown(&self) -> Option<&Move> {
        let aside = self.sheet.as_ref().is_some_and(|sheet| sheet.aside);
        self.is.as_ref().filter(|it| match it.phase {
            Phase::Done => true,
            Phase::Failed => !aside,
            _ => it.goes(),
        })
    }
}

/// What the link says of it; `false`: it is about something else.
pub(super) fn heard(s: &mut App, heard: Heard) {
    let mine = &mut s.screens.machines.moving;
    match heard {
        Heard::Move(it) => {
            mine.asks = mine.asks.filter(|_| it.paused.is_some());
            mine.is = Some(*it);
        }
        Heard::Targets(all) if mine.at() == Some(&At::Finding) => {
            let Some(sheet) = &mut mine.sheet else { return };
            sheet.into = all.iter().find(|t| t.takes == Takes::Yes).cloned();
            sheet.at = match all.iter().any(|t| t.takes != Takes::SignedOut) {
                true => At::Pick,
                false => At::SignIn { ended: !all.is_empty() },
            };
            sheet.all = all;
        }
        Heard::Signed(how) => {
            let Some(&At::Signing { ended }) = mine.at() else { return };
            match how {
                Ok(()) => find(s),
                Err(None) => at(s, At::SignIn { ended }),
                Err(Some(why)) => at(s, At::Refused(said(&why))),
            }
        }
        Heard::Made(got) if mine.at() == Some(&At::Handing) => match got {
            Ok(target) => go(s, target),
            Err(why) => at(s, At::Refused(said(&why))),
        },
        _ => {}
    }
}

/// The workspace has taken it, or why it hasn't.
pub(super) fn handed(s: &mut App, why: Option<Trouble>) {
    let Some(sheet) = &mut s.screens.machines.moving.sheet else { return };
    if sheet.at != At::Handing {
        return;
    }
    match why {
        None => sheet.aside = false,
        Some(why) => (sheet.at, sheet.began) = (At::Refused(said(&why)), false),
    }
}

fn go(s: &mut App, target: Target) {
    let Some(sheet) = &mut s.screens.machines.moving.sheet else { return };
    let to = target.hub.clone();
    (sheet.at, sheet.into) = (At::Handing, Some(target));
    (sheet.began, sheet.aside) = (true, true);
    s.send(Ask::MoveInto(to).into());
}

/// What a workspace made for the move is called: as this one.
fn name(s: &App) -> String {
    let name = here(s).map(|w| w.name.trim()).unwrap_or_default();
    if name.is_empty() { "Moved workspace".into() } else { name.into() }
}

fn here(s: &App) -> Option<&Workspace> {
    s.workspaces.iter().find(|w| w.id == s.workspace)
}

/// Move was pressed: into the one picked, or into one made now, asked of a workspace that still takes this app's key.
fn begin(s: &mut App) {
    let Some(sheet) = &s.screens.machines.moving.sheet else { return };
    if sheet.at != At::Pick {
        return;
    }
    if let Some(target) = sheet.into.clone() {
        return go(s, target);
    }
    let known = |t: &&Target| t.takes != Takes::SignedOut;
    let answers = |t: &&Target| known(t) && t.takes != Takes::Offline;
    let from = sheet.all.iter().find(answers).or_else(|| sheet.all.iter().find(known));
    let Some(from) = from.map(|t| t.hub.clone()) else { return };
    let name = name(s);
    at(s, At::Handing);
    s.send(Command::CloudMake { from, name });
}

/// The same workspace again while it is still the way forward, else the workspaces again.
fn retry(s: &mut App) {
    let mine = &mut s.screens.machines.moving;
    let failure = mine.is.as_ref().and_then(|it| it.failure.as_ref());
    let elsewhere = failure.is_some_and(|f| matches!(&*f.reason, "not_empty" | "signed_out"));
    let Some(sheet) = &mut mine.sheet else { return };
    sheet.aside = true;
    match sheet.into.clone().filter(|_| !elsewhere) {
        Some(target) => go(s, target),
        None => find(s),
    }
}

/// The workspace it went into, once this app has it: the one picked, else the account's of that name.
fn team<'a>(s: &'a App, name: Option<&str>) -> Option<&'a Workspace> {
    let sheet = s.screens.machines.moving.sheet.as_ref();
    let picked = sheet.and_then(|sheet| sheet.into.as_ref());
    s.workspaces.iter().filter(|w| w.cloud).find(|w| match picked {
        Some(target) => w.id == target.id,
        None => Some(&*w.name) == name,
    })
}

/// Moved with nothing left to wait for or to read: the app goes on in the workspace it moved to.
pub(super) fn tick(s: &mut App) -> bool {
    let mine = &s.screens.machines.moving;
    let Some(it) = mine.shown().filter(|it| it.phase == Phase::Done) else { return false };
    let waits = |m: &Mover| matches!(m.state, Rejoin::Waiting | Rejoin::Rejoining | Rejoin::Updating);
    let left = it.skipped.as_ref().is_some_and(|all| !all.is_empty()) || it.machines.iter().any(waits);
    if left || !mine.sheet.as_ref().is_some_and(|sheet| sheet.began) {
        return false;
    }
    let Some(id) = team(s, it.team.as_deref()).map(|w| w.id.clone()) else { return false };
    shut(s);
    s.send(Command::Switch(id));
    true
}

// ---- Words ----

/// Bytes as the workspace says them: "480 MB".
fn size(bytes: u64) -> String {
    let (mut n, mut unit) = (bytes as f64, 0);
    const UNITS: [&str; 5] = ["B", "kB", "MB", "GB", "TB"];
    while n >= 1000.0 && unit + 1 < UNITS.len() {
        n /= 1000.0;
        unit += 1;
    }
    let digits = usize::from(unit > 0 && n < 99.95);
    format!("{n:.digits$} {}", UNITS[unit])
}

/// How far the step is, 0 to 100, when the workspace says.
fn percent(it: &Move) -> Option<f64> {
    let (done, total) = match (&it.progress, it.phase == Phase::Uploading) {
        (Some(p), _) if p.total > 0 => (p.done, p.total),
        (_, true) => (it.bytes.unwrap_or(0), it.total.filter(|n| *n > 0)?),
        _ => return None,
    };
    Some((done as f64 / total as f64 * 100.0).clamp(0.0, 100.0))
}

fn goes(it: &Move) -> String {
    let team = it.team.as_deref().unwrap_or("fleetd cloud");
    let step = it.progress.as_ref();
    let far = percent(it).map(|n| format!(" {n:.0}%")).unwrap_or_default();
    match it.phase {
        Phase::Packing => match step.map(|p| (&*p.step, p)) {
            Some(("rows", p)) => format!("Packing up this workspace… {} of {} parts", p.done, p.total),
            Some(("files", p)) => format!("Packing files… {} of {}", size(p.done), size(p.total)),
            _ => "Packing this workspace…".into(),
        },
        Phase::Uploading => format!("Uploading to {team}…{far}"),
        // Each of the cloud's steps by name, so that a bar which starts again reads as the next one.
        _ => match step.map_or("", |p| &p.step) {
            "checking" => format!("{team} is checking the upload…{far}"),
            "staging" => format!("{team} is unpacking it…{far}"),
            "loading" => format!("{team} is loading chats, orders and the rest…{far}"),
            "finishing" => format!("{team} is finishing: people, memory and skills…"),
            _ => format!("{team} is loading this workspace…{far}"),
        },
    }
}

fn rejoins(m: &Mover) -> &'static str {
    match m.state {
        Rejoin::Joined => "Rejoined",
        Rejoin::Rejoining => "Rejoining…",
        Rejoin::Offline => "Rejoins when it's back online",
        Rejoin::Updating => "Updating fleetd first",
        _ if m.why.is_some() => "Waiting",
        _ => "Moves too",
    }
}

fn off(takes: Takes) -> Option<&'static str> {
    Some(match takes {
        Takes::Yes => return None,
        Takes::HasData => "Has bots or data",
        Takes::Busy => "Another move is going in",
        Takes::NotOwner => "Only its owner can move into it",
        Takes::SignedOut => "Signed out here",
        Takes::Offline => "Can't reach it now",
    })
}

/// What tells workspaces of the same name apart; what one doesn't say is left out.
fn facts(t: &Target, now: i64) -> String {
    let mut out = Vec::new();
    out.extend(t.bots.map(|n| match n {
        0 => "New and empty".into(),
        n => super::look::count(n, "bot"),
    }));
    out.extend(t.people.map(|n| if n > 1 { format!("{n} people") } else { "Just you".into() }));
    let came = if t.made { "Made" } else { "Joined" };
    let when = t.used.map(|at| ("Used", at)).or(t.joined.map(|at| (came, at)));
    out.extend(when.map(|(did, at)| format!("{did} {}", ago(now - at.0))));
    out.join(" · ")
}

// ---- The sheet ----

pub(super) fn dialog(s: &App, cx: &Cx<App>) -> Option<El> {
    let mine = &s.screens.machines.moving;
    let sheet = mine.sheet.as_ref()?;
    let shown = mine.shown();
    let (body, foot) = match shown {
        Some(it) => (runs(s, cx, it), run_foot(s, cx, it)),
        None => (picks(s, cx, sheet), pick_foot(s, cx, sheet)),
    };
    let words = "Moves this workspace's bots, chats, memory, orders and vault into a workspace on fleetd cloud, and its machines join that one. This copy pauses.";
    let about = Dialog {
        title: TITLE.into(),
        words: shown.is_none().then(|| words.into()),
        body,
        foot,
        width: 520.0,
    };
    Some(kit::dialog(cx, "move", about, shut))
}

fn words(says: impl Into<String>, color: rune::Color) -> El {
    text(says.into()).font(theme::md()).color(color).wrap()
}

fn picks(s: &App, cx: &Cx<App>, sheet: &Sheet) -> Vec<El> {
    let t = theme::of(cx);
    let quiet = |says: &str| vec![words(says, t.quiet).role("status")];
    match &sheet.at {
        At::Finding => quiet("Looking for your fleetd cloud workspaces…"),
        At::Signing { .. } => quiet("Continue in your browser…"),
        At::Handing => quiet("Starting…"),
        At::Refused(why) => vec![words(why, t.danger).role("alert")],
        At::SignIn { ended: true } => vec![words(
            "This app's sign-in to fleetd cloud has ended. Sign in again to choose the workspace this one moves into.",
            t.text,
        )],
        At::SignIn { ended: false } => {
            vec![words("Sign in to fleetd cloud to choose the workspace this one moves into.", t.text)]
        }
        At::Pick => {
            let used = sheet.all.iter().filter_map(|t| t.used.map(|at| at.0)).max();
            let mut rows: Vec<El> = sheet.all.iter().map(|to| target(cx, sheet, to, used)).collect();
            let made = format!("Made now for this move, named {}", name(s));
            rows.push(choice(cx, "move.new", "A new workspace", [None, Some(made)], sheet.into.is_none(), None, None));
            let on = sheet.into.as_ref().map_or("move.new".into(), |to| format!("move.to.{}", to.id));
            let rows = col().w_full().gap(8.0).role("radiogroup").label("Workspace").children(rows);
            let rows = rows.key("move.into").focus_group().focus_group_active(on);
            let mut out = vec![words("Into", t.quiet), rows];
            out.extend(s.screens.machines.moving.is.as_ref().and_then(|it| machines(cx, &it.machines)));
            out
        }
    }
}

fn target(cx: &Cx<App>, sheet: &Sheet, to: &Target, used: Option<i64>) -> El {
    let on = sheet.into.as_ref().is_some_and(|into| into.id == to.id);
    let lines = [Some(to.address.clone()), Some(facts(to, cx.unix_ms()))];
    let last = used.is_some() && to.used.map(|at| at.0) == used;
    let key = format!("move.to.{}", to.id);
    choice(cx, &key, &to.name, lines, on, off(to.takes).or(last.then_some("Last used")), Some(to))
}

/// One to move into: its name, a word at the end of that line, and what tells it from the others.
fn choice(
    cx: &Cx<App>,
    key: &str,
    name: &str,
    lines: [Option<String>; 2],
    on: bool,
    word: Option<&str>,
    to: Option<&Target>,
) -> El {
    let t = theme::of(cx);
    let off = to.is_some_and(|to| to.takes != Takes::Yes);
    let faded = if off { 0.55 } else { 1.0 };
    let word = word.map(|word| {
        let says = text(word.to_string()).font(theme::xs());
        match off {
            true => says.color(t.warning).shrink_by(0.0),
            false => row().px(8.0).radius(radius::PILL).fill(t.hover).shrink_by(0.0).child(says.color(t.text)),
        }
    });
    let title = text(name.to_string()).font(theme::md().strong()).color(t.text).truncate();
    let top = row().w_full().items_center().justify_between().gap(12.0);
    let top = top.child(title.min_w(0.0).shrink().opacity(faded)).children(word);
    let lines = lines.into_iter().flatten().filter(|says| !says.is_empty());
    let lines = lines.map(|says| text(says).font(theme::sm()).color(t.quiet).wrap().opacity(faded));
    let card = col().key(key.to_string()).w_full().gap(2.0).px(12.0).py(12.0).radius(radius::ROW);
    let card = card.role("radio").label(name.to_string()).checked(on).hover_motion(QUICK, QUICK);
    let card = card.child(top).children(lines);
    let card = match on {
        true => card.border(1.0, t.accent).fill(t.accent.alpha(0.08)),
        false => card.border(1.0, t.hairline),
    };
    if off {
        return card.disabled(true);
    }
    let card = if on { card } else { card.hover(t.hover) };
    let to = to.cloned();
    card.focusable(true).on_press(move |s: &mut App, _: &mut Tx| {
        if let Some(sheet) = &mut s.screens.machines.moving.sheet {
            sheet.into.clone_from(&to);
        }
    })
}

fn pick_foot(s: &App, cx: &Cx<App>, sheet: &Sheet) -> Vec<El> {
    let cancel = |press: fn(&mut App)| kit::button(cx, "move.cancel", "Cancel", Kind::Quiet, press).build();
    let main = |key, label, press: fn(&mut App)| kit::button(cx, key, label, Kind::Primary, press);
    match &sheet.at {
        At::Signing { .. } => vec![cancel(|s| s.send(Command::CloudHereCancel))],
        At::Pick => vec![cancel(shut), main("move.go", "Move", begin).disabled(!live(s)).build()],
        At::Refused(_) => vec![cancel(shut), main("move.retry", "Try again", find).build()],
        At::SignIn { ended } => {
            let ended = *ended;
            let go = move |s: &mut App| {
                at(s, At::Signing { ended });
                s.send(Command::CloudHere);
            };
            let go = kit::button(cx, "move.signin", "Sign in to fleetd cloud", Kind::Primary, go);
            vec![cancel(shut), go.build()]
        }
        At::Finding | At::Handing => vec![cancel(shut)],
    }
}

fn runs(s: &App, cx: &Cx<App>, it: &Move) -> Vec<El> {
    let t = theme::of(cx);
    if it.phase == Phase::Failed {
        let why = it.failure.as_ref();
        let line = why.map_or("The move stopped.", |f| &f.message);
        let fix = why.map(|f| words(&*f.fix, t.quiet));
        return std::iter::once(words(line, t.danger).role("alert")).chain(fix).collect();
    }
    let done = it.phase == Phase::Done;
    let line = match done {
        true => format!("Moved to {}.", it.team.as_deref().unwrap_or("fleetd cloud")),
        false => goes(it),
    };
    let line = text(line).font(theme::md().features("'tnum' 1")).color(t.text).wrap().role("status");
    let mut out = vec![line];
    if !done {
        out.push(bar(cx, percent(it)));
        out.extend(failed(s, |a| *a == Act::MoveStop).map(|why| {
            notice(cx, Tone::Danger, format!("Not stopped: {why}"), None)
        }));
    }
    out.extend(machines(cx, &it.machines));
    let left = it.skipped.as_deref().filter(|all| done && !all.is_empty());
    out.extend(left.map(|all| {
        let one = |says: &String| {
            let says = text(says.clone()).font(theme::sm()).color(t.text).wrap().grow(1.0).min_w(0.0);
            row().w_full().gap(8.0).pl(4.0).child(text("•").font(theme::sm()).color(t.quiet).a11y_hidden()).child(says)
        };
        let title = text("Not moved").font(theme::sm()).color(t.quiet);
        col().w_full().gap(4.0).child(title).children(all.iter().map(one))
    }));
    out
}

fn run_foot(s: &App, cx: &Cx<App>, it: &Move) -> Vec<El> {
    match it.phase {
        Phase::Failed => vec![
            kit::button(cx, "move.cancel", "Close", Kind::Quiet, shut).build(),
            kit::button(cx, "move.retry", "Try again", Kind::Primary, retry).disabled(!live(s)).build(),
        ],
        Phase::Done => {
            let to = team(s, it.team.as_deref());
            let label = to.map(|w| &*w.name).or(it.team.as_deref()).unwrap_or("the workspace");
            let id = to.map(|w| w.id.clone());
            let gone = id.is_none();
            let go = move |s: &mut App| {
                if let Some(id) = id.clone() {
                    shut(s);
                    s.send(Command::Switch(id));
                }
            };
            vec![kit::button(cx, "move.team", format!("Open {label}"), Kind::Primary, go).disabled(gone).build()]
        }
        // The cloud loads all of it or nothing: there is nothing to stop.
        Phase::Loading => Vec::new(),
        _ => {
            let stops = busy(s, |a| *a == Act::MoveStop);
            let label = if stops { "Stopping…" } else { "Stop" };
            let stop = kit::button(cx, "move.stop", label, Kind::Quiet, |s: &mut App| act(s, Act::MoveStop));
            vec![stop.disabled(stops || !live(s)).build()]
        }
    }
}

/// With no share to show, one that only says it works.
fn bar(cx: &Cx<App>, percent: Option<f64>) -> El {
    let t = theme::of(cx);
    let track = el().role("progressbar").label("Move").w_full().h(4.0).radius(2.0).clip_rounded(2.0).fill(t.hairline);
    let fill = el().h(4.0).radius(2.0).fill(t.text);
    match percent {
        Some(n) => track.range_value(n, 0.0, 100.0).child(fill.w_frac(n as f32 / 100.0)),
        None if cx.is_reduced_motion() => track.child(fill.w_full().opacity(0.4)),
        None => track.child(fill.w_frac(0.3).looping(LoopSpec::slide(1.2, [-1.0, 0.0], [3.4, 0.0]))),
    }
}

fn machines(cx: &Cx<App>, all: &[Mover]) -> Option<El> {
    let t = theme::of(cx);
    let one = |m: &Mover| {
        let color = match m.state {
            Rejoin::Joined => t.success,
            Rejoin::Offline => t.quiet,
            _ if m.why.is_some() => t.warning,
            _ => t.quiet,
        };
        let state = text(rejoins(m)).font(theme::sm()).color(color).shrink_by(0.0);
        let state = match &m.why {
            Some(why) => state.help(why.clone()),
            None => state,
        };
        let name = text(m.name.clone()).font(theme::md()).color(t.text).truncate().min_w(0.0).shrink();
        row().key(format!("move.machine.{}", m.id)).w_full().items_center().justify_between().gap(12.0).child(name).child(state)
    };
    let list = || col().w_full().gap(4.0).role("list").label("Machines").children(all.iter().map(one));
    (!all.is_empty()).then(list)
}

// ---- Over every screen ----

/// This workspace is paused, for it moved or is moving: which copy is the live one, and the ways on from here.
pub fn moved_banner(s: &App, cx: &Cx<App>) -> Option<El> {
    let it = s.screens.machines.moving.is.as_ref()?;
    let to = &it.paused.as_ref()?.team;
    let t = theme::of(cx);
    let (done, lost) = (it.phase == Phase::Done, it.phase == Phase::Failed);
    let says = match (done, lost) {
        (true, _) => {
            let keeps = if records(it) { "Undo and its screen recordings" } else { "Undo" };
            format!("This workspace moved to fleetd cloud: {to} is the live one now. This copy is paused and only keeps {keeps}.")
        }
        // The workspace lost track of it: whether the other one has its bots is for the person to see.
        (_, true) => format!("This workspace's move to fleetd cloud ({to}) may not have finished. Its bots are paused here until you check the workspace."),
        _ => format!("Moving this workspace to fleetd cloud ({to})… Its bots are paused until it's done."),
    };
    let wrong = failed(s, |a| *a == Act::MoveUndo);
    let says = wrong.map_or(says, |why| format!("Not undone: {why}"));
    let team = s.workspaces.iter().find(|w| w.cloud && w.name == *to);
    let mut ways = Vec::new();
    if let Some(team) = team.filter(|_| done || lost) {
        let id = team.id.clone();
        let go = move |s: &mut App| s.send(Command::Switch(id.clone()));
        ways.push(kit::button(cx, "moved.open", format!("Open {}", team.name), Kind::Secondary, go).build());
    }
    if admin(s) && (done || lost) {
        let undoes = busy(s, |a| *a == Act::MoveUndo);
        let ask = |s: &mut App| s.screens.machines.moving.asks = Some(Asks::Undo);
        let undo = kit::button(cx, "moved.undo", if undoes { "Undoing…" } else { "Undo…" }, Kind::Quiet, ask);
        ways.push(undo.disabled(undoes || !live(s)).build());
    }
    if done && team.is_some() {
        let ask = |s: &mut App| s.screens.machines.moving.asks = Some(Asks::Remove);
        ways.push(kit::button(cx, "moved.remove", "Remove…", Kind::Quiet, ask).build());
    }
    let line = text(says).font(theme::md()).color(t.text).wrap().grow(1.0).flex_basis(280.0).min_w(0.0);
    let ways = (!ways.is_empty()).then(|| row().items_center().gap(4.0).shrink_by(0.0).children(ways));
    let bar = row().key("banner.moved").role("status").w_full().flex_wrap().items_center().justify_end().gaps(4.0, 12.0);
    let bar = bar.px(16.0).py(8.0).border_sides([0.0, 0.0, 1.0, 0.0], t.hairline).fill(t.bg);
    Some(bar.child(line).children(ways))
}

/// Its screen recordings stayed behind.
fn records(it: &Move) -> bool {
    let mut left = it.skipped.iter().flatten();
    left.any(|says| says.to_lowercase().contains("recording"))
}

/// Before either: what goes with it.
pub(super) fn question(s: &App, cx: &Cx<App>) -> Option<El> {
    let mine = &s.screens.machines.moving;
    let it = mine.is.as_ref()?;
    let to = &it.paused.as_ref()?.team;
    let close = |s: &mut App| s.screens.machines.moving.asks = None;
    let (title, words, yes) = match mine.asks? {
        Asks::Undo => {
            let undo = |s: &mut App| {
                s.screens.machines.moving.asks = None;
                act(s, Act::MoveUndo);
            };
            (
                "Undo the move?",
                format!("This copy's bots, agents and automations run here again, with everything as it was when it moved. What was done in {to} since then isn't brought back, and {to} keeps running until you stop or delete it. Machines that joined it stay there until they join this workspace again."),
                kit::button(cx, "moved.undo.do", "Undo the move", Kind::Danger, undo).disabled(!live(s)),
            )
        }
        Asks::Remove => {
            let team = s.workspaces.iter().find(|w| w.cloud && w.name == *to)?.id.clone();
            let stays = if records(it) { " Its screen recordings stay on its machine." } else { "" };
            let id = s.workspace.clone();
            let go = move |s: &mut App| {
                s.screens.machines.moving.asks = None;
                s.send(Command::Switch(team.clone()));
                s.send(Command::Remove(id.clone()));
            };
            (
                "Remove this copy from the app?",
                format!("Your bots run in {to} now, and nothing there changes. This app stops showing this paused copy, and Undo goes with it: to undo the move later, pair this app with it again.{stays}"),
                kit::button(cx, "moved.remove.do", "Remove", Kind::Danger, go),
            )
        }
    };
    let about = Dialog {
        title: title.into(),
        words: Some(words),
        body: Vec::new(),
        foot: vec![kit::button(cx, "moved.keep", "Cancel", Kind::Quiet, close).build(), yes.build()],
        width: 460.0,
    };
    Some(kit::dialog(cx, "moved", about, close))
}
