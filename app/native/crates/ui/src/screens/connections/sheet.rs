//! The sheet: what is connected in one list, everything there is to add, and the page of whatever is open in the list's
//! place, with its way back. Settings' own Connections page draws the same list in cards.

use std::borrow::Cow;

use link::calls::connections::{Ask, Of, Place, Step, TailnetIs, Then};
use link::seal::Secret;
use rune::{
    Color, Cx, El, Key, KeyEvent, Spring, SpringPair, TextStyle, Transition, Tx, Vec2, col, el, row,
    text, text_input,
};

use super::items::{self, Thing};
use super::model::{self, NAMED};
use super::rows::{self, Line, Tile, Walk};
use super::{
    Doing, View, back, begin, busy, close, dialogs, doing, escape, form, marks, mine, open, outside,
    tailscale_on,
};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Item, Kind, field::field};
use crate::screens::settings::parts::{self, Leaf, card, leaf, live, plain_card, web_link};
use crate::screens::settings::{admin, cloud};
use crate::theme::{self, Theme, Weight, drop, radius, ring};

pub const BACK: &str = "connections.back";
const SHEET: &str = "connections.sheet";
const FIND: &str = "connections.find";
const FIND_ADD: &str = "connections.find-add";
const ADD: &str = "connections.add";

const USES: &str = "Your bots can use";
const MESSAGES: &str = "Can message your bots";
/// From this many rows on, the list has a search field.
const LONG: usize = 9;
/// Up to this many, what else there is to connect stands under them.
const SHORT: usize = 2;
const MORE: usize = 6;
/// Tiles stand three in a line; where they are the window they are two, each with what it is for.
const WIDE: usize = 3;
const TOLD: usize = 12;

/// A page in the list's place. In the sheet the title is its head, in Settings the page's own.
pub struct Page {
    pub title: String,
    pub mark: Option<El>,
    pub body: Vec<El>,
    pub foot: Option<El>,
}

// What there is

/// Something that can be connected.
pub struct Addable {
    pub id: &'static str,
    name: &'static str,
    label: String,
    what: &'static str,
    messages: bool,
    /// One is there: this adds another account.
    again: bool,
}

impl Addable {
    pub fn key(&self) -> String {
        format!("add:{}", self.id)
    }
}

pub fn addables(s: &App) -> Vec<Addable> {
    let me = &s.screens.connections;
    let (team, _) = me.list();
    let mut out = Vec::new();
    let mut add = |id, name, what, messages, again| {
        let label = format!("Connect {name}");
        out.push(Addable { id, name, label, what, messages, again });
    };
    let google = me.servers.last.as_ref().and_then(|l| l.google.as_ref());
    if let Some(google) = google.filter(|g| g.available) {
        let once = model::googles(team).iter().any(|g| g.signed_in());
        if !once || google.several == Some(true) {
            add("google", "Google", model::GOOGLE_APPS, false, once);
        }
    }
    for entry in &NAMED {
        let once = !model::accounts(entry, team).is_empty();
        add(entry.id, entry.label, entry.what, false, once);
    }
    if admin(s) && me.tailscale().is_some_and(|t| t.status == TailnetIs::Off) {
        add("tailscale", "Tailscale", "Reach your private network", false, false);
    }
    add("custom", "Custom MCP", "Any other tool, by its address", false, false);
    if let Some(list) = &me.agents.last {
        add("apps", "Claude or ChatGPT", "Message your bots from your AI app", true, false);
        if list.manage {
            add("agent", "Your own agent", "Let it message your bots", true, false);
        }
    }
    for it in &mut out {
        match it.id {
            "custom" => it.label = "Add a custom MCP".into(),
            "agent" => it.label = "Connect your own agent".into(),
            _ => {}
        }
    }
    out
}

fn words_of(it: &Addable) -> Cow<'static, str> {
    Cow::Owned(format!("{} {}", it.name, it.what))
}

/// Connects it, or opens the page that does.
pub fn add(s: &mut App, id: &str, tx: &mut Tx) {
    let from = format!("add:{id}");
    match id {
        "google" => open(s, View::Google(None), &from, tx),
        "custom" => open(s, View::Custom(None), &from, tx),
        "apps" => open(s, View::Apps, &from, tx),
        "agent" => open(s, View::Agent, &from, tx),
        "tailscale" => {
            let going = busy(s, &Doing::TailnetOn);
            let me = mine(s);
            let why = me.tailscale().and_then(|t| t.problem.as_deref()).map(model::sentence);
            let can = why.is_none() && !going;
            me.add_wrong = why;
            if can {
                tailscale_on(s);
            }
        }
        _ => {
            let Some(entry) = NAMED.iter().find(|n| n.id == id) else { return };
            let me = mine(s);
            me.add_wrong = None;
            if !model::accounts(entry, me.list().0).is_empty() {
                return dialogs::another(s, entry, tx);
            }
            if me.adding.is_some() {
                return;
            }
            let name = model::free_name(entry.id, &me.taken());
            me.adding = Some(super::Adding { id: entry.id, place: Place::team(&name), here: true });
            s.send(Ask::Save(dialogs::named_set(entry, &name), Then::Nothing).into());
        }
    }
}

/// The list, and what a search leaves of it.
struct Listed {
    /// Of them all, whatever is typed.
    count: usize,
    typed: String,
    uses: Vec<Thing>,
    messages: Vec<Thing>,
    /// What to add under it, and its heading.
    more: Option<(&'static str, Vec<Addable>)>,
}

impl Listed {
    fn of(s: &App, inline: bool) -> Listed {
        let me = &s.screens.connections;
        let mut all = items::uses(s, inline);
        let uses = all.len();
        if cloud(s) {
            if me.agents.trouble.is_some() && live(s) {
                all.push((Thing::AgentsFailed, String::new()));
            } else {
                let agents = me.agents.last.iter().flat_map(|a| &a.all);
                all.extend(agents.map(|a| (Thing::Agent(a.id.clone()), a.name.clone())));
            }
        }
        let count = all.len();
        let searches = count >= LONG;
        let typed = if searches { me.find.text.trim().to_owned() } else { String::new() };
        let words: Vec<_> = all.iter().map(|(_, w)| Cow::Borrowed(w.as_str())).collect();
        let found = if typed.is_empty() { (0..count).collect() } else { model::found(&words, &typed) };
        let part = |from: usize, to: usize| -> Vec<Thing> {
            let mine = found.iter().filter(|at| (from..to).contains(at));
            mine.map(|at| all[*at].0.clone()).collect()
        };
        let mut more = None;
        if !typed.is_empty() {
            let adds = addables(s);
            let words: Vec<_> = adds.iter().map(words_of).collect();
            let hits = model::found(&words, &typed);
            let none = hits.is_empty() && found.is_empty();
            let adds = adds.into_iter().enumerate();
            let kept = adds.filter(|(at, it)| hits.contains(at) || (none && it.id == "custom"));
            more = Some(("Add", kept.map(|(_, it)| it).collect::<Vec<_>>()));
        } else if count > 0 && count <= SHORT {
            let adds = addables(s).into_iter().filter(|it| !it.again).take(MORE);
            more = Some(("More to connect", adds.collect()));
        }
        Listed {
            uses: part(0, uses),
            messages: part(uses, count),
            count,
            typed,
            more: more.filter(|(_, adds)| !adds.is_empty()),
        }
    }

    fn searches(&self) -> bool {
        self.count >= LONG
    }

    /// The rows as the arrow keys walk them, under the search field when there is one.
    fn walk(&self) -> Walk {
        let mut out = Vec::new();
        if self.searches() {
            out.push(vec![FIND.to_owned()]);
        }
        out.extend(self.uses.iter().chain(&self.messages).map(|it| vec![items::key(it)]));
        if let Some((_, adds)) = &self.more {
            out.extend(lines(adds, WIDE));
        }
        Walk::new(out)
    }
}

fn lines(adds: &[Addable], wide: usize) -> Vec<Vec<String>> {
    adds.chunks(wide).map(|line| line.iter().map(Addable::key).collect()).collect()
}

/// Everything there is to add, or what a search leaves of it.
fn to_add(s: &App) -> Vec<Addable> {
    let typed = s.screens.connections.add_find.text.trim();
    let all = addables(s);
    if typed.is_empty() {
        return all;
    }
    let words: Vec<_> = all.iter().map(words_of).collect();
    let hits = model::found(&words, typed);
    let none = hits.is_empty();
    let kept = all.into_iter().enumerate();
    kept.filter(|(at, it)| hits.contains(at) || (none && it.id == "custom")).map(|(_, it)| it).collect()
}

fn ready(s: &App) -> bool {
    let me = &s.screens.connections;
    me.servers.last.is_some() && me.shows_list()
}

/// Nothing is connected: what there is to add is the list.
fn alone(s: &App, listed: &Listed) -> bool {
    ready(s) && listed.count == 0
}

/// Enter in the search: the first thing it found, as a press on it.
fn press_first(s: &mut App, inline: bool, tx: &mut Tx) {
    let listed = Listed::of(s, inline);
    let adds = s.screens.connections.nav.view == View::Add || alone(s, &listed);
    if adds {
        if !s.screens.connections.add_find.text.trim().is_empty()
            && let Some(it) = to_add(s).first() {
                add(s, it.id, tx);
            }
        return;
    }
    if listed.typed.is_empty() {
        return;
    }
    let all = listed.uses.iter().chain(&listed.messages);
    for it in all {
        if items::press(s, it, tx) {
            return;
        }
    }
    if let Some(it) = listed.more.iter().flat_map(|(_, adds)| adds).next() {
        add(s, it.id, tx);
    }
}

// Its parts

fn search(s: &App, cx: &Cx<App>, inline: bool, adds: bool, walk: Option<&Walk>) -> El {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let (key, words, edit) = match adds {
        true => (FIND_ADD, "Search services", &me.add_find),
        false => (FIND, "Search connections", &me.find),
    };
    let first = walk.and_then(|w| w.iter().find(|line| line[0] != key)).map(|line| line[0].clone());
    let input = text_input(edit, theme::md())
        .key(key)
        .label(words)
        .role("searchbox")
        .placeholder(words, t.quiet)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(move |s: &mut App| {
            let me = mine(s);
            if adds { &mut me.add_find } else { &mut me.find }
        })
        .on_submit(move |s: &mut App, tx: &mut Tx| press_first(s, inline, tx))
        .on_input_key(move |s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            let me = mine(s);
            let edit = if adds { &mut me.add_find } else { &mut me.find };
            match (&e.key, &first) {
                (Key::Down, Some(first)) if rows::bare(e) => {
                    tx.scroll_into_view(first.clone());
                    tx.focus(first.clone(), true);
                    true
                }
                (Key::Escape, _) if !edit.text.is_empty() => {
                    edit.clear();
                    true
                }
                _ => false,
            }
        })
        .w_full()
        .h(32.0)
        .pl(32.0)
        .pr(10.0)
        .py(6.0)
        .radius(radius::SM)
        .fill(t.inset)
        .focus_ring(1.0, -1.0, t.field_border);
    // In the sheet it has the keyboard as it opens: the list and Add are both looked through first.
    let input = if inline && !adds {
        input
    } else {
        input.autofocus().on_mount(move |_: &mut App, tx: &mut Tx| tx.focus(key, true))
    };
    let glyph = icon(&icons::SEARCH, 14.0, t.quiet).absolute(10.0, 9.0);
    el().w_full().h(32.0).child(input).child(glyph)
}

fn mark_of(t: &Theme, id: &str) -> El {
    let glyph = |of| row().size(20.0, 20.0).center().child(icon(of, 16.0, t.quiet));
    match id {
        "google" => marks::mark(t, marks::GOOGLE),
        "paper" => marks::mark(t, marks::PAPER),
        "notion" => marks::mark(t, marks::NOTION),
        "tailscale" => marks::mark(t, marks::TAILSCALE),
        "apps" => marks::mark(t, marks::CLAUDE),
        "agent" => glyph(&icons::KEY_ROUND),
        _ => glyph(&icons::PLUG),
    }
}

fn tiles(s: &App, cx: &Cx<App>, walk: &Walk, adds: Vec<Addable>, wide: usize, told: bool) -> El {
    let t = theme::of(cx);
    let one = |it: Addable| {
        let id = it.id;
        let going = match id {
            "tailscale" => busy(s, &Doing::TailnetOn),
            _ => s.screens.connections.adding.as_ref().is_some_and(|a| a.id == id),
        };
        let tile = Tile {
            key: it.key(),
            mark: mark_of(t, id),
            name: it.name.into(),
            label: it.label,
            what: it.what.into(),
            again: it.again,
            busy: going,
            told,
            press: std::rc::Rc::new(move |s, tx| add(s, id, tx)),
        };
        tile.draw(cx, walk)
    };
    rows::tiles(adds.into_iter().map(one).collect(), wide)
}

/// A part of the list: under its heading in the sheet, a card in Settings.
struct Part {
    title: Option<&'static str>,
    body: El,
}

impl Part {
    fn new(title: &'static str, body: El) -> Part {
        Part { title: Some(title), body: body.role("list").label(title) }
    }

    fn plain(body: El) -> Part {
        Part { title: None, body }
    }

    fn in_sheet(self, t: &Theme) -> El {
        let head = self.title.map(|title| rows::heading(t, title));
        col().w_full().children(head).child(self.body)
    }
}

/// The page of everything there is to add.
fn add_parts(s: &App, cx: &Cx<App>, alone: bool) -> Vec<Part> {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let typed = me.add_find.text.trim();
    let all = addables(s);
    let told = alone && all.len() <= TOLD;
    let wide = if told { 2 } else { WIDE };
    let words: Vec<_> = all.iter().map(words_of).collect();
    let missed = !typed.is_empty() && model::found(&words, typed).is_empty();
    let shown = to_add(s);
    let (messages, uses): (Vec<_>, Vec<_>) = shown.into_iter().partition(|it| it.messages);
    let mut out = Vec::new();
    if missed {
        let words = format!("No service here is called “{typed}”. Add it by its address.");
        out.push(Part::plain(rows::nothing(t, words)));
    }
    let mut walk = vec![vec![FIND_ADD.to_owned()]];
    walk.extend(lines(&uses, wide));
    walk.extend(lines(&messages, wide));
    let walk = Walk::new(walk);
    for (title, adds) in [(USES, uses), (MESSAGES, messages)] {
        if !adds.is_empty() {
            out.push(Part::new(title, tiles(s, cx, &walk, adds, wide, told)));
        }
    }
    out.extend(wrong(s, t));
    out
}

fn wrong(s: &App, t: &Theme) -> Option<Part> {
    let why = s.screens.connections.add_wrong.as_ref()?;
    Some(Part::plain(rows::problem(t, why).px(8.0)))
}

fn list_parts(s: &App, cx: &Cx<App>, mut listed: Listed) -> Vec<Part> {
    let t = theme::of(cx);
    let walk = listed.walk();
    let mut out = Vec::new();
    if listed.uses.is_empty() && listed.messages.is_empty() {
        let words = format!("Nothing connected is called “{}”.", listed.typed);
        out.push(Part::plain(rows::nothing(t, words)));
    }
    for (title, things) in [(USES, &listed.uses), (MESSAGES, &listed.messages)] {
        if !things.is_empty() {
            let rows = things.iter().filter_map(|it| items::line(s, cx, &walk, it));
            out.push(Part::new(title, col().w_full().children(rows)));
        }
    }
    if let Some((title, adds)) = listed.more.take() {
        out.push(Part::new(title, tiles(s, cx, &walk, adds, WIDE, false)));
    }
    out.extend(wrong(s, t));
    out
}

fn add_button(cx: &Cx<App>) -> El {
    let press = |s: &mut App, tx: &mut Tx| {
        mine(s).add_find.clear();
        open(s, View::Add, ADD, tx);
    };
    let out = kit::button(cx, ADD, "Add", Kind::Secondary, press).icon(&icons::PLUS);
    // As high as the search field beside it.
    El::from(out).h(32.0)
}

/// Before the first read is in: that it is on its way, or why there is none.
fn unread(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let out = col().w_full().min_h(320.0).items_start().gap(12.0).px(8.0).pt(6.0);
    let words = |words: &str| text(words).font(theme::md()).color(t.quiet).wrap().role("status");
    if !live(s) {
        return out.child(words("Waiting for the workspace…"));
    }
    let Some(why) = &s.screens.connections.servers.trouble else {
        // A read is there in a blink: what stands in for it shows only when it takes longer.
        let slow = s.screens.connections.whole;
        return out.busy(true).children(slow.then(|| parts::loading(cx)));
    };
    let again = |s: &mut App| s.send(Ask::Show(super::What::Servers).into());
    let again = kit::button(cx, "connections.again", "Try again", Kind::Secondary, again);
    out.child(words(&parts::said(why)).role("alert")).child(El::from(again))
}

/// The open page, or none for the list and for what is gone.
fn page(s: &App, cx: &Cx<App>) -> Option<Page> {
    match &s.screens.connections.nav.view {
        View::List | View::Add | View::Host(_) => None,
        View::Server(at) => items::server_page(s, cx, at),
        View::Tailscale => items::tailscale_page(s, cx),
        View::App(id) => outside::page(s, cx, id),
        View::Google(server) => Some(google(s, cx, server.as_deref())),
        View::Custom(_) => Some(form::page(s, cx)),
        View::Apps => Some(outside::apps(s, cx)),
        View::Agent => Some(outside::agent(s, cx)),
    }
}

// Google

/// Signing in to Google goes through Composio: what it will cover, the workspace's own key where it has none, and the
/// wait for the browser.
fn google(s: &App, cx: &Cx<App>, server: Option<&str>) -> Page {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let now = me.signing.as_ref().filter(|g| matches!(g.of, Of::Google(_)));
    let needs = me.servers.last.as_ref().and_then(|l| l.google.as_ref()).is_some_and(|g| g.needs_key);
    let why = now.and_then(|g| g.why.as_ref()).map(parts::said);
    let step = match now.map(|g| &g.step) {
        None | Some(Step::Ready) if needs => &Step::Key,
        None => &Step::Ready,
        Some(step) => step,
    };
    let said = |words: &str| kit::said(t, words, theme::md(), t.text);
    let link = |key: &str, words: &str, to: &str| web_link(cx, key, words, to);
    let cancel = |label: &str| -> El {
        kit::button(cx, "connections.google.cancel", label, Kind::Secondary, back).tall().into()
    };
    let go = |label: &str, off: bool, press: fn(&mut App)| -> El {
        let out = kit::button(cx, "connections.google.go", label, Kind::Primary, press);
        out.tall().disabled(off).into()
    };
    let covers = "Your bots will be able to use your Gmail, Calendar, Drive, Docs and Sheets.";
    let mut body: Vec<El> = Vec::new();
    let mut fails = why;
    let foot: Vec<El> = match step {
        Step::Key | Step::Saving if !admin(s) => {
            let words = "An owner or admin of this workspace needs to add its Composio API key first.";
            body.push(said(words));
            vec![cancel("Close")]
        }
        Step::Key | Step::Saving => {
            let saving = *step == Step::Saving;
            let words = "This workspace needs its own Composio API key. Get one in";
            let keys = "https://dashboard.composio.dev/~/project/settings/api-keys";
            body.push(said_with(t, words, link("connections.google.keys", "Composio's settings", keys)));
            let key = field(cx, "connections.google.key", "Composio API key", &me.typed.key, |s| {
                &mut mine(s).typed.key
            });
            let key = key.mono().autofocus().error(fails.take()).disabled(saving);
            body.push(key.on_submit(|s, _| google_key(s)).build());
            if me.own_app {
                let own = "Composio auth config ID";
                let config = field(cx, "connections.google.config", own, &me.typed.config, |s| {
                    &mut mine(s).typed.config
                });
                let config = config.mono().placeholder("ac_…").disabled(saving);
                body.push(config.on_submit(|s, _| google_key(s)).build());
            } else {
                let more = |s: &mut App, tx: &mut Tx| {
                    mine(s).own_app = true;
                    tx.focus_when_shown("connections.google.config", true);
                };
                let label = "Use your own Google app";
                let more = kit::button(cx, "connections.google.own", label, Kind::Link, more);
                body.push(row().child(El::from(more)));
            }
            let off = saving || me.typed.key.text.trim().is_empty();
            vec![cancel("Cancel"), go(if saving { "Checking…" } else { "Save" }, off, google_key)]
        }
        Step::Waiting { .. } => {
            let words = "Finish signing in to Google in your browser. Press **Select all** where Google lists what to allow.";
            body.push(bold(t, words).role("status"));
            let again = |s: &mut App| s.send(Ask::OpenAgain.into());
            let again = kit::button(cx, "connections.google.again", "Open Google again", Kind::Secondary, again);
            vec![cancel("Cancel"), again.tall().into()]
        }
        step => {
            body.push(said(covers));
            let runs = text("This connection runs through").font(theme::sm()).color(t.quiet);
            let line = row().flex_wrap().items_center().gap(4.0).child(runs);
            let line = line.child(link("connections.google.composio", "Composio.", "https://composio.dev"));
            let read = text("Read their").font(theme::sm()).color(t.quiet);
            let terms = link("connections.google.terms", "terms.", "https://composio.dev/terms");
            body.push(line.child(read).child(terms));
            let starting = *step != Step::Ready;
            let label = if starting { "Opening…" } else { "Continue to Google" };
            vec![cancel("Cancel"), go(label, starting, google_go)]
        }
    };
    if let Some(mut why) = fails {
        // It failed, and the account that was there still works.
        let there = server.and_then(|name| me.server(&Place::team(name)));
        let there = there.filter(|s| model::account(s) == model::Account::Connected);
        if let Some(account) = there.and_then(|s| s.oauth.as_ref()?.account.clone()).filter(|a| !why.contains(a.as_str())) {
            why = format!("{} {account} is still connected.", model::sentence(&why));
        }
        body.push(rows::problem(t, &why));
    }
    Page {
        title: "Connect Google".into(),
        mark: Some(marks::mark(t, marks::GOOGLE)),
        body: vec![col().w_full().pt(6.0).gap(12.0).children(body)],
        foot: Some(row().w_full().justify_end().gap(8.0).children(foot)),
    }
}

/// Words that end in a link.
fn said_with(t: &Theme, words: &str, link: El) -> El {
    let out = row().w_full().flex_wrap().items_center().gap(4.0);
    let words = words.split(' ').map(|w| text(w).font(theme::md()).color(t.text));
    out.children(words).child(link)
}

/// `**words**` stand out in them.
fn bold(t: &Theme, words: &str) -> El {
    let mut out = row().w_full().flex_wrap().gap(4.0);
    for (at, part) in words.split("**").enumerate() {
        let font = if at % 2 == 1 { theme::md().strong() } else { theme::md() };
        out = out.children(part.split_whitespace().map(|w| text(w).font(font).color(t.text)));
    }
    out.label(words.replace("**", ""))
}

/// The key goes straight from its field into the call.
fn google_key(s: &mut App) {
    let me = mine(s);
    let saving = me.signing.as_ref().is_some_and(|g| g.step == Step::Saving);
    let key = Secret::new(me.typed.key.text.trim());
    if saving || key.is_empty() {
        return;
    }
    let config = me.typed.config.text.trim().to_owned();
    s.send(Ask::GoogleKey { key, config }.into());
}

fn google_go(s: &mut App) {
    let View::Google(server) = mine(s).nav.view.clone() else { return };
    let who = s.me.id.clone();
    s.send(Ask::Google { server, me: who }.into());
}

// The window

pub fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let me = &s.screens.connections;
    let under = me.over || s.screens.settings.open;
    let dialog = if under { dialogs::draw(s, cx) } else { None };
    if !me.over && dialog.is_none() {
        return None;
    }
    let (w, h) = cx.window_size();
    // The sheet and the dialogs come and go each in their own way: a fade of what holds them would be a second one.
    let out = el().key("connections.layer").absolute(0.0, 0.0).size(w, h).transition(Transition::none());
    Some(out.children(me.over.then(|| sheet(s, cx))).children(dialog))
}

fn sheet(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let (w, h) = cx.window_size();
    let low = h < 680.0;
    let top = if low { 28.0 } else { (h * 0.11).max(40.0) };
    let high = h - top - if low { 28.0 } else { 40.0 };
    let wide = (w - 64.0).min(640.0);

    let listed = Listed::of(s, false);
    let alone = alone(s, &listed);
    let adding = me.nav.view == View::Add;
    let page = page(s, cx);
    let on_page = adding || page.is_some();
    let mut title = "Connections".to_owned();
    let (mut mark, mut foot, mut find, mut plus) = (None, None, None, None);
    let mut parts = Vec::new();
    let gap = if low { 16.0 } else { 20.0 };
    let mut body = col().w_full().pt(4.0);
    if let Some(page) = page {
        title = page.title;
        mark = page.mark;
        foot = page.foot;
        body = body.px(24.0).pb(24.0).children(page.body);
    } else if adding {
        title = "Add a connection".into();
        let walk = Walk::new(lines(&to_add(s), WIDE));
        find = Some(search(s, cx, false, true, Some(&walk)));
        parts = add_parts(s, cx, false);
    } else if me.servers.last.is_none() {
        body = body.px(16.0).child(unread(s, cx));
    } else if !ready(s) {
        body = body.min_h(320.0).busy(true);
    } else if alone {
        if addables(s).len() > LONG {
            let walk = Walk::new(lines(&to_add(s), WIDE));
            find = Some(search(s, cx, false, true, Some(&walk)));
        }
        parts = add_parts(s, cx, true);
    } else {
        if listed.searches() {
            find = Some(search(s, cx, false, false, Some(&listed.walk())));
        }
        plus = Some(add_button(cx));
        parts = list_parts(s, cx, listed);
    }
    if !parts.is_empty() {
        let bottom = if low { 12.0 } else { 16.0 };
        let parts = parts.into_iter().map(|p| p.in_sheet(t));
        body = body.px(16.0).pb(bottom).gap(gap).children(parts);
    }

    let mut style = TextStyle::new(18.0, 400.0).strong().lh(24.0);
    style.tracking = -0.015 * 18.0;
    let name = text(title.clone()).font(style).color(t.text).truncate().role("heading");
    let name = if find.is_some() { name.shrink_by(0.0) } else { name.grow(1.0).min_w(0.0) };
    let mut head = row().w_full().min_h(64.0).shrink_by(0.0).pt(16.0).pr(16.0).pb(8.0).pl(24.0);
    head = head.gap(12.0).items_center();
    if on_page {
        let to = if me.nav.from_add { "Back to what you can add" } else { "Back to Connections" };
        head = head.child(rows::quiet(cx, BACK, &icons::ARROW_LEFT, to, back).ml(-8.0));
    }
    let find = find.map(|f| f.grow(1.0).min_w(0.0));
    head = head.children(mark.map(|m| m.key("connections.mark"))).child(name.key("connections.title"));
    head = head.children(find.map(|f| f.key("connections.looks"))).children(plus);
    head = head.child(rows::quiet(cx, "connections.close", &icons::X, "Close", close));

    // It keeps the list's height while a page or a search has its place, and while it is read again.
    let typing = !me.find.text.is_empty();
    let keeps = on_page || typing || !ready(s);
    let floor = if keeps { me.tall.min(high) } else { 0.0 };
    let still = cx.is_reduced_motion();
    let view = format!("connections.body.{:?}", std::mem::discriminant(&me.nav.view));
    let scroll = col().key(view).shrink().min_h(0.0).w_full();
    let scroll = scroll.scroll(rune::ScrollSpec::default()).child(body);
    let foot = foot.map(|f| el().w_full().shrink_by(0.0).pt(12.0).px(24.0).pb(20.0).child(f));
    // Has the keyboard where nothing on the page asks for it: Tab goes to the first thing there. Beside the fields and
    // not around them, as every field in a focused element wears its ring with it.
    let held = el()
        .key("connections.held")
        .absolute(0.0, 0.0)
        .size(1.0, 1.0)
        .focusable(true)
        .tab_index(-1)
        .focus_ring(0.0, 0.0, Color::TRANSPARENT)
        .autofocus();
    let inside = col()
        .key("connections.inside")
        .w_full()
        .min_h(floor)
        .max_h(high)
        .fill(t.sheet)
        // Not a clip: the whole sheet would be drawn through one on each turn of the wheel.
        .radius(radius::SHEET)
        .on_layout(|s: &mut App, [_, _, _, h]| {
            let me = mine(s);
            let whole = me.nav.view == View::List && me.find.text.is_empty();
            if whole && me.servers.last.is_some() && me.shows_list() {
                me.tall = h;
            }
        })
        .child(held)
        .child(head)
        .child(scroll)
        // As high as its lines, and what is left over is below them: a foot stays at the bottom.
        .child(el().grow(1.0))
        .children(foot);
    let sheet = el()
        .key(SHEET)
        .role("dialog")
        .label(title)
        .w(wide)
        .max_h(high)
        .radius(radius::SHEET)
        .hit()
        .child(inside)
        .modal_tx(true, escape);
    let over = el()
        .key("connections.over")
        .absolute(0.0, 0.0)
        .size(w, h)
        .fill(t.settings_scrim)
        .on_press(close);
    // Less motion: whole in one picture. A layer that only doesn't move would leave what is in it to fade in by itself.
    let over = if still {
        over.transition(Transition::none()).mount_whole()
    } else {
        over.transition(theme::fade())
    };
    let at = col().w_full().h_full().pt(top).items_center();
    kit::covers(over.child(at.child(lift(t, sheet).transition(rise(still)))))
}

fn lift(t: &Theme, el: El) -> El {
    let hex = Color::srgba;
    let (edge, near, far) = if t.dark {
        (0xffff_ff17, drop(1.0, 2.0, 0.0, hex(0x0000_0066)), 0x0000_00b3)
    } else {
        (0x0f17_201a, drop(2.0, 4.0, 0.0, hex(0x0f17_200a)), 0x0f17_2040)
    };
    let el = el.box_shadow(ring(hex(edge))).box_shadow(near);
    el.box_shadow(drop(24.0, 64.0, -12.0, hex(far)))
}

/// It rises eight points as it comes, and is gone at once.
fn rise(still: bool) -> Transition {
    if still {
        return Transition::none();
    }
    let mut out = theme::pop(false);
    out.insertion.offset = Vec2::new(0.0, 8.0);
    out.insertion.scale = 0.985;
    let spring = |response| Spring::from_response(response, 1.0);
    out.springs = SpringPair::new(spring(0.24), spring(0.1));
    out
}

// In Settings

/// The open page as Settings draws it: its title over it, the way back beside it.
pub fn inline_page(s: &App, cx: &Cx<App>) -> Option<Leaf> {
    let me = &s.screens.connections;
    let adding = me.nav.view == View::Add;
    let (title, mark, body) = if adding {
        let walk = Walk::new(lines(&to_add(s), WIDE));
        let mut body = vec![search(s, cx, true, true, Some(&walk))];
        let parts = add_parts(s, cx, false).into_iter();
        let t = theme::of(cx);
        body.extend(parts.map(|p| p.in_sheet(t).mx(-8.0).pt(16.0)));
        ("Add a connection".to_owned(), None, body)
    } else {
        let mut page = page(s, cx)?;
        page.body.extend(page.foot.map(|f| f.pt(16.0)));
        (page.title, page.mark, page.body)
    };
    let from = if me.nav.from_add { &me.nav.from_adding } else { &me.nav.from_list };
    let to = if me.nav.from_add { "Add a connection" } else { "Connections" };
    let out = leaf().title(title).back(to, from.clone(), back);
    let out = match mark {
        Some(mark) => out.mark(mark),
        None => out,
    };
    Some(out.child(plain_card(cx).child(col().w_full().pb(7.0).children(body))))
}

/// The list in cards, and for an admin how sign-ins come back.
pub fn inline(s: &App, cx: &Cx<App>) -> Vec<El> {
    let me = &s.screens.connections;
    if !ready(s) {
        let again = |s: &mut App| s.send(Ask::Show(super::What::Servers).into());
        let words = me.servers.view(s, cx, "your connections", again, |_| vec![parts::loading(cx)]);
        return vec![card(cx, USES).children(words).into()];
    }
    let listed = Listed::of(s, true);
    let alone = alone(s, &listed);
    let mut out = Vec::new();
    if !alone && listed.searches() {
        out.push(search(s, cx, true, false, Some(&listed.walk())));
    }
    let mut plus = (!alone).then(|| add_button(cx));
    let parts = if alone { add_parts(s, cx, true) } else { list_parts(s, cx, listed) };
    out.extend(parts.into_iter().map(|part| {
        let Some(title) = part.title else { return part.body };
        let head = card(cx, title);
        let head = match plus.take() {
            // The title's line is as high with it as without.
            Some(plus) => head.aside(plus.my(-3.0)),
            None => head,
        };
        head.child(row().w_full().mt(-4.0).child(part.body.grow(1.0).mx(-8.0))).into()
    }));
    // Nothing found: its words stand alone, and Add with them.
    out.extend(plus.map(|p| row().child(p)));
    out.extend(returns(s, cx));
    out
}

/// Where services send a sign-in back: the workspace's https address, else fleetd's return page with its switch.
fn returns(s: &App, cx: &Cx<App>) -> Option<El> {
    let t = theme::of(cx);
    let it = s.screens.connections.sign_ins.last.as_ref().filter(|_| admin(s))?;
    let walk = Walk::default();
    let mark = row().size(20.0, 20.0).center().child(icon(&icons::LOCK, 16.0, t.quiet));
    let key = "connections.sign-ins";
    let line = match &it.https {
        Some(url) => {
            let host = url.trim_start_matches("https://").trim_end_matches('/');
            let name = format!("Come back through {host}");
            Line { key: key.into(), mark: Some(mark), name, ..Line::default() }.draw(s, cx, &walk)
        }
        None => {
            let getting = busy(s, &Doing::Https);
            let turning = busy(s, &Doing::ReturnPage);
            let failed = |act: &Doing| doing(s, act).flatten().map(parts::said);
            let wrong = failed(&Doing::Https).or_else(|| failed(&Doing::ReturnPage));
            let wrong = match wrong {
                Some(words) => Some((words, parts::Tone::Danger)),
                None if it.page => None,
                None => Some(("Services that need https can't sign in.".into(), parts::Tone::Warning)),
            };
            let on = it.page;
            let flip = move |s: &mut App| {
                mine(s).doing.remove(&Doing::Https);
                begin(s, Doing::ReturnPage, Ask::ReturnPage(!on));
            };
            let name = "Come back through fleetd.dev";
            let off = getting || turning;
            let switch = kit::switch(cx, "connections.sign-ins.on", name, on, off, flip);
            let line = Line {
                key: key.into(),
                mark: Some(mark),
                name: name.into(),
                word: getting.then(|| ("Getting an https address…".into(), true)),
                wrong: wrong.map(|(words, tone)| model::Wrong { words, tone }),
                switch: Some(switch),
                more: Some(rows::more(cx, key, "Sign-in return page", move |_| {
                    let words = "Give the workspace an https address";
                    let give = kit::item(words, |s: &mut App, _: &mut Tx| {
                        mine(s).doing.remove(&Doing::ReturnPage);
                        begin(s, Doing::Https, Ask::Https);
                    });
                    vec![vec![Item::from(give.disabled(off))]]
                })),
                ..Line::default()
            };
            let about = "Services like Notion send you back only to an https address. This page at fleetd.dev passes you on to your workspace.";
            line.draw(s, cx, &walk).help(about)
        }
    };
    let line = row().w_full().child(line.grow(1.0).mx(-8.0));
    Some(card(cx, "When a service asks you to sign in").child(line).into())
}
