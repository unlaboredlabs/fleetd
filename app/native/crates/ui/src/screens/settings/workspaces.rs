//! The workspaces this app is in: what each is called here, how the one on show is doing, and the ways out of it.

use link::calls::settings::Ask;
use link::model::{COLORS, Command, Conn, Event, KeyStore, Trouble, Workspace};
use rune::{Color, Cx, El, Key, KeyEvent, LocalTime, TextEdit, Tx, col, el, row, text};

use super::parts::{
    Card, Leaf, Row, Tone, add_button, card, input, leaf, live, more_button, notice, said, setting, words_button,
};
use crate::State as App;
use crate::kit::{self, Dialog, Item, Kind, Toast, dialog, item};
use crate::screens::{Screen, signin};
use crate::screens::trouble::explain;
use crate::theme::{self, Theme, Weight, radius};

#[derive(Default)]
pub(super) struct State {
    /// Its name and colour are open, in the list's place.
    named: Option<Named>,
    asked: Option<Asked>,
    restart: Restart,
}

struct Named {
    id: String,
    name: TextEdit,
    error: Option<String>,
}

impl Named {
    fn new(id: &str, name: &str) -> Named {
        Named {
            id: id.into(),
            name: TextEdit::new(name),
            error: None,
        }
    }
}

/// What a dialog asks about.
struct Asked {
    what: What,
    id: String,
    busy: bool,
    error: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum What {
    Leave,
    Restart,
    Remove,
}

#[derive(Default)]
enum Restart {
    #[default]
    No,
    Asking,
    /// It took it: `gone` once the link broke, as it must. Then `leads` start anew.
    Going {
        since: i64,
        gone: bool,
        leads: u64,
    },
    Back(u64),
    Failed(String),
}

/// Longer than any restart takes to begin.
const BEGINS: i64 = 20_000;

impl Restart {
    /// How it goes, once it was asked for: a failure stands beside the connection's own line.
    fn says(&self, now: i64) -> Option<(Tone, String)> {
        match self {
            Restart::No => None,
            Restart::Going { since, gone: false, .. } if now - since >= BEGINS => Some((
                Tone::Danger,
                "The workspace accepted the restart but hasn't restarted. Try again, or restart its service on the \
                 workspace's machine."
                    .into(),
            )),
            Restart::Asking | Restart::Going { .. } => {
                Some((Tone::Quiet, "Restarting the workspace…".into()))
            }
            Restart::Back(leads) => {
                let more = match leads {
                    0 => return Some((Tone::Success, "Restarted. Connected.".into())),
                    1 => "1 lead starts".into(),
                    n => format!("{n} leads start"),
                };
                let words = "again on the current lead profile, each once it is idle.";
                Some((Tone::Success, format!("Restarted. Connected. {more} {words}")))
            }
            Restart::Failed(why) => Some((Tone::Danger, why.clone())),
        }
    }
    fn busy(&self, now: i64) -> bool {
        matches!(self.says(now), Some((Tone::Quiet, _)))
    }
}

impl State {
    /// The page opens anew: a restart on its way is still told of.
    pub fn fresh(&mut self, now: i64) {
        (self.named, self.asked) = (None, None);
        if !self.restart.busy(now) {
            self.restart = Restart::No;
        }
    }
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.settings.account.workspaces
}

fn find<'a>(s: &'a App, id: &str) -> Option<&'a Workspace> {
    s.workspaces.iter().find(|w| w.id == id)
}

/// What the one on show is called here.
pub(super) fn name(s: &App) -> &str {
    find(s, &s.workspace).map_or("", |w| &w.name)
}

/// The link's own word, before the window has it.
pub(super) fn told(s: &mut App, event: &Event) {
    let mine = mine(s);
    match event {
        Event::Conn(conn) => {
            let up = matches!(conn, Conn::Live { .. });
            if let Restart::Going { gone, leads, .. } = &mut mine.restart {
                match (up, *gone) {
                    (true, true) => mine.restart = Restart::Back(*leads),
                    (true, false) => {}
                    (false, _) => *gone = true,
                }
            }
        }
        Event::Labelled(id, why) => {
            if let Some(named) = mine.named.as_mut().filter(|n| n.id == *id) {
                named.error = why.as_ref().map(said);
            }
        }
        _ => {}
    }
}

pub(super) fn restarting(s: &mut App, got: Result<u64, Trouble>) {
    let (gone, since) = (!live(s), super::now(s));
    mine(s).restart = match got {
        Ok(leads) => Restart::Going {
            since,
            gone,
            leads,
        },
        Err(why) => Restart::Failed(said(&why)),
    };
}

pub(super) fn left(s: &mut App, why: Option<Trouble>) {
    let asked = &mut mine(s).asked;
    let Some(it) = asked.as_mut().filter(|a| a.what == What::Leave) else {
        return;
    };
    if let Some(why) = why {
        (it.busy, it.error) = (false, Some(said(&why)));
        return;
    }
    let id = std::mem::take(&mut it.id);
    *asked = None;
    let name = find(s, &id).map_or("the workspace", |w| &w.name);
    s.toast = Some(Toast::new(format!("You left {name}"), ""));
    s.send(Command::Remove(id));
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Card {
    let add = add_button(cx, "hubs.add.new", "Add a workspace", true, |s: &mut App| {
        super::close(s);
        s.turn(Screen::SignIn);
    });
    let rows: Vec<El> = s.workspaces.iter().map(|w| workspace(s, cx, w).into()).collect();
    card(cx, "Paired workspaces")
        .reveal("hubs.add")
        .hint(
            "The workspaces this app is paired with. It acts as you on each. With two workspaces or more, a workspace's \
             name shows above its bots and beside its work.",
        )
        .aside(add)
        .children(rows)
}

fn workspace(s: &App, cx: &mut Cx<App>, w: &Workspace) -> Row {
    let only = s.workspaces.len() == 1;
    let reveal = if only { "hubs.hub".into() } else { format!("hubs.{}", w.id) };
    let mut out = setting(cx, &w.name).reveal(reveal);
    if w.cloud {
        out = out.hint(
            "Hosted by fleetd. It came with your fleetd account, and signing out takes it off this app.",
        );
    }
    let more = more_button(cx, format!("hubs.{}.more", w.id), &w.name, {
        let id = w.id.clone();
        move |s| items(s, &id)
    });
    if w.id != s.workspace {
        if let Some(why) = &w.trouble {
            out = out.says(Tone::Warning, why);
        }
        let id = w.id.clone();
        let label = format!("Switch to {}", w.name);
        let go = move |s: &mut App| s.send(Command::Switch(id.clone()));
        let switch = words_button(cx, format!("hubs.{}.show", w.id), "Switch to it", Tone::Quiet, true, go);
        return out.control(switch.label(label)).control(more);
    }
    let mine = &s.screens.settings.account.workspaces;
    let now = super::now(s);
    if let Restart::Going { since, gone: false, .. } = mine.restart
        && now < since + BEGINS
    {
        cx.wake_at_unix(since + BEGINS);
    }
    let says = mine.restart.says(now);
    let (failed, says) = match says {
        Some((Tone::Danger, why)) => (Some(why), None),
        says => (None, says),
    };
    let (tone, words) = says.unwrap_or_else(|| connection(s));
    out = out.says(tone, words.strip_suffix('.').unwrap_or(&words));
    if let (Some(at), false) = (address(&s.conn), w.cloud) {
        out = out.points_at(at);
    }
    if let Some(line) = crate::screens::admin::account_limit(s, cx) {
        out = out.below(line);
    }
    if let Some(why) = failed {
        out = out.below(notice(cx, Tone::Danger, why, None));
    }
    if signin::keys_in(s) == KeyStore::File {
        // Said only where there is something to mend.
        let words = "The key is kept in a file only you can read, not encrypted: no keyring (Secret Service) is \
                     running on this computer. Install and unlock GNOME Keyring or KWallet, restart the app, and pair \
                     again to keep it there.";
        let t = theme::of(cx);
        out = out.below(text(words).font(theme::xs()).color(t.quiet).wrap());
    }
    out.control(more)
}

/// How the link to it stands.
fn connection(s: &App) -> (Tone, String) {
    match &s.conn {
        Conn::Live { .. } => (Tone::Quiet, "Connected.".into()),
        Conn::Offline {
            hub,
            cloud,
            cause,
            retry_at,
        } => {
            let explain::Words { reason, fix } = explain::explain(hub, *cloud, cause);
            let reason = explain::sentence(&reason);
            let fix = if fix.is_empty() { fix } else { format!("{fix} ") };
            let at = clock(*retry_at);
            (Tone::Warning, format!("Can't reach it: {reason} {fix}Trying again at {at}."))
        }
        Conn::Connecting { attempt, .. } if *attempt > 1 => {
            (Tone::Quiet, format!("Connecting, attempt {attempt}…"))
        }
        // The two others have a screen of their own over the window.
        _ => (Tone::Quiet, "Connecting…".into()),
    }
}

/// To the second: the next try is a few of them away.
fn clock(at: i64) -> String {
    let t = LocalTime::at(at);
    format!("{:02}:{:02}:{:02}", t.hour, t.minute, t.second)
}

fn address(conn: &Conn) -> Option<&str> {
    match conn {
        Conn::Live { hub, .. } | Conn::Connecting { hub, .. } | Conn::Offline { hub, .. } => {
            Some(explain::host(hub))
        }
        _ => None,
    }
}

fn items(s: &App, id: &str) -> Vec<Item> {
    let (shown, only) = (id == s.workspace, s.workspaces.len() == 1);
    let about = super::about(s);
    let busy = shown && s.screens.settings.account.workspaces.restart.busy(super::now(s));
    let asks = |label: &str, what: What| {
        let id = id.to_owned();
        item(label, move |s: &mut App, _: &mut Tx| {
            mine(s).asked = Some(Asked {
                what,
                id: id.clone(),
                busy: false,
                error: None,
            });
        })
        .disabled(busy)
    };
    let of = id.to_owned();
    let name = item("Name and color…", move |s: &mut App, tx: &mut Tx| {
        let Some(name) = find(s, &of).map(|w| w.name.clone()) else {
            return;
        };
        mine(s).named = Some(Named::new(&of, &name));
        tx.focus_when_shown(NAME, tx.by_keys());
    });
    let mut out = vec![name.into()];
    // Anyone in it may leave, while it is there to ask; its only owner is told what to do first.
    if shown && live(s) {
        out.push(asks("Leave workspace…", What::Leave).danger().into());
    }
    if shown && about.admin && about.serves("hub_restart") && (live(s) || busy) {
        out.push(asks("Restart workspace…", What::Restart).into());
    }
    let remove = if only { "Disconnect…" } else { "Remove…" };
    out.push(asks(remove, What::Remove).danger().into());
    out
}

const NAME: &str = "hubs.name";

/// The open workspace's name and colour, saved as they change: the name on Return or on leaving the field.
pub(super) fn named(s: &App, cx: &Cx<App>) -> Option<Leaf> {
    let it = s.screens.settings.account.workspaces.named.as_ref()?;
    let w = find(s, &it.id)?;
    let t = theme::of(cx);
    let wrong = it.error.as_ref();
    let name = input(cx, NAME, "Name", &it.name, wrong.is_some(), typed)
        .max_len(40)
        .w_full()
        .on_input_key(|s: &mut App, key: &KeyEvent, tx: &mut Tx| {
            if key.key != Key::Escape {
                return false;
            }
            // Leaving saves, and there is nothing to save then.
            if let Some(it) = &s.screens.settings.account.workspaces.named {
                let id = it.id.clone();
                let name = find(s, &id).map_or(String::new(), |w| w.name.clone());
                mine(s).named = Some(Named::new(&id, &name));
            }
            tx.blur();
            true
        })
        .on_submit(|s: &mut App, _: &mut Tx| save(s, None))
        .on_focus_change(|s: &mut App, on: bool, _: &mut Tx| {
            if !on {
                save(s, None);
            }
        });
    let label = text("Name").font(theme::md().medium()).color(t.text).a11y_hidden();
    let error = wrong.map(|why| text(why).font(theme::xs()).color(t.danger).wrap().role("alert"));
    let name = col().w_full().gap(4.0).child(label).child(name).children(error);
    let back = |s: &mut App, _: &mut Tx| mine(s).named = None;
    let body = col().w_full().gap(16.0).pt(2.0).pb(8.0);
    let body = body.child(name).child(colors(cx, &w.color));
    Some(
        leaf()
            .title("Name and color")
            .back("Account", format!("hubs.{}.more", w.id), back)
            .child(card(cx, "Workspace").child(body)),
    )
}

fn typed(s: &mut App) -> &mut TextEdit {
    // Gone with its workspace while a key was on its way: the letters go nowhere.
    &mut mine(s).named.get_or_insert_with(|| Named::new("", "")).name
}

/// Its name as it is typed, or the colour just picked: each by itself, as the other may be on its way still.
fn save(s: &mut App, picked: Option<&str>) {
    let Some(it) = &s.screens.settings.account.workspaces.named else {
        return;
    };
    let Some(w) = find(s, &it.id) else { return };
    let typed = it.name.text.trim();
    let label = match picked {
        None if typed == w.name => {
            return mine(s).named.iter_mut().for_each(|n| n.error = None);
        }
        None => Command::Label {
            id: w.id.clone(),
            name: Some(typed.into()),
            color: None,
        },
        Some(color) => Command::Label {
            id: w.id.clone(),
            name: None,
            color: Some(color.into()),
        },
    };
    s.send(label);
}

/// The colour a workspace is told by, if it has one.
pub fn color(t: &Theme, name: &str) -> Option<Color> {
    Some(match name {
        "blue" => t.series_1,
        "green" => t.series_3,
        "amber" => t.series_4,
        "rose" => t.series_5,
        "violet" => t.role_reviewer,
        "slate" => t.faint,
        _ => return None,
    })
}

fn colors(cx: &Cx<App>, chosen: &str) -> El {
    let t = theme::of(cx);
    let one = |name: &'static str| {
        let on = name == chosen;
        let label = match name {
            "" => "No color".into(),
            name => name[..1].to_uppercase() + &name[1..],
        };
        let dot = el().size(14.0, 14.0).radius(radius::PILL);
        let dot = match color(t, name) {
            Some(color) => dot.fill(color),
            None => dot.border(1.0, t.control_border),
        };
        // The chosen one's ring stands off it by two points.
        let ring = row().center().size(20.0, 20.0).radius(radius::PILL).child(dot);
        let ring = if on { ring.border(1.0, t.text) } else { ring };
        ring.key(format!("hubs.color.{name}"))
            .role("radio")
            .label(label.clone())
            .help(label)
            .checked(on)
            .focusable(true)
            .focus_ring(2.0, 1.0, t.focus)
            .on_press(move |s: &mut App| save(s, Some(name)))
    };
    let all = std::iter::once("").chain(COLORS).map(one);
    let title = text("Color").font(theme::xs()).color(t.quiet).a11y_hidden();
    let row = row().items_center().gap(4.0).role("radiogroup").label("Color");
    row.child(title.mr(4.0)).children(all)
}

/// Asks before it leaves, restarts or removes one.
pub(super) fn ask(s: &App, cx: &Cx<App>) -> Option<El> {
    let it = s.screens.settings.account.workspaces.asked.as_ref()?;
    let x = &find(s, &it.id)?.name;
    let only = s.workspaces.len() == 1;
    let (title, words, sure, kind) = match it.what {
        What::Leave => (
            format!("Leave {x}?"),
            "You lose its bots, chats and vault, and your devices are signed out of it at once. What you did there stays, \
             and what waits on you goes to its owner. To come back, someone there invites you again."
                .to_owned(),
            if it.busy { "Leaving…" } else { "Leave workspace" },
            Kind::Danger,
        ),
        What::Restart => (
            if only { "Restart the workspace?".into() } else { format!("Restart {x}?") },
            "It is back in about a second, and running agents carry on. A lead whose profile changed since it started \
             comes back on the current one, with its chat, memory and open orders."
                .into(),
            "Restart",
            Kind::Primary,
        ),
        What::Remove if only => (
            "Disconnect from this workspace?".into(),
            "This app signs this device out of the workspace and stops showing its work until you pair it again with a \
             code from `fleetd pair`, and drops messages not sent yet. If the workspace can't be reached, it still \
             accepts this device until an admin signs it out in People. Agents keep running."
                .into(),
            "Disconnect",
            Kind::Danger,
        ),
        What::Remove => (
            format!("Remove {x}?"),
            format!(
                "This app signs this device out of {x} and stops showing its work, and drops messages to it not sent \
                 yet. If {x} can't be reached, it still accepts this device until an admin signs it out in People. \
                 Your other workspaces stay as they are, and agents on {x} keep running."
            ),
            "Remove",
            Kind::Danger,
        ),
    };
    let close = |s: &mut App| {
        let mine = mine(s);
        if mine.asked.as_ref().is_some_and(|a| !a.busy) {
            mine.asked = None;
        }
    };
    let t = theme::of(cx);
    let mut body = vec![kit::said(t, &words, theme::md(), t.quiet).wrap()];
    body.extend(super::account::wrong(cx, it.error.as_deref()));
    let d = Dialog {
        title,
        words: None,
        body,
        foot: vec![
            kit::button(cx, "hubs.ask.cancel", "Cancel", Kind::Secondary, close).disabled(it.busy).into(),
            kit::button(cx, "hubs.ask.sure", sure, kind, go).busy(it.busy).into(),
        ],
        width: 520.0,
    };
    Some(dialog(cx, "hubs.ask", d, close))
}

fn go(s: &mut App) {
    let Some(it) = &mut mine(s).asked else { return };
    let command = match it.what {
        What::Leave => {
            (it.busy, it.error) = (true, None);
            Ask::Leave.into()
        }
        What::Restart => {
            let mine = mine(s);
            (mine.asked, mine.restart) = (None, Restart::Asking);
            Ask::Restart.into()
        }
        What::Remove => {
            let id = std::mem::take(&mut it.id);
            mine(s).asked = None;
            Command::Remove(id)
        }
    };
    s.send(command);
}
