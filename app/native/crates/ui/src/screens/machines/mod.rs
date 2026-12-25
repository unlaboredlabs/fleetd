//! The workspace's computers: a page of Settings, each with a page of its own.
//!
//! What a page shows is read while it is on show (`State::tick` tells the link which), and a change is an [`Act`]: on its
//! way it is in `busy`, and what went wrong with it stands at its own row until it is tried again.

mod adding;
mod capacity;
mod connect;
mod guide;
mod here;
mod joins;
mod list;
mod look;
mod mac;
mod moving;
mod one;
mod places;
mod remove;
mod screens;
mod signs;
mod slider;
#[cfg(test)]
mod tests;
mod updates;

pub use self::moving::moved_banner;
pub(crate) use self::moving::offers;

use link::calls::agents;
use link::calls::machines::{Act, Ask, Boxes, Check, Computer, Found, HERE, Heard, Roles, Setup, Slots, Status, What, Works};
use link::model::Trouble;
use rune::{Cx, El, TextEdit, Tx};

use super::Part;
use super::settings::parts::{Kept, Leaf, Row, Tone, live, notice, said};
use super::settings::{self, Page, cloud};
use crate::State as App;
use crate::kit::{self, Kind, Toast};

#[derive(Default)]
pub struct State {
    /// What the link was told is on show.
    shows: Vec<What>,
    status: Kept<Status>,
    roles: Kept<Roles>,
    checks: Kept<Vec<Check>>,
    /// Each agents' Mac's own, from the live feed.
    macs: Vec<(String, Vec<Check>)>,
    setup: Vec<Setup>,
    boxes: Kept<Boxes>,
    hosts: Kept<Vec<Found>>,
    updates: updates::Mine,
    /// The machine whose page is open, and what it is called should it go.
    open: Option<(String, String)>,
    /// It was taken out from here.
    removed: bool,
    /// Its checks ran since its page opened.
    checked: bool,
    /// The removal's dialog is up.
    removing: bool,
    /// The most agents of all bots together, as typed over what is set.
    cap: Typed,
    slide: capacity::Slide,
    mac: mac::Mine,
    signs: signs::Mine,
    adds: adding::Mine,
    moving: moving::Mine,
    /// The provider whose key is asked for.
    connects: connect::Mine,
    /// On their way.
    busy: Vec<Act>,
    failed: Vec<(Act, Trouble)>,
    /// What the workspace has to say of one that is done.
    says: Vec<(Act, String)>,
    /// Whose Copy was pressed, and when.
    copied: Option<(String, i64)>,
}

/// A field over a value that is set: what is typed gives way to a newer value only while it says the last one.
#[derive(Default)]
struct Typed {
    edit: TextEdit,
    set: String,
}

impl Typed {
    fn now(&mut self, set: String) {
        if self.edit.text == self.set {
            self.edit = TextEdit::new(&set);
        }
        self.set = set;
    }
}

const COPIED_MS: i64 = 2000;

/// Its page, or one of its pages, is on show.
fn on(s: &App) -> bool {
    s.screens.settings.open && s.screens.settings.page == Page::Machines
}

/// What the page on show reads: only what this workspace has.
fn shows(s: &App) -> Vec<What> {
    let has = |call| settings::about(s).serves(call);
    // Whether it moved is said over every screen.
    let mut out = Vec::new();
    if !settings::about(s).version.is_empty() && !cloud(s) && has("hub_move_status") {
        out.push(What::Move);
    }
    if !on(s) {
        return out;
    }
    out.extend([What::Status, What::Roles]);
    if has("doctor_list") {
        out.push(What::Checks);
    }
    if has("machine_hosts") {
        out.push(What::Hosts);
    }
    if has("machine_add_status") {
        out.push(What::Runs);
    }
    let mine = &s.screens.machines;
    if mine.adds.view == Some(adding::View::Mac) {
        out.push(What::Code);
    }
    if mine.adds.view == Some(adding::View::Choose) {
        out.push(What::Here);
    }
    // Where the workspace listens, and its guide for a Mac.
    let guides = matches!(mine.adds.view, Some(adding::View::Line { mac: true, .. }));
    if has("setup_list") && !cloud(s) && (mine.open.is_none() || guides) {
        out.push(What::Setup);
    }
    if mine.open.is_some() {
        return out;
    }
    if has("sandbox_get") {
        out.push(What::Boxes);
    }
    if has("hub_update_status") {
        out.push(What::Update);
    }
    out
}

impl Part for State {
    fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
        let shown = shows(s);
        let turned = s.screens.machines.shows != shown;
        if turned {
            if !on(s) {
                shut(s);
                moving::shut(s);
            }
            let follows = |all: &[What]| all.contains(&What::Status);
            if follows(&shown) != follows(&s.screens.machines.shows) {
                // A machine that started again without being missed, and a Mac's checks, come with it alone.
                s.send(agents::Ask::Feed(follows(&shown)).into());
            }
            s.screens.machines.shows.clone_from(&shown);
            if on(s) && s.screens.machines.open.is_none() {
                s.screens.machines.adds.follow();
            }
            s.send(Ask::Show(shown).into());
        }
        let slid = capacity::tick(s, now, tx);
        let one = one::tick(s);
        let moved = moving::tick(s);
        turned || slid || one || moved
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        if let Some(asks) = moving::question(s, cx) {
            return Some(asks);
        }
        if !on(s) {
            return None;
        }
        match s.screens.machines.removing {
            true => remove::dialog(s, cx),
            false => moving::dialog(s, cx),
        }
    }
}

impl State {
    /// Another page of these, or none: what was typed, asked and failed on the one before goes.
    fn leave(&mut self) {
        self.failed.clear();
        self.says.clear();
        self.adds.leave();
        self.signs = Default::default();
        self.connects = Default::default();
        self.mac = Default::default();
        self.cap = Typed {
            edit: TextEdit::new(&self.cap.set),
            set: std::mem::take(&mut self.cap.set),
        };
        (self.removed, self.checked, self.removing) = (false, false, false);
    }

    fn slots(&self) -> Option<&Slots> {
        self.status.last.as_ref()?.slots.as_ref()
    }
    fn computer(&self, id: &str) -> Option<&Computer> {
        self.status.last.as_ref()?.machines.iter().find(|m| m.id == id)
    }
    fn works(&self, id: &str) -> Option<&Works> {
        self.roles.last.as_ref()?.machines.iter().find(|m| m.machine == id)
    }
    /// The machine on show.
    fn on(&self) -> Option<&str> {
        self.open.as_ref().map(|(id, _)| &**id)
    }
    /// Whether it changes another machine than the one on show: this page shows nothing of it.
    fn elsewhere(&self, act: &Act) -> bool {
        let of = match act {
            Act::Agents { machine, .. }
            | Act::Screens { machine, .. }
            | Act::Sims { machine, .. }
            | Act::Uses { machine, .. }
            | Act::Mac { machine, .. }
            | Act::Phone { machine, .. }
            | Act::Remove { machine, .. }
            | Act::SignIn { machine, .. } => machine,
            _ => return false,
        };
        self.on().is_some_and(|on| on != of)
    }
}

/// Opens a machine's page.
fn open(s: &mut App, id: &str) {
    let mine = &mut s.screens.machines;
    let name = mine.computer(id).map_or(id, |m| &m.name).to_string();
    capacity::leave(s);
    let mine = &mut s.screens.machines;
    mine.leave();
    mine.open = Some((id.into(), name));
}

/// The page of a machine another part names, once Settings shows them.
pub(crate) fn show(s: &mut App, id: &str) {
    if s.screens.machines.on() != Some(id) {
        let named = s.machines.iter().find(|m| m.id == id).map(|m| m.name.clone());
        open(s, id);
        s.screens.machines.open = Some((id.into(), named.unwrap_or_else(|| id.into())));
    }
}

/// Back to the list.
fn shut(s: &mut App) {
    capacity::leave(s);
    let mine = &mut s.screens.machines;
    mine.leave();
    mine.open = None;
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let mine = &mut s.screens.machines;
    match heard {
        Heard::Status(got) => {
            mine.status.heard(got);
            list::cap_is(mine);
            joins::missed(mine);
            one::here(s);
        }
        Heard::Slots(slots) => {
            if let Some(status) = &mut mine.status.last {
                status.slots = Some(slots);
            }
            list::cap_is(mine);
        }
        Heard::Roles(got) => mine.roles.heard(got),
        Heard::Role(works) => {
            let all = mine.roles.last.iter_mut().flat_map(|r| &mut r.machines);
            all.filter(|m| m.machine == works.machine).for_each(|m| m.clone_from(&works));
        }
        Heard::Kept(kept) => {
            if let Some(roles) = &mut mine.roles.last {
                roles.kept = Some(kept);
            }
        }
        Heard::Checks(got) => mine.checks.heard(got),
        Heard::Macs(macs) => mine.macs = macs,
        Heard::Setup(steps) => mine.setup = steps,
        Heard::Boxes(got) => mine.boxes.heard(got),
        Heard::Hosts(got) => mine.hosts.heard(got),
        Heard::Update(got) => mine.updates.heard(*got),
        Heard::SignIn(it) => signs::heard(s, it),
        Heard::Runs(all) => adding::runs(s, all),
        Heard::Here(it) => mine.adds.here = Some(it),
        Heard::Run(it) if it.id == HERE => here::goes(s, it),
        Heard::Run(it) => adding::run(&mut mine.adds, it),
        Heard::Plan(it) => adding::plan(&mut mine.adds, it),
        it @ (Heard::Move(_) | Heard::Targets(_) | Heard::Signed(_) | Heard::Made(_)) => moving::heard(s, it),
        it @ (Heard::Line(_) | Heard::Code(_) | Heard::CodeIs(_) | Heard::Back(_)) => joins::heard(mine, it),
        Heard::Done(act, how) => done(s, act, how),
    }
}

fn done(s: &mut App, act: Act, how: Result<Option<String>, Trouble>) {
    if act == Act::MoveInto {
        return moving::handed(s, how.err());
    }
    let mine = &mut s.screens.machines;
    mine.busy.retain(|a| *a != act);
    capacity::done(&mut mine.slide, &act, how.as_ref().err());
    if matches!(&act, Act::SignIn { machine, .. } if mine.on() == Some(machine)) {
        signs::done(&mut mine.signs, &act, how.as_ref().err());
    }
    connect::done(&mut mine.connects, &act, how.is_ok());
    let adds = match how {
        Ok(adds) => adds,
        Err(why) => {
            let toast = match &act {
                Act::Check => Some("The checks didn't run"),
                Act::Auto(_) => Some("Automatic updates didn't change"),
                Act::Fast(_) => Some("Update speed didn't change"),
                _ => None,
            };
            match toast {
                Some(title) => s.toast = Some(Toast::new(title, said(&why)).bad()),
                None if mine.elsewhere(&act) => {}
                None => mine.failed.push((act, why)),
            }
            return;
        }
    };
    match &act {
        Act::Cap(_) => mine.cap = Typed::default(),
        Act::Remove { machine, .. } => return remove::done(s, &machine.clone(), adds),
        _ => {}
    }
    list::cap_is(mine);
    if let Some(adds) = adds.filter(|_| !mine.elsewhere(&act)) {
        mine.says.push((act, adds));
    }
}

/// Asks for a change, once.
fn act(s: &mut App, act: Act) {
    if begin(&mut s.screens.machines, &act) {
        s.send(Ask::Do(act).into());
    }
}

/// It is on its way from now on; false when it was already.
fn begin(mine: &mut State, act: &Act) -> bool {
    if mine.busy.contains(act) {
        return false;
    }
    let kind = std::mem::discriminant(act);
    mine.failed.retain(|(a, _)| std::mem::discriminant(a) != kind);
    mine.says.retain(|(a, _)| std::mem::discriminant(a) != kind);
    mine.busy.push(act.clone());
    true
}

/// Reads what is on show once more.
fn again(s: &mut App) {
    s.send(Ask::Show(s.screens.machines.shows.clone()).into());
}

fn busy(s: &App, of: impl Fn(&Act) -> bool) -> bool {
    let mine = &s.screens.machines;
    mine.busy.iter().any(|a| !mine.elsewhere(a) && of(a))
}

/// Why the last such change isn't made, as one line.
fn failed(s: &App, of: impl Fn(&Act) -> bool) -> Option<String> {
    let mut all = s.screens.machines.failed.iter();
    all.find(|(a, _)| of(a)).map(|(_, why)| said(why))
}

/// How a row's last change went, under it: why it isn't made, or what the workspace has to add.
fn follows(s: &App, cx: &Cx<App>, row: Row, of: impl Fn(&Act) -> bool) -> Row {
    if let Some(why) = failed(s, &of) {
        return row.below(notice(cx, Tone::Danger, format!("Not changed: {why}"), None));
    }
    let mut all = s.screens.machines.says.iter();
    match all.find(|(a, _)| of(a)) {
        Some((_, words)) => row.says(Tone::Success, words),
        None => row,
    }
}

/// Copies the words, and says so for a moment.
fn copy_button(s: &App, cx: &Cx<App>, key: String, label: &str, words: &str) -> El {
    let until = match &s.screens.machines.copied {
        Some((at, when)) if *at == key => when + COPIED_MS,
        _ => 0,
    };
    let copied = cx.unix_ms() < until;
    if copied {
        cx.wake_at_unix(until);
    }
    let (words, at) = (words.to_string(), key.clone());
    let press = move |s: &mut App, tx: &mut Tx| {
        tx.copy(&words);
        s.screens.machines.copied = Some((at.clone(), crate::now()));
    };
    let label = if copied { "Copied" } else { label };
    kit::button(cx, key, label, Kind::Secondary, press).build()
}

/// Copied, for a button whose own words must stay.
fn copied_toast(s: &mut App, more: &str) {
    s.toast = Some(Toast::new("Copied", more).good());
}

/// A command to run by hand, and Copy at its end.
fn command(s: &App, cx: &Cx<App>, key: &str, line: &str) -> El {
    let block = kit::block(crate::theme::of(cx), key, None, line).grow(1.0).min_w(0.0);
    let copy = copy_button(s, cx, format!("{key}.copy"), "Copy", line);
    rune::row().w_full().items_center().gap(8.0).child(block).child(copy)
}

/// Whether a change of this kind can be made now.
fn able(s: &App, of: impl Fn(&Act) -> bool) -> bool {
    live(s) && !busy(s, of)
}

/// Every computer, and one's own page.
pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    match &s.screens.machines.open {
        Some((id, name)) => one::page(s, cx, id, name),
        None => list::page(s, cx),
    }
}
