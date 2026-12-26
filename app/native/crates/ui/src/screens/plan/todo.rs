//! The Plan tab: how far along, the to-dos by their state, and under them what the lead asked of other bots.

use std::collections::HashSet;

use link::calls::plan::{Ask, Asks, Got, List, Todo, TodoState, asked::folded, feed, refs};
use link::model::BotId;
use rune::{Cx, El, Key, KeyEvent, PointerPress, Tx, col, el, row, text};

use super::parts::{self, Look};
use super::{Read, held};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Item, Menu, Toast, item};
use crate::screens::{Place, go};
use crate::theme;

#[derive(Default)]
pub struct Held {
    pub list: Read<List>,
    pub asks: Read<Asks>,
    /// Taken off here; the hub hears it once that can't be undone any more.
    off: HashSet<u64>,
    /// As the person left it; until then Done is folded while anything is still open.
    done: Option<bool>,
    /// The asks that are open, by their handle.
    pub opened: HashSet<String>,
    rows: Vec<Row>,
    /// Whether an item or an ask names a decision.
    pub decides: bool,
}

pub enum Row {
    /// Done, doing, all.
    Meter([usize; 3]),
    Note(String),
    /// The to-dos couldn't be read, or aren't yet.
    NoList(bool),
    Group(TodoState, usize),
    Todo(Todo),
    /// How many, whether it is open, and whether older ones aren't listed.
    Done(usize, bool, bool),
    Asked(Option<usize>),
    NoAsks(bool),
    /// Where it is in the list, and whether its orders are an earlier one's.
    Ask(usize, String, bool),
}

impl parts::Row for Row {
    fn key(&self) -> String {
        match self {
            Row::Meter(_) => "plan.meter".into(),
            Row::Note(words) => format!("plan.note.{words}"),
            Row::NoList(_) => "plan.no-list".into(),
            Row::Group(state, _) => format!("plan.group.{state:?}"),
            Row::Todo(todo) => format!("plan.todo.{}", todo.id),
            Row::Done(..) => "plan.done".into(),
            Row::Asked(_) => "plan.asked".into(),
            Row::NoAsks(_) => "plan.no-asks".into(),
            Row::Ask(_, handle, _) => format!("plan.ask.{handle}"),
        }
    }
}

const GROUPS: [(TodoState, &str); 3] = [
    (TodoState::Doing, "Doing"),
    (TodoState::Todo, "To do"),
    (TodoState::Done, "Done"),
];

impl Held {
    fn todos(&self) -> impl Iterator<Item = &Todo> {
        let all = self.list.got.iter().flat_map(|l| &l.items);
        all.filter(|t| !self.off.contains(&t.id))
    }

    pub fn open(&self) -> usize {
        self.todos().filter(|t| t.state != TodoState::Done).count()
    }

    fn done_open(&self) -> bool {
        self.done.unwrap_or(self.open() == 0)
    }

    pub fn removed(&mut self, ids: &[u64], got: Got<List>) {
        ids.iter().for_each(|id| {
            self.off.remove(id);
        });
        if let Ok(list) = got {
            self.list.hear(Ok(list));
        }
    }

    pub fn lay(&mut self) {
        let asks = self.asks.got.iter().flat_map(|a| &a.asks);
        let mut words = self.todos().map(|t| &t.text).chain(asks.map(|a| &a.text));
        let names = |p: &refs::Part| matches!(p, refs::Part::Id(refs::Kind::Decision, _));
        let decides = words.any(|w| refs::split(w).iter().any(names));
        drop(words);
        self.decides = decides;
        let mut rows = Vec::new();
        let count = |state: TodoState| self.todos().filter(|t| t.state == state).count();
        let [doing, todo, done] = GROUPS.map(|(state, _)| count(state));
        let more = self.list.got.as_ref().is_some_and(|l| l.truncated);
        match &self.list.got {
            None => rows.push(Row::NoList(self.list.failed.is_some())),
            Some(list) if list.truncated => {
                let said = "All open items are shown. Older completions are kept.";
                rows.push(Row::Note(list.next.clone().unwrap_or(said.into())));
            }
            Some(_) if doing + todo + done == 0 => rows.push(Row::Note("No checklist yet.".into())),
            Some(_) => rows.push(Row::Meter([done, doing, doing + todo + done])),
        }
        for ((state, _), n) in GROUPS.into_iter().zip([doing, todo, done]) {
            if n == 0 {
                continue;
            }
            let shut = state == TodoState::Done && !self.done_open();
            rows.push(match state {
                TodoState::Done => Row::Done(n, !shut, more),
                _ => Row::Group(state.clone(), n),
            });
            if !shut {
                let mine = self.todos().filter(|t| t.state == state);
                rows.extend(mine.cloned().map(Row::Todo));
            }
        }
        if let Some(asks) = self.asks.got.as_ref().filter(|a| !a.asks.is_empty()) {
            rows.push(Row::Asked(Some(asks.asks.len())));
            let all = asks.asks.iter().zip(folded(&asks.asks)).enumerate();
            rows.extend(all.map(|(i, (a, folded))| Row::Ask(i, a.handle.clone(), folded)));
            if asks.truncated {
                rows.push(Row::Note(format!("The newest {}.", asks.asks.len())));
            }
        } else if self.asks.failed.is_some() && self.list.got.is_some() {
            rows.push(Row::Asked(None));
            rows.push(Row::NoAsks(true));
        }
        self.rows = rows;
    }

    /// Nothing planned and nothing asked, as far as was read.
    fn bare(&self) -> bool {
        self.list.got.is_some()
            && self.todos().next().is_none()
            && self.asks.failed.is_none()
            && self.asks.got.as_ref().is_none_or(|a| a.asks.is_empty())
    }
}

fn rows(s: &App) -> &[Row] {
    held(s).map_or(&[], |h| &h.todo.rows)
}

pub fn view(s: &App, cx: &mut Cx<App>, look: Look) -> El {
    let this = held(s).map(|h| &h.todo);
    let asked = this.is_some_and(|h| h.asks.got.as_ref().is_some_and(|a| !a.asks.is_empty()));
    let Some(this) = this.filter(|h| h.list.got.is_some() || asked) else {
        let failed = this.is_some_and(|h| h.list.failed.is_some());
        return match (parts::live(s), failed) {
            (false, _) => {
                let words = "The plan shows once you’re connected.";
                parts::page_note(cx, &look, words, None)
            }
            (_, true) => {
                let words = "Couldn’t read the checklist.";
                parts::page_note(cx, &look, words, Some("plan.retry"))
            }
            _ => parts::bones(&look, "Loading the checklist", &[]),
        };
    };
    let body = if this.bare() {
        let line = "The lead’s plan for this bot shows here once it makes one.";
        parts::empty(&look, "No plan yet", line)
    } else {
        parts::list(
            "plan.list","Checklist",look,s, rows, draw,
        )
        .on_key(delete_key)
    };
    col()
        .w_full()
        .h_full()
        .children(parts::stale(s, cx, &look))
        .child(body)
}

fn draw(s: &App, row: &Row, key: &str, look: &Look) -> El {
    match row {
        Row::Meter(n) => meter(look, *n),
        Row::Note(words) => parts::note(look, words.clone()),
        Row::NoList(true) => {
            let words = "Couldn’t read the checklist.";
            parts::trouble(look, "plan.retry", words).pt(8.0)
        }
        Row::NoAsks(true) => {
            parts::trouble(look, "plan.asks.retry", "Couldn’t read the asked work.")
        }
        Row::NoList(false) | Row::NoAsks(false) => el().h(32.0),
        Row::Group(state, n) => {
            let label = GROUPS.iter().find(|g| g.0 == *state).map_or("", |g| g.1);
            parts::group(look, label, Some(*n))
        }
        Row::Todo(one) => todo(s, look, key, one),
        Row::Done(n, open, more) => done(look, *n, *open, *more),
        Row::Asked(n) => parts::group(look, "Asked of other bots", *n),
        Row::Ask(at, handle, folded) => super::asked::row(s, look, key, *at, handle, *folded),
    }
}

/// How far along it is: a thin line and its figures.
fn meter(look: &Look, [done, doing, all]: [usize; 3]) -> El {
    let t = look.t;
    let part = |n: usize, color| {
        let share = n as f32 / all.max(1) as f32;
        el().h(4.0)
            .min_w_frac(share)
            .max_w_frac(share)
            .fill(color)
    };
    let words = format!("{done} of {all} done");
    row()
        .items_center()
        .gap(12.0)
        .pt(12.0)
        .px(8.0)
        .child(
            row()
                .role("progressbar")
                .label("Checklist progress")
                .description(words.clone())
                .grow(1.0)
                .min_w(0.0)
                .h(4.0)
                .clip_rounded(2.0)
                .fill(t.hover)
                .child(part(done, t.success))
                .child(part(doing, t.success.alpha(0.35))),
        )
        .child(
            text(words)
                .font(parts::figures(theme::xs()))
                .color(t.quiet)
                .a11y_hidden(),
        )
}

fn todo(s: &App, look: &Look, key: &str, one: &Todo) -> El {
    let t = look.t;
    let Some(bot) = s.open.clone() else {
        return el();
    };
    let (glyph, color, word) = match one.state {
        TodoState::Doing => (&icons::CIRCLE_DOT, t.accent, "Doing"),
        TodoState::Done => (&icons::CIRCLE_CHECK, t.success, "Done"),
        _ => (&icons::CIRCLE, t.faint, "To do"),
    };
    let ink = if one.state == TodoState::Done { t.quiet } else { t.text };
    let words = parts::said(s, &bot, &one.text, theme::md(), ink)
        .wrap_anywhere()
        .min_w(0.0);
    let mut main = col().grow(1.0).min_w(0.0).gap(2.0).child(words);
    let links = links(s, look, key, &bot, one);
    if !links.is_empty() {
        main = main.child(row().flex_wrap().gap(12.0).children(links));
    }
    let name = super::plain(s, &one.text);
    let (id, called) = (one.id, name.clone());
    let trash = parts::tool(
        look,
        format!("{key}/delete"),
        &icons::TRASH_2,
        format!("Delete “{name}”"),
        move |s, tx| off_one(s, id, &called, tx),
    )
    .help("Delete")
    .mt(-4.0)
    .mb(-4.0)
    .mr(-4.0)
    .group_opacity(0.0, 1.0)
    .group_focus_within(key.to_string());
    let this = one.clone();
    let mut out = parts::seat(look, key)
        .label(format!("{word}: {name}"))
        .items_start()
        .gap(8.0)
        .min_h(32.0)
        .padding(8.0)
        .child(
            row()
                .size(16.0, 20.0)
                .items_center()
                .child(icon(glyph, 16.0, color)),
        )
        .child(main)
        .child(trash)
        .on_secondary_press(move |s: &mut App, p: PointerPress, _: &mut Tx| {
            let (bot, one, name) = (bot.clone(), this.clone(), name.clone());
            s.menu = Some(Menu::at(p, name.clone(), move |_| menu(&bot, &one, &name)));
        });
    if one.link.as_ref().is_some_and(|l| l.agent.is_some() || l.pr.is_some()) {
        let (one, bot) = (one.clone(), s.open.clone());
        out = out
            .hover(t.row_hover)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                if let Some(bot) = &bot {
                    lead(s, bot, &one, tx);
                }
            });
    }
    out
}

/// A pull request's address and number.
fn pull(url: &str) -> Option<(String, u64)> {
    feed::pull_of(url).map(|(_, number)| (url.to_owned(), number))
}

/// Its agent, by its title, and its pull request.
fn links(s: &App, look: &Look, key: &str, bot: &BotId, one: &Todo) -> Vec<El> {
    let Some(link) = &one.link else {
        return Vec::new();
    };
    let t = look.t;
    let mut out = Vec::new();
    if let Some(id) = &link.agent {
        let title = parts::title(s, id, None);
        out.push(parts::chip(look, format!("{key}/agent"), bot, id, title).max_w(210.0));
    }
    if let Some((url, number)) = link.pr.as_deref().and_then(pull) {
        let bot = bot.clone();
        let open = move |s: &mut App, tx: &mut Tx| super::pull(s, &bot, &url, tx);
        out.push(parts::link(look, format!("{key}/pr"), format!("PR #{number}"), t.quiet, open));
    }
    out
}

/// What a press opens: its agent, or its pull request when it has none.
fn lead(s: &mut App, bot: &BotId, one: &Todo, tx: &mut Tx) {
    match &one.link {
        Some(link) if link.agent.is_some() => {
            let id = link.agent.clone().unwrap_or_default();
            go(s, Place::Agent(bot.clone(), id), tx);
        }
        Some(link) => {
            if let Some(url) = link.pr.clone() {
                super::pull(s, bot, &url, tx);
            }
        }
        None => {}
    }
}

fn menu(bot: &BotId, one: &Todo, name: &str) -> Vec<Item> {
    let mut out = Vec::new();
    let link = one.link.as_ref();
    if let Some(id) = link.and_then(|l| l.agent.clone()) {
        let place = Place::Agent(bot.clone(), id);
        out.push(item("Open agent", move |s, tx| go(s, place.clone(), tx)).into());
    }
    if let Some((url, number)) = link.and_then(|l| pull(l.pr.as_deref()?)) {
        let bot = bot.clone();
        let open = item(format!("Open PR #{number}"), move |s, tx| {
            super::pull(s, &bot, &url, tx);
        });
        out.push(open.into());
    }
    if !out.is_empty() {
        out.push(Item::Line);
    }
    let (id, name) = (one.id, name.to_string());
    out.push(
        item("Delete", move |s, tx| off_one(s, id, &name, tx))
            .icon(&icons::TRASH_2)
            .danger()
            .into(),
    );
    out
}

fn done(look: &Look, count: usize, open: bool, more: bool) -> El {
    let toggle = move |s: &mut App, _: &mut Tx| {
        if let Some(bot) = s.open.clone() {
            s.screens.plan.change(&bot, |h| h.todo.done = Some(!open));
        }
    };
    let (label, help) = match more {
        true => ("Clear shown", "Take only the done items shown off the list"),
        false => ("Clear", "Take the done ones off the list"),
    };
    parts::fold(look, "plan.done/fold", "Done", count, open, toggle).child(
        row().grow(1.0).justify_end().mt(-4.0).mb(-4.0).child(
            parts::small(look, "plan.clear", label, clear).help(help),
        ),
    )
}

/// Delete or Backspace on a to-do takes it off.
fn delete_key(s: &mut App, e: &KeyEvent, tx: &mut Tx) -> bool {
    if !matches!(e.key, Key::Delete | Key::Backspace) {
        return false;
    }
    let id = tx
        .focused()
        .and_then(|k| k.rsplit("plan.todo.").next()?.parse::<u64>().ok());
    let one = id.and_then(|id| held(s)?.todo.todos().find(|t| t.id == id).cloned());
    let Some(one) = one else {
        return false;
    };
    let name = super::plain(s, &one.text);
    off_one(s, one.id, &name, tx);
    true
}

fn off_one(s: &mut App, id: u64, name: &str, tx: &mut Tx) {
    off(s, vec![id], format!("Deleted “{name}”"), tx);
}

fn clear(s: &mut App, tx: &mut Tx) {
    let done = held(s).map(|h| {
        let done = h.todo.todos().filter(|t| t.state == TodoState::Done);
        done.map(|t| t.id).collect::<Vec<_>>()
    });
    let ids = done.unwrap_or_default();
    let words = match ids.len() {
        0 => return,
        1 => "Cleared 1 done item".into(),
        n => format!("Cleared {n} done items"),
    };
    off(s, ids, words, tx);
}

/// Takes them off here at once. The hub is told when Undo is gone.
fn off(s: &mut App, ids: Vec<u64>, words: String, tx: &mut Tx) {
    let Some(bot) = s.open.clone() else {
        return;
    };
    s.screens.plan.change(&bot, |h| h.todo.off.extend(&ids));
    super::ask(s, Ask::Hide(bot.clone(), ids.clone()));
    let (back, kept) = (bot.clone(), ids.clone());
    // The link asks the workspace on show. Gone from this one, its link takes them off when it is next opened.
    let home = s.workspace.clone();
    let here = move |s: &App| s.workspace == home;
    let toast = Toast::new(words, "")
        .action("Undo", move |s, _| {
            s.screens.plan.change(&back, |h| {
                kept.iter().for_each(|id| {
                    h.todo.off.remove(id);
                });
            });
            super::ask(s, Ask::Keep(back.clone(), kept.clone()));
        })
        .gone(move |s, _| {
            if here(s) {
                super::ask(s, Ask::Remove(bot.clone(), ids.clone()));
            }
        });
    s.toast = Some(toast);
    tx.animated();
}
