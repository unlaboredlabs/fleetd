//! Search (⌘K): one field that reaches every bot, every command and every workspace. Up and Down or the mouse pick,
//! Return or a click runs, Escape closes. And the sheet of every shortcut (⌘/).

mod filter;
pub mod find;
mod rank;
mod sheet;

use std::rc::Rc;

use link::model::BotId;
use rune::{
    Color, ColorScheme, ColorSpan, Cx, El, IntoPressHandler, Key, KeyEvent, PointerPress, TextEdit,
    Tx, col, el, row, text, text_input,
};

use crate::State;
use crate::commands::{self, Command, On};
use crate::kit::{self, Kind, button};
use crate::screens::chat;
use crate::theme::{self, Theme, radius};
pub use rank::Uses;

const FIELD: &str = "palette.field";
const LIST: &str = "palette.list";
const WIDTH: f32 = 640.0;

/// Listed in this order when nothing is typed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Group {
    Bots,
    GoTo,
    Actions,
    Settings,
    Machines,
}

impl Group {
    fn name(self) -> &'static str {
        match self {
            Group::Bots => "Bots",
            Group::GoTo => "Go to",
            Group::Actions => "Actions",
            Group::Settings => "Settings",
            Group::Machines => "Machines",
        }
    }
}

#[derive(Clone)]
enum Do {
    Open(BotId),
    Run(Command),
    Workspace(String),
    Stop,
    Look(ColorScheme),
    Offer(super::Act),
}

/// One thing the palette reaches.
struct Item {
    /// Kept with how often it ran, so the same after a restart.
    id: String,
    title: String,
    detail: String,
    group: Group,
    /// Other words that find it.
    also: Vec<String>,
    /// Shown only once something is typed.
    typed_only: bool,
    does: Do,
}

impl Item {
    fn bot(id: BotId, title: String) -> Item {
        Item {
            id: format!("bot:{id}"),
            title,
            detail: "Chat with the lead".into(),
            group: Group::Bots,
            also: Vec::new(),
            typed_only: false,
            does: Do::Open(id),
        }
    }
}

#[derive(Default)]
pub enum Over {
    #[default]
    Nothing,
    Search,
    Shortcuts,
}

#[derive(Default)]
pub struct Palette {
    pub over: Over,
    typed: TextEdit,
    /// The row picked by the person; none is the first one, or the open bot's while nothing is typed.
    picked: Option<String>,
    find: find::Find,
}

impl super::Part for Palette {
    fn bot(s: &mut State) {
        find::leave(s);
    }
    fn tick(s: &mut State, now: f64, tx: &mut Tx) -> bool {
        find::tick(s, now, tx)
    }
    fn on(s: &State, command: Command) -> On {
        match command {
            Command::Find if s.screen == super::Screen::Chat && s.open.is_some() => On::Yes,
            Command::Find => On::Grey,
            _ => On::Hidden,
        }
    }
    fn run(s: &mut State, _: Command, tx: &mut Tx) {
        find::open(s, tx);
    }
    fn layer(s: &State, cx: &mut Cx<State>) -> Option<El> {
        layer(s, cx)
    }
}

pub fn toggle(s: &mut State, tx: &mut Tx) {
    if matches!(s.palette.over, Over::Search) {
        return close(s);
    }
    s.menu = None;
    s.palette.over = Over::Search;
    s.palette.typed = TextEdit::new("");
    s.palette.picked = None;
    let found = Found::new(s);
    if let Some(item) = found.item(found.at) {
        tx.scroll_into_view(key(&item.id));
    }
}

pub fn toggle_sheet(s: &mut State) {
    s.menu = None;
    s.palette.over = match s.palette.over {
        Over::Shortcuts => Over::Nothing,
        _ => Over::Shortcuts,
    };
}

fn close(s: &mut State) {
    s.palette.over = Over::Nothing;
}

fn key(id: &str) -> String {
    format!("palette:{id}")
}

/// "Toggle Sidebar" as a sentence, as every screen but the menus writes it.
fn sentence(title: &str) -> String {
    let mut words = title.split(' ');
    let mut out = words.next().unwrap_or_default().to_string();
    for word in words {
        out.push(' ');
        if word == "GitHub" {
            out.push_str(word);
        } else {
            out.push_str(&word.to_lowercase());
        }
    }
    out
}

fn items(s: &State) -> Vec<Item> {
    let mut out: Vec<Item> = Vec::new();
    let mut command = |c: Command, group, detail: &str, also: &[&str], typed_only| {
        let entry = commands::ALL.iter().find(|e| e.command == c);
        let Some(entry) = entry.filter(|_| commands::on(s, c) == On::Yes) else {
            return;
        };
        out.push(Item {
            id: entry.id.into(),
            title: sentence(entry.title),
            detail: detail.into(),
            group,
            also: also.iter().map(|w| w.to_string()).collect(),
            typed_only,
            does: Do::Run(c),
        });
    };
    use Command as C;
    use Group::{Actions, Bots, GoTo};
    command(C::NextNeedsYou, Bots, "", &["waiting", "attention"], false);
    command(C::PreviousBot, Bots, "", &[], true);
    command(C::NextBot, Bots, "", &[], true);
    let about = "Where the time went, for all work or one piece of work";
    command(
        C::Factory,
        GoTo,
        "Every bot's work at a glance",
        &["status"],
        false,
    );
    command(C::AgentTime, GoTo, about, &["timeline", "slow"], false);
    command(C::Settings, GoTo, "", &["preferences"], false);
    let new = "In a new folder, a git repo copied onto a machine, or a folder already on one";
    let also = ["add bot", "project", "clone", "repo", "github", "folder"];
    command(C::NewBot, Actions, new, &also, false);
    command(C::FocusComposer, Actions, "", &["write", "message"], true);
    command(C::Attach, Actions, "", &["upload", "image"], false);
    command(C::Find, Actions, "", &["search"], false);
    command(C::ToggleSidebar, Actions, "", &["hide", "show"], false);
    command(C::TogglePanel, Actions, "", &["hide", "show"], false);
    command(
        C::Shortcuts,
        Actions,
        "",
        &["keys", "hotkeys", "help"],
        true,
    );
    command(C::FullScreen, Actions, "", &[], true);
    command(C::CheckForUpdates, Actions, "", &["version"], true);
    command(C::Docs, Actions, "", &["help"], true);
    command(C::Website, Actions, "", &["website"], true);
    command(C::ReportProblem, Actions, "", &["bug", "feedback"], true);
    command(C::RevealLogs, Actions, "", &[], true);
    command(C::CopyDiagnostics, Actions, "", &["version"], true);
    command(C::Licences, Actions, "", &["license"], true);
    command(C::About, Actions, "", &["version"], true);
    command(C::Quit, Actions, "", &["exit"], true);
    if let Some(bot) = chat::stoppable(s) {
        out.push(Item {
            id: "lead.stop".into(),
            title: format!("Stop {} and its agents", bot.title),
            detail: "Ends the bot’s turn and stops its agents".into(),
            group: Actions,
            also: Vec::new(),
            typed_only: false,
            does: Do::Stop,
        });
    }
    // As the sidebar has them, then those a folded section holds.
    let shown = crate::shell::order::shown(s);
    let folded = s.bots.iter().filter(|b| shown.iter().all(|o| o.id != b.id));
    for bot in shown.iter().copied().chain(folded) {
        out.push(Item::bot(bot.id.clone(), bot.title.clone()));
    }
    let others = s.workspaces.iter().filter(|w| w.id != s.workspace);
    out.extend(others.map(|w| Item {
        id: format!("workspace:{}", w.id),
        title: format!("Switch to {}", w.name),
        detail: "Workspace".into(),
        group: GoTo,
        also: vec![w.name.clone()],
        typed_only: false,
        does: Do::Workspace(w.id.clone()),
    }));
    let looks = [
        (
            "theme:dark",
            ColorScheme::Dark,
            "Switch to dark theme",
            ["dark mode", "appearance"],
        ),
        (
            "theme:light",
            ColorScheme::Light,
            "Switch to light theme",
            ["light mode", "appearance"],
        ),
        (
            "theme:system",
            ColorScheme::System,
            "Match the system theme",
            ["auto", "appearance"],
        ),
    ];
    let looks = looks
        .into_iter()
        .filter(|(_, look, ..)| *look != s.shell.look);
    out.extend(looks.map(|(id, look, title, also)| Item {
        id: id.into(),
        title: title.into(),
        detail: String::new(),
        group: Actions,
        also: also.map(String::from).to_vec(),
        typed_only: true,
        does: Do::Look(look),
    }));
    out.extend(super::offers(s).into_iter().map(|o| Item {
        id: o.id,
        title: o.title,
        detail: o.detail,
        group: o.group,
        also: o.also.iter().map(|w| w.to_string()).collect(),
        typed_only: false,
        does: Do::Offer(o.run),
    }));
    out
}

/// What the palette shows now.
struct Found {
    items: Vec<Item>,
    suggested: usize,
    rows: Vec<usize>,
    /// The picked one among `rows`.
    at: usize,
}

impl Found {
    fn new(s: &State) -> Found {
        let items = items(s);
        let p = &s.palette;
        let typed = p.typed.text.trim().to_string();
        let (suggested, rows) = rank::rank(&typed, &items, &s.shell.uses, crate::now());
        // It opens on the bot in sight: Return leaves everything as it is.
        let here = || s.open.as_ref().filter(|_| typed.is_empty());
        let picked = p.picked.clone().or(here().map(|b| format!("bot:{b}")));
        let at = picked.and_then(|id| rows.iter().position(|&i| items[i].id == id));
        Found {
            at: at.unwrap_or(0),
            items,
            suggested,
            rows,
        }
    }

    fn item(&self, at: usize) -> Option<&Item> {
        self.rows.get(at).map(|&i| &self.items[i])
    }

    /// The words above a row that begins a group.
    fn label(&self, at: usize) -> Option<&'static str> {
        let group = |at: usize| self.item(at).map(|i| i.group);
        if at < self.suggested {
            return (at == 0).then_some("Suggestions");
        }
        let first = at == self.suggested || group(at) != group(at - 1);
        first.then(|| group(at).map(Group::name)).flatten()
    }
}

fn pick(s: &mut State, step: isize, tx: &mut Tx) {
    let found = Found::new(s);
    if found.rows.is_empty() {
        return;
    }
    let at = (found.at as isize + step).rem_euclid(found.rows.len() as isize) as usize;
    let id = found.item(at).map(|i| i.id.clone()).unwrap_or_default();
    // The words over a group's first row come into sight with it.
    match found.label(at) {
        Some(_) => tx.scroll_into_view(format!("{}.label", key(&id))),
        None => tx.scroll_into_view(key(&id)),
    }
    s.palette.picked = Some(id);
}

fn run(s: &mut State, item: Option<(String, Do)>, tx: &mut Tx) {
    let Some((id, does)) = item else { return };
    close(s);
    rank::used(&mut s.shell.uses, &id, crate::now());
    match does {
        Do::Open(bot) => {
            s.open_chat(bot, None);
            tx.focus_when_shown(super::chat::composer::FIELD, false);
        }
        Do::Run(command) => {
            commands::run(s, command, tx);
        }
        Do::Workspace(id) => s.send(link::model::Command::Switch(id)),
        Do::Stop => chat::stop(s),
        Do::Look(look) => s.shell.look = look,
        Do::Offer(run) => run(s, tx),
    }
}

fn run_picked(s: &mut State, tx: &mut Tx) {
    let found = Found::new(s);
    let item = found.item(found.at).map(|i| (i.id.clone(), i.does.clone()));
    run(s, item, tx);
}

/// The palette or the sheet, over the whole window.
fn layer(s: &State, cx: &mut Cx<State>) -> Option<El> {
    match s.palette.over {
        Over::Nothing => None,
        Over::Search => Some(search(s, cx)),
        Over::Shortcuts => Some(sheet::view(s, cx)),
    }
}

/// A card a little down from the window's top, everything else dimmed and out of reach until it closes.
fn float(cx: &Cx<State>, name: &str, says: &str, width: f32, body: Vec<El>) -> El {
    let t = theme::of(cx);
    let (w, h) = cx.window_size();
    let top = (h * 0.12).max(48.0);
    let shut = || IntoPressHandler::into_tx_handler(|s: &mut State, _: &mut Tx| close(s));
    let card = col()
        .key(name.to_string())
        .role("dialog")
        .label(says.to_string())
        .w(width.min(w - 32.0))
        .max_h(h - top - 32.0)
        .radius(radius::CARD)
        .fill(t.raised)
        .hit()
        .children(body)
        .modal_handler(true, shut());
    el().key(format!("{name}.over"))
        .absolute(0.0, 0.0)
        .w(w)
        .h(h)
        .fill(Color::BLACK.alpha(0.24))
        .on_press(shut())
        .transition(theme::fade())
        .child(
            col()
                .w_full()
                .pt(top)
                .items_center()
                .child(t.sheet_lift(card)),
        )
}

fn search(s: &State, cx: &mut Cx<State>) -> El {
    let t = theme::of(cx);
    let found = Found::new(s);
    let typed = s.palette.typed.text.trim().to_string();
    let mut field = text_input(&s.palette.typed, theme::lg())
        .key(FIELD)
        .label("Search")
        .placeholder("Go to a bot, a workspace or a command", t.faint)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(|s: &mut State| &mut s.palette.typed)
        .on_input_change(|s: &mut State, tx: &mut Tx| {
            s.palette.picked = None;
            let found = Found::new(s);
            if let Some(first) = found.item(0) {
                tx.scroll_into_view(format!("{}.label", key(&first.id)));
            }
        })
        .on_submit(run_picked)
        .on_input_key(|s: &mut State, e: &KeyEvent, tx: &mut Tx| {
            let bare = !(e.mods.shift || e.mods.alt || e.mods.cmd || e.mods.ctrl);
            match e.key {
                Key::Down if bare => pick(s, 1, tx),
                Key::Up if bare => pick(s, -1, tx),
                _ => return false,
            }
            true
        })
        .autofocus()
        .controls(LIST)
        .grow(1.0)
        .min_w(0.0);
    if let Some(item) = found.item(found.at) {
        field = field.active_descendant(key(&item.id));
    }
    let field = row()
        .h(45.0)
        .px(16.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .child(field);
    let mut list = col()
        .key(LIST)
        .role("listbox")
        .label("Results")
        .shrink()
        .min_h(0.0)
        .padding(4.0)
        .scroll(rune::ScrollSpec::default());
    if found.rows.is_empty() {
        let says = text("Nothing matches.").font(theme::md()).color(t.quiet);
        list = list.child(says.mx(12.0).my(12.0));
    }
    for at in 0..found.rows.len() {
        let Some(item) = found.item(at) else { continue };
        if let Some(label) = found.label(at) {
            let words = text(label).font(theme::xs()).color(t.quiet);
            list = list.child(
                words
                    .key(format!("{}.label", key(&item.id)))
                    .px(12.0)
                    .pt(if at == 0 { 4.0 } else { 8.0 })
                    .pb(4.0),
            );
        }
        list = list.child(line(t, item, &typed, at == found.at));
    }
    let every = |s: &mut State, _: &mut Tx| toggle_sheet(s);
    let every = button(cx, "palette.sheet", "All shortcuts", Kind::Quiet, every)
        .keys(shown(Command::Shortcuts));
    let foot = row()
        .pl(16.0)
        .pr(8.0)
        .py(4.0)
        .items_center()
        .justify_between()
        .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
        .child(
            text("↑↓ move · Enter runs · Esc closes")
                .font(theme::xs())
                .color(t.quiet),
        )
        .child(El::from(every));
    float(cx, "palette", "Search", WIDTH, vec![field, list, foot])
}

fn shown(command: Command) -> Option<String> {
    let entry = commands::ALL.iter().find(|e| e.command == command);
    entry.and_then(commands::Entry::display)
}

fn line(t: &'static Theme, item: &Item, typed: &str, picked: bool) -> El {
    let spans = rank::lit(typed, &item.title);
    let spans: Rc<[ColorSpan]> = spans
        .into_iter()
        .map(|(from, to)| ColorSpan::new(from, to, t.accent))
        .collect();
    let title = text(item.title.clone())
        .font(theme::md())
        .color(t.text)
        .color_spans_shared(spans)
        .truncate()
        .shrink()
        .min_w(0.0);
    let (id, does) = (item.id.clone(), item.does.clone());
    let over = item.id.clone();
    let mut out = row()
        .key(key(&item.id))
        .role("option")
        .a11y_selected(picked)
        .label(item.title.clone())
        .w_full()
        .h(36.0)
        .px(12.0)
        .gap(8.0)
        .items_center()
        .radius(radius::MD)
        .on_pointer_move(move |s: &mut State, _: PointerPress| {
            if s.palette.picked.as_ref() != Some(&over) {
                s.palette.picked = Some(over.clone());
            }
        })
        .on_press(move |s: &mut State, tx: &mut Tx| {
            run(s, Some((id.clone(), does.clone())), tx);
        })
        .tab_index(-1)
        .preserve_focus_on_press(true)
        .child(title);
    if picked {
        out = out.fill(t.selected);
    }
    if !item.detail.is_empty() {
        let detail = text(item.detail.clone()).font(theme::sm()).color(t.quiet);
        out = out.child(detail.truncate().shrink_by(4.0).min_w(0.0));
    }
    let keys = match item.does {
        Do::Run(command) => shown(command),
        _ => None,
    };
    if let Some(keys) = keys {
        out = out.child(el().grow(1.0)).child(kit::keycap(t, &keys));
    }
    out
}
