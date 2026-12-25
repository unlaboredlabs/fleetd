//! Search (⌘K): one field that reaches every bot, place, agent and command. Up and Down or the mouse pick, Return or a
//! click runs, ⌘K lists what else can be done with a bot, Escape goes back out of that or closes. And the sheet of
//! every shortcut (⌘/).

mod filter;
pub mod find;
mod items;
mod rank;
mod sheet;

use std::rc::Rc;

use link::calls::find::Ask;
use rune::{
    Color, ColorSpan, Cx, El, GrowthSpec, IntoPressHandler, Key, KeyEvent, PointerPress, TextEdit,
    Tx, col, el, row, text, text_input,
};

use self::items::{Action, At, Item};
use crate::State;
use crate::commands::{self, Command, On};
use crate::kit::{self, Kind, button};
use crate::theme::{self, Theme, radius};
pub use rank::Uses;

const FIELD: &str = "palette.field";
const LIST: &str = "palette.list";
const WIDTH: f32 = 640.0;
const MOST: usize = 200;

/// Listed in this order when nothing is typed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Group {
    Bots,
    GoTo,
    Actions,
    Pulls,
    Files,
    Machines,
    Settings,
    /// What is typed, looked for in the chat on show: always the last row.
    Chat,
}

impl Group {
    fn name(self) -> &'static str {
        match self {
            Group::Bots => "Bots",
            Group::GoTo => "Go to",
            Group::Actions => "Actions",
            Group::Pulls => "Pull requests",
            Group::Files => "Files",
            Group::Machines => "Machines",
            Group::Settings => "Settings",
            Group::Chat => "In this chat",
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

/// The further actions of one row, in the list's place.
struct Sub {
    of: Rc<Item>,
    actions: Vec<Action>,
    /// What was typed before, for the way back.
    typed: TextEdit,
    at: usize,
}

#[derive(Default)]
pub struct Palette {
    pub over: Over,
    typed: TextEdit,
    /// The row picked by the person; none is the first one, or the open bot's while nothing is typed.
    picked: Option<String>,
    sub: Option<Sub>,
    reach: items::Reach,
    pending: Option<items::Pending>,
    find: find::Find,
}

impl super::Part for Palette {
    fn bot(s: &mut State) {
        find::leave(s);
    }
    fn tick(s: &mut State, now: f64, tx: &mut Tx) -> bool {
        items::arrive(s, tx);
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
        match s.palette.over {
            Over::Nothing => None,
            Over::Search => Some(search(s, cx)),
            Over::Shortcuts => Some(sheet::view(s, cx)),
        }
    }
}

/// ⌘K: opens it; in it, the picked row's further actions and back; without any, it closes.
pub fn toggle(s: &mut State, tx: &mut Tx) {
    if matches!(s.palette.over, Over::Search) {
        if s.palette.sub.is_some() {
            back(s, tx);
        } else if !further(s, tx) {
            close(s);
        }
        return;
    }
    s.menu = None;
    s.palette.over = Over::Search;
    s.palette.typed = TextEdit::new("");
    (s.palette.picked, s.palette.sub) = (None, None);
    s.send(
        Ask::Reach {
            open: s.open.clone(),
        }
        .into(),
    );
    let found = Found::new(s);
    if let Some(item) = found.item(found.at) {
        tx.scroll_into_view(key(&item.id));
    }
}

/// Opens it with this typed.
pub fn toggle_with(s: &mut State, words: &str, tx: &mut Tx) {
    toggle(s, tx);
    s.palette.typed = TextEdit::new(words);
}

pub fn toggle_sheet(s: &mut State) {
    s.menu = None;
    s.palette.over = match s.palette.over {
        Over::Shortcuts => Over::Nothing,
        _ => Over::Shortcuts,
    };
}

/// Closes the search or the sheet, for whatever comes in its place.
pub fn close(s: &mut State) {
    s.palette.over = Over::Nothing;
    s.palette.sub = None;
}

/// The picked row's actions, in the list's place. False when it has none.
fn further(s: &mut State, tx: &mut Tx) -> bool {
    let found = Found::new(s);
    let Some(of) = found.rows.get(found.at).map(|&i| found.items[i].clone()) else {
        return false;
    };
    let actions = items::actions(s, &of);
    if actions.is_empty() {
        return false;
    }
    s.palette.picked = Some(of.id.clone());
    let typed = std::mem::replace(&mut s.palette.typed, TextEdit::new(""));
    s.palette.sub = Some(Sub {
        of,
        actions,
        typed,
        at: 0,
    });
    tx.focus(FIELD, false);
    true
}

fn back(s: &mut State, tx: &mut Tx) {
    let Some(sub) = s.palette.sub.take() else {
        return;
    };
    s.palette.typed = sub.typed;
    tx.focus(FIELD, false);
    tx.scroll_into_view(key(&sub.of.id));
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

/// What the palette shows now.
struct Found {
    items: Vec<Rc<Item>>,
    suggested: usize,
    rows: Vec<usize>,
    /// The picked one among `rows`.
    at: usize,
}

impl Found {
    fn new(s: &State) -> Found {
        let mut items = items::all(s);
        let p = &s.palette;
        // While a row's actions are listed, the rows behind them stand still.
        let typed = p
            .sub
            .as_ref()
            .map_or(&p.typed, |sub| &sub.typed)
            .text
            .trim();
        let (suggested, mut rows) = rank::rank(typed, &items, &s.shell.uses, crate::now());
        if !typed.is_empty() && commands::on(s, Command::Find) == On::Yes {
            rows.push(items.len());
            items.push(Rc::new(items::words(typed)));
        }
        // It opens on the bot in sight: Return leaves everything as it is.
        let here = s.open.clone().filter(|_| typed.is_empty()).map(|bot| {
            let workspace = s.workspace.clone();
            At { workspace, bot }.id()
        });
        let picked = p.picked.clone().or(here);
        let at = picked.and_then(|id| rows.iter().position(|&i| items[i].id == id));
        Found {
            at: at.unwrap_or(0),
            items,
            suggested,
            rows,
        }
    }

    fn item(&self, at: usize) -> Option<&Item> {
        self.rows.get(at).map(|&i| &*self.items[i])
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
    let around = |at: usize, of: usize| (at as isize + step).rem_euclid(of as isize) as usize;
    if let Some(sub) = &mut s.palette.sub {
        let count = rank::actions(&s.palette.typed.text, &sub.actions).len();
        if count > 0 {
            sub.at = around(sub.at, count);
        }
        return;
    }
    let found = Found::new(s);
    if found.rows.is_empty() {
        return;
    }
    let at = around(found.at, found.rows.len());
    let id = found.item(at).map(|i| i.id.clone()).unwrap_or_default();
    // The words over a group's first row come into sight with it.
    match found.label(at) {
        Some(_) => tx.scroll_into_view(format!("{}.label", key(&id))),
        None => tx.scroll_into_view(key(&id)),
    }
    s.palette.picked = Some(id);
}

fn run(s: &mut State, id: &str, act: &super::Act, tx: &mut Tx) {
    close(s);
    if id != items::WORDS {
        rank::used(&mut s.shell.uses, id, crate::now());
    }
    act(s, tx);
}

fn run_picked(s: &mut State, tx: &mut Tx) {
    if let Some(sub) = &s.palette.sub {
        let found = rank::actions(&s.palette.typed.text, &sub.actions);
        if let Some(&i) = found.get(sub.at) {
            let (id, act) = (sub.of.id.clone(), sub.actions[i].run.clone());
            run(s, &id, &act, tx);
        }
        return;
    }
    let found = Found::new(s);
    if let Some(item) = found.item(found.at) {
        run(s, &item.id, &item.run, tx);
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

fn typed_in(s: &mut State, tx: &mut Tx) {
    if let Some(sub) = &mut s.palette.sub {
        sub.at = 0;
        return;
    }
    s.palette.picked = None;
    tx.scroll_to_y(LIST, 0.0);
}

/// The field's own keys, before it writes them.
fn pressed(s: &mut State, e: &KeyEvent, tx: &mut Tx) -> bool {
    let m = e.mods;
    let bare = !(m.shift || m.alt || m.cmd || m.ctrl);
    // Off the Mac, Ctrl is ⌘ too.
    let ctrl = m.ctrl && !m.shift && !m.alt && (m.cmd != cfg!(target_os = "macos"));
    let letter = |c: char| match &e.key {
        Key::Command(k) => ctrl && k.eq_ignore_ascii_case(&c),
        Key::Text(k) => ctrl && k.eq_ignore_ascii_case(c.encode_utf8(&mut [0; 4])),
        _ => false,
    };
    let sub = s.palette.sub.is_some();
    match e.key {
        Key::Down if bare => pick(s, 1, tx),
        Key::Up if bare => pick(s, -1, tx),
        Key::Escape if bare && sub => back(s, tx),
        Key::Backspace if bare && sub && s.palette.typed.text.is_empty() => back(s, tx),
        _ if letter('n') => pick(s, 1, tx),
        _ if letter('p') => pick(s, -1, tx),
        _ => return false,
    }
    true
}

fn search(s: &State, cx: &mut Cx<State>) -> El {
    let t = theme::of(cx);
    let sub = s.palette.sub.as_ref();
    let hint = match sub {
        Some(_) => "Search actions",
        None => "Go to a bot, an agent, a setting or a command",
    };
    let mut field = text_input(&s.palette.typed, theme::lg())
        .key(FIELD)
        .label("Search")
        .placeholder(hint, t.faint)
        .single_line()
        .max_len(MOST)
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(|s: &mut State| &mut s.palette.typed)
        .on_input_change(typed_in)
        .on_submit(run_picked)
        .on_input_key(pressed)
        .autofocus()
        .controls(LIST)
        .grow(1.0)
        .min_w(0.0);
    let mut list = col()
        .key(LIST)
        .role("listbox")
        .shrink()
        .min_h(0.0)
        .padding(4.0)
        .scroll(rune::ScrollSpec::default());
    let (rows, picked, more) = match sub {
        Some(sub) => {
            list = list.label(format!("Actions for {}", sub.of.title));
            let (rows, picked) = actions(t, sub, s.palette.typed.text.trim());
            (rows, picked, true)
        }
        None => {
            list = list.label("Results");
            let found = Found::new(s);
            let item = found.item(found.at);
            let more = item.is_some_and(|i| !items::actions(s, i).is_empty());
            let typed = s.palette.typed.text.trim();
            let picked = item.map(|i| key(&i.id));
            (vec![results(t, found, typed)], picked, more)
        }
    };
    if let Some(picked) = picked {
        field = field.active_descendant(picked);
    }
    let field = row()
        .h(45.0)
        .px(16.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .child(field);
    // Always one button here, so the foot keeps its height as the selection moves.
    let every = if more {
        let on = El::from(
            button(cx, "palette.more", "Actions", Kind::Quiet, toggle)
                .keys(shown(Command::Palette)),
        );
        match sub {
            Some(_) => on.fill(t.selected).a11y_selected(true),
            None => on,
        }
    } else {
        let every = |s: &mut State, _: &mut Tx| toggle_sheet(s);
        button(cx, "palette.sheet", "All shortcuts", Kind::Quiet, every)
            .keys(shown(Command::Shortcuts))
            .into()
    };
    let says = match sub {
        Some(_) => "↑↓ move · Enter runs · Esc goes back",
        None => "↑↓ move · Enter runs · Esc closes",
    };
    let foot = row()
        .pl(16.0)
        .pr(8.0)
        .py(4.0)
        .items_center()
        .justify_between()
        .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
        .child(text(says).font(theme::xs()).color(t.quiet))
        .child(every);
    let list = list.children(rows);
    float(cx, "palette", "Search", WIDTH, vec![field, list, foot])
}

fn shown(command: Command) -> Option<String> {
    let entry = commands::ALL.iter().find(|e| e.command == command);
    entry.and_then(commands::Entry::display)
}

fn heading(t: &'static Theme, key: String, words: &str, first: bool) -> El {
    let words = text(words.to_string()).font(theme::xs()).color(t.quiet);
    words
        .key(format!("{key}.label"))
        .truncate()
        .px(12.0)
        .pt(if first { 4.0 } else { 8.0 })
        .pb(4.0)
}

fn nothing(t: &'static Theme, says: &'static str) -> El {
    let says = text(says).font(theme::md()).color(t.quiet);
    says.mx(12.0).my(12.0)
}

/// The rows, of which only those in sight are built: a key press costs the same whatever it finds.
fn results(t: &'static Theme, found: Found, typed: &str) -> El {
    if found.rows.is_empty() {
        return nothing(t, "Nothing matches.");
    }
    let found = Rc::new(found);
    // The words above a group are a row of their own.
    let mut lines = Vec::new();
    for at in 0..found.rows.len() {
        if let Some(label) = found.label(at) {
            lines.push((at, Some(label)));
        }
        lines.push((at, None));
    }
    let named = |at: usize| found.item(at).map(|i| (&i.id, &i.title, &i.detail));
    let version = lines.iter().map(|&(at, label)| (named(at), label));
    let version = (typed, found.at, t.dark, version.collect::<Vec<_>>());
    let (all, here) = (found.clone(), lines.clone());
    let id = move |i: usize| {
        let (at, label) = here[i];
        let key = all.item(at).map(|i| key(&i.id)).unwrap_or_default();
        if label.is_some() { key + ".label" } else { key }
    };
    let typed = typed.to_string();
    let (all, here) = (found.clone(), lines.clone());
    let build = move |_: &State, i: usize| match (all.item(here[i].0), here[i].1) {
        (Some(item), Some(label)) => heading(t, key(&item.id), label, i == 0),
        (Some(item), None) => result(t, item, &typed, here[i].0 == all.at),
        _ => el(),
    };
    col()
        .key("palette.rows")
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows(lines.len(), 36.0, move |_, i| id(i).into(), build)
        .virtual_rows_version(version)
}

fn result(t: &'static Theme, item: &Item, typed: &str, picked: bool) -> El {
    let lit = if item.id == items::WORDS { "" } else { typed };
    let (over, id, act) = (item.id.clone(), item.id.clone(), item.run.clone());
    let mut line = line(t, key(&item.id), &item.title, lit, picked)
        .on_pointer_move(move |s: &mut State, _: PointerPress| {
            if s.palette.picked.as_ref() != Some(&over) {
                s.palette.picked = Some(over.clone());
            }
        })
        .on_press(move |s: &mut State, tx: &mut Tx| run(s, &id, &act, tx));
    if !item.detail.is_empty() {
        let detail = text(item.detail.clone()).font(theme::sm()).color(t.quiet);
        line = line.child(detail.truncate().grow(1.0).w(0.0).min_w(72.0));
    }
    if let Some(keys) = item.command.and_then(shown) {
        line = line.child(el().grow(1.0)).child(kit::keycap(t, &keys));
    }
    line
}

/// A row's further actions, and the key of the picked one.
fn actions(t: &'static Theme, sub: &Sub, typed: &str) -> (Vec<El>, Option<String>) {
    let mut out = vec![heading(t, "palette.of".into(), &sub.of.title, true)];
    let found = rank::actions(typed, &sub.actions);
    if found.is_empty() {
        out.push(nothing(t, "No action matches."));
    }
    let key = |i: usize| format!("palette.action.{i}");
    for (at, &i) in found.iter().enumerate() {
        let action = &sub.actions[i];
        let (id, act) = (sub.of.id.clone(), action.run.clone());
        let line = line(t, key(i), action.title, typed, at == sub.at)
            .on_pointer_move(move |s: &mut State, _: PointerPress| {
                if let Some(sub) = &mut s.palette.sub {
                    sub.at = at;
                }
            })
            .on_press(move |s: &mut State, tx: &mut Tx| run(s, &id, &act, tx));
        out.push(line);
    }
    (out, found.get(sub.at).map(|&i| key(i)))
}

/// A row with its title, the letters that were found coloured.
fn line(t: &'static Theme, key: String, title: &str, typed: &str, picked: bool) -> El {
    let spans = rank::lit(typed, title);
    let spans: Rc<[ColorSpan]> = spans
        .into_iter()
        .map(|(from, to)| ColorSpan::new(from, to, t.accent))
        .collect();
    let words = text(title.to_string())
        .font(theme::md())
        .color(t.text)
        .color_spans_shared(spans)
        .wrap_anywhere();
    let words = col().shrink().min_w(0.0).child(words);
    let out = row()
        .key(key)
        .role("option")
        .a11y_selected(picked)
        .label(title.to_string())
        .w_full()
        .min_h(36.0)
        .px(12.0)
        .py(8.0)
        .gap(8.0)
        .items_center()
        .radius(radius::MD)
        .tab_index(-1)
        .preserve_focus_on_press(true)
        .child(words);
    if picked { out.fill(t.selected) } else { out }
}
