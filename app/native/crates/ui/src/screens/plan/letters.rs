//! What a bot's agents wrote each other, newest first: a line each, opening to its words and what became of it. And
//! one of them as a card, for an agent's own page.

use std::collections::{HashMap, HashSet};

use link::calls::plan::feed;
use link::calls::plan::letters::{NOTE, card as became, receipt, route, state};
use link::calls::plan::{Ask, Got, Letter, Letters, Outcome, Recipient, Who};
use link::model::BotId;
use rune::{Cx, El, Tx, col, el, row, text};

use super::pages::{Numbered, Older, Pages};
use super::parts::{self, Look};
use super::{held, plain};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, At, Item, Kind, Menu, item};
use crate::theme::{self, Weight, radius};

impl Numbered for Letter {
    fn number(&self) -> u64 {
        number(&self.id)
    }
}

/// "M20" is the twentieth.
fn number(id: &str) -> u64 {
    let digits = id.trim_start_matches(|c: char| !c.is_ascii_digit());
    digits.parse().unwrap_or(0)
}

#[derive(Default)]
pub struct Held {
    /// Whose are on show.
    pub of: Who,
    pages: HashMap<Who, Pages<Letter>>,
    opened: HashSet<String>,
    /// One to be brought in sight, once it is read.
    goto: Option<String>,
    rows: Vec<Row>,
}

pub enum Row {
    One(usize, String),
    End(Option<u64>, u32),
}

impl parts::Row for Row {
    fn key(&self) -> String {
        match self {
            Row::One(_, id) => format!("letters.{id}"),
            Row::End(last, again) => format!("letters.end.{last:?}.{again}"),
        }
    }
}

impl Held {
    fn page(&self) -> Option<&Pages<Letter>> {
        self.pages.get(&self.of)
    }

    /// One agent's, as far as they were read.
    pub fn with(&self, agent: &str) -> &[Letter] {
        self.pages.get(&Some(agent.into())).map_or(&[], |p| &p.all)
    }

    pub fn hear(&mut self, of: Who, before: Option<&str>, got: Got<Letters>) {
        let got = got.map(|page| {
            let last = page.messages.iter().map(Letter::number).min();
            (page.messages, page.more && last.is_some(), last)
        });
        let page = self.pages.entry(of).or_default();
        match before {
            None => page.newest(got),
            Some(id) => page.earlier(number(id), got),
        }
    }

    /// Shows one agent's, or everyone's.
    fn show(&mut self, of: Who) {
        if !self.pages.contains_key(&of) {
            let all = self.pages.get(&None).map_or(&[][..], |p| &p.all);
            let mine = |m: &&Letter| of.as_ref().is_none_or(|id| about(m, id));
            let known = all.iter().filter(mine).cloned().collect();
            self.pages.insert(of.clone(), Pages::knowing(known));
        }
        self.of = of;
    }

    /// Opens one, and has it brought in sight.
    pub fn goto(&mut self, id: Option<String>) {
        self.of = None;
        if let Some(id) = &id {
            self.opened.insert(id.clone());
        }
        self.goto = id;
    }

    pub fn lay(&mut self) {
        let Some(page) = self.page() else {
            return self.rows.clear();
        };
        let all = page.all.iter().enumerate();
        let mut rows: Vec<_> = all.map(|(i, m)| Row::One(i, m.id.clone())).collect();
        if page.read && !rows.is_empty() {
            rows.push(Row::End(page.last, page.again));
        }
        self.rows = rows;
    }

    /// For a picture.
    pub fn open_first(&mut self) {
        let first = self.page().and_then(|p| p.all.first());
        self.opened.extend(first.map(|m| m.id.clone()));
    }

    fn change_page<T>(&mut self, f: impl FnOnce(&mut Pages<Letter>) -> T) -> Option<T> {
        self.pages.get_mut(&self.of).map(f)
    }
}

fn about(m: &Letter, id: &str) -> bool {
    m.from.agent == id || m.to.iter().any(|t| t.agent == id)
}

fn this(s: &App) -> Option<&Held> {
    held(s).map(|h| &h.letters)
}

fn rows(s: &App) -> &[Row] {
    this(s).map_or(&[], |h| &h.rows)
}

fn older(s: &mut App) {
    let Some(bot) = s.open.clone() else {
        return;
    };
    let ask = |h: &mut Held| h.change_page(Pages::ask).flatten();
    if let Some(before) = s.screens.plan.letters(&bot, ask) {
        super::ask(s, Ask::LettersBefore(format!("M{before}")));
    }
}

/// Brings the one that was asked for in sight; the pages before are read until it is there.
pub fn arrive(s: &mut App, bot: &BotId, tx: &mut Tx) -> bool {
    // With something else on show the link reads no older ones.
    let on = |h: &&super::Held| h.feed.only == Some(feed::Kind::Messages);
    let Some(this) = s.screens.plan.bots.get(bot).filter(on).map(|h| &h.letters) else {
        return false;
    };
    let Some((id, page)) = this.goto.as_ref().zip(this.page()).filter(|(_, p)| p.read) else {
        return false;
    };
    let here = page.all.iter().any(|m| m.id == *id);
    let (row, more) = (format!("letters.{id}"), page.older);
    if !here && more == Older::Some {
        older(s);
    }
    if here || matches!(more, Older::None | Older::Failed) {
        s.screens.plan.letters(bot, |h| h.goto = None);
    }
    if here {
        tx.scroll_center(row);
    }
    here
}

const PICK: &str = "letters.pick";

pub fn view(s: &App, cx: &mut Cx<App>, look: Look) -> El {
    let this = this(s);
    let page = this.and_then(Held::page);
    if page.is_some_and(|p| !p.all.is_empty()) {
        return col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .child(head(s, &look))
            .child(parts::list("letters.list", "Messages between agents", look, s, rows, draw));
    }
    match page {
        Some(p) if p.read => {
            let line = "When this bot’s agents tell each other something, every message shows here with what became of it.";
            let of = this.and_then(|h| h.of.as_deref());
            let title = match of {
                Some(id) => format!("No DMs for {}", agent(s, id, None)),
                None => "No DMs yet".into(),
            };
            let all = of.map(|_| {
                let press = |s: &mut App, _: &mut Tx| pick(s, None);
                let all = kit::button(cx, "letters.all", "Show everyone’s", Kind::Secondary, press);
                all.build().mt(8.0)
            });
            parts::empty(&look, &title, line).children(all)
        }
        _ if !parts::live(s) => {
            parts::page_note(cx, &look, "DMs show once you’re connected.", None)
        }
        Some(p) if p.failed.is_some() => {
            let words = "Couldn’t read the DMs.";
            parts::page_note(cx, &look, words, Some("letters.retry"))
        }
        _ => parts::bones(&look, "Loading the DMs", &[1.0, 0.7, 0.85, 0.55]),
    }
}

/// An agent by its title; an id alone says nothing to a person.
fn agent(s: &App, id: &str, said: Option<&str>) -> String {
    let known = s.screens.plan.names.get(id).map(String::as_str);
    known.or(said).unwrap_or("An agent").to_string()
}

fn recipient(s: &App, t: &Recipient) -> String {
    agent(s, &t.agent, t.title.as_deref())
}

fn pick(s: &mut App, of: Who) {
    if let Some(bot) = s.open.clone() {
        s.screens.plan.letters(&bot, |h| h.show(of));
    }
}

/// What this is, and whose.
fn head(s: &App, look: &Look) -> El {
    let t = look.t;
    let of = this(s).and_then(|h| h.of.as_deref());
    let word = of.map_or("Any agent".into(), |id| agent(s, id, None));
    let open = s.menu.as_ref().is_some_and(|m| m.is_at(PICK));
    let picker = row()
        .key(PICK)
        .role("combobox")
        .label("Agent")
        .description(word.clone())
        .expanded(open)
        .focusable(true)
        .items_center()
        .gap(4.0)
        .h(28.0)
        .min_w(0.0)
        .max_w_frac(0.4)
        .px(8.0)
        .radius(radius::SM)
        .border(1.0, t.hairline)
        .hover(t.hover)
        .focus_ring(2.0, 0.0, t.focus)
        .on_press(|s: &mut App, _: &mut Tx| {
            s.menu = Some(Menu::new(At::UnderEnd(PICK.into()), "Agent", agents));
        })
        .child(parts::cut(word, theme::xs(), t.text).shrink())
        .child(icon(&icons::CHEVRON_DOWN, 12.0, t.faint));
    row()
        .w_full()
        .items_center()
        .gap(8.0)
        .py(4.0)
        .pl(16.0)
        .pr(16.0)
        .child(
            text("Every DM between this bot’s agents")
                .font(theme::xs())
                .color(t.quiet)
                .wrap()
                .grow(1.0)
                .min_w(0.0),
        )
        .child(picker)
}

/// Everyone who wrote or got one of those read, the newest agents first.
fn agents(s: &App) -> Vec<Item> {
    let Some(this) = this(s) else {
        return Vec::new();
    };
    let mut all: HashMap<&str, Option<&str>> = HashMap::new();
    for m in this.pages.values().flat_map(|p| &p.all) {
        let to = m.to.iter().map(|t| (&*t.agent, t.title.as_deref()));
        for (id, title) in to.chain([(&*m.from.agent, m.from.title.as_deref())]) {
            let known = all.entry(id).or_default();
            *known = known.or(title);
        }
    }
    let mut all: Vec<_> = all.into_iter().collect();
    all.sort_by_key(|(id, _)| std::cmp::Reverse(number(id)));
    let one = |label: String, of: Who| {
        let on = this.of == of;
        item(label, move |s, _| pick(s, of.clone())).checked(on).into()
    };
    let mut out = vec![one("Any agent".into(), None), Item::Line];
    out.extend(all.into_iter().map(|(id, title)| one(agent(s, id, title), Some(id.into()))));
    out
}

fn draw(s: &App, row: &Row, key: &str, look: &Look) -> El {
    let Some(this) = this(s) else {
        return el();
    };
    match row {
        Row::One(i, id) => {
            let m = this.page().and_then(|p| p.all.get(*i));
            m.map_or(el(), |m| one(s, look, key, m, this.opened.contains(id)))
        }
        Row::End(..) => {
            let older = this.page().map_or(Older::None, |p| p.older);
            parts::end(look, &older, "That’s every DM.", self::older)
        }
    }
}

fn one(s: &App, look: &Look, key: &str, m: &Letter, open: bool) -> El {
    let t = look.t;
    let who = route(m, |id, said| agent(s, id, said));
    let state = state(m, |t| recipient(s, t));
    let ink = if state.failed { t.danger } else { t.quiet };
    let small = if state.strong { theme::xs().strong() } else { theme::xs() };
    let id = m.id.clone();
    let words = plain(s, m.text.lines().next().unwrap_or_default());
    let unread = |t: &Recipient| matches!(t.outcome, Outcome::NotWoken | Outcome::Refused);
    let glyph = if m.to.iter().any(unread) { &icons::BAN } else { &icons::MESSAGE_SQUARE };
    let route = parts::route(&who, theme::sm().medium(), t.text).grow(1.0);
    let when = text(look.short(m.at.0))
        .font(parts::figures(theme::xs()))
        .color(t.faint)
        .help(look.whole(m.at.0));
    let head = parts::seat(look, key)
        .label(format!("{who}: {words}, {}, {}", state.text, look.whole(m.at.0)))
        .expanded(open)
        .items_center()
        .gap(8.0)
        .min_h(32.0)
        .py(4.0)
        .px(8.0)
        .on_press(move |s: &mut App, _: &mut Tx| {
            let bot = s.open.clone().unwrap_or_default();
            s.screens.plan.letters(&bot, |h| {
                if !h.opened.remove(&id) {
                    h.opened.insert(id.clone());
                }
            });
        })
        .child(icon(glyph, 14.0, if state.failed { t.danger } else { t.faint }))
        .child(
            // Both names have the whole first line; what became of it stands under its time.
            col()
                .grow(1.0)
                .min_w(0.0)
                .child(row().items_center().gap(8.0).child(route).child(when))
                .children((!open).then(|| {
                    let state = parts::cut(state.text, small, ink).max_w_frac(0.5).shrink();
                    let words = parts::cut(words, theme::xs(), t.quiet).grow(1.0);
                    row().items_center().gap(8.0).child(words).child(state)
                })),
        )
        .child(parts::chevron(look, open));
    let (menu_id, copy) = (m.id.clone(), m.text.clone());
    let head = head.on_secondary_press(move |s: &mut App, p: rune::PointerPress, _: &mut Tx| {
        let (id, words) = (menu_id.clone(), copy.clone());
        s.menu = Some(Menu::at(p, "Message", move |_| {
            let (id, words) = (id.clone(), words.clone());
            vec![
                item("Copy text", move |_, tx| tx.copy(words.clone())).into(),
                item("Copy id", move |_, tx| tx.copy(id.clone())).into(),
            ]
        }));
    });
    if !open {
        return head.hover(t.hover);
    }
    let bot = s.open.clone().unwrap_or_default();
    col()
        .radius(radius::SM)
        .fill(t.hover)
        .child(head)
        .child(
            col()
                .pt(4.0)
                .pb(8.0)
                .pl(30.0)
                .pr(8.0)
                .gap(8.0)
                .child(parts::said(s, &bot, &m.text, theme::md(), t.text).wrap_anywhere())
                .child(receipts(s, look, key, &bot, m)),
        )
}

/// Everyone it concerned, and what they did with it.
fn receipts(s: &App, look: &Look, key: &str, bot: &BotId, m: &Letter) -> El {
    let t = look.t;
    let line = |name: El, words: String, loud: bool, bad: bool, at: Option<i64>| {
        let style = if loud { theme::xs().medium() } else { theme::xs() };
        let ink = if bad {
            t.danger
        } else if loud {
            t.text
        } else {
            t.quiet
        };
        row()
            .role("listitem")
            .items_start()
            .gap(8.0)
            .child(row().min_w_frac(0.32).max_w_frac(0.32).child(name))
            .child(text(words).font(style).color(ink).wrap().grow(1.0).min_w(0.0))
            .children(at.map(|at| parts::clock(look, at)))
    };
    let known = |id: &str| s.screens.plan.names.contains_key(id);
    let name = |n: usize, id: &str, said: Option<&str>| match known(id) {
        true => parts::chip(look, format!("{key}/who.{n}"), bot, id, agent(s, id, said)),
        false => parts::cut(agent(s, id, said), theme::xs().medium(), t.text),
    };
    let plain_name = |words: &str| parts::cut(words, theme::xs().medium(), t.text);
    let from = name(0, &m.from.agent, m.from.title.as_deref());
    let mut all = vec![line(from, "sent it".into(), false, false, Some(m.at.0))];
    if m.note {
        all.push(line(plain_name("The bot"), NOTE.into(), false, false, None));
    }
    for (n, to) in m.to.iter().enumerate() {
        let bad = to.outcome == Outcome::Refused;
        let loud = bad || matches!(to.outcome, Outcome::NotWoken | Outcome::Woke);
        let words = plain(s, &receipt(to));
        let who = name(n + 1, &to.agent, to.title.as_deref());
        all.push(line(who, words, loud, bad, to.at.map(|at| at.0)));
    }
    let got = "got a copy the next time it started";
    all.push(line(plain_name("Lead"), got.into(), false, false, None));
    col().role("list").label("What became of it").gap(2.0).children(all)
}

/// One in an agent's transcript, from the side of `me`.
pub fn card(s: &App, look: &Look, m: &Letter, me: &str) -> El {
    let t = look.t;
    let key = format!("letter.{}", m.id);
    let bot = s.open.clone().unwrap_or_default();
    let sent = m.from.agent == me;
    let whole = s.screens.plan.cards.contains(&m.id);
    let quiet = |words: &str| text(words.to_string()).font(theme::xs()).color(t.quiet);
    let chip = |n: usize, id: &str, said: Option<&str>| {
        parts::chip(look, format!("{key}/who.{n}"), &bot, id, agent(s, id, said))
    };
    let peers: Vec<El> = match (sent, m.note) {
        (false, _) => vec![chip(0, &m.from.agent, m.from.title.as_deref())],
        (true, true) => vec![quiet("the bot")],
        (true, false) => {
            let to = m.to.iter().enumerate();
            to.map(|(n, t)| chip(n, &t.agent, t.title.as_deref())).collect()
        }
    };
    let arrow = if sent { &icons::ARROW_UP_RIGHT } else { &icons::ARROW_DOWN_LEFT };
    // Beside the first line of the names when they take more.
    let first = |el: El| row().h(18.0).items_center().child(el);
    let head = row()
        .items_start()
        .gap(8.0)
        .mb(2.0)
        .child(first(icon(arrow, 13.0, t.faint)))
        .child(first(quiet(if sent { "To" } else { "From" })))
        .child(row().flex_wrap().gap(4.0).grow(1.0).min_w(0.0).children(peers))
        .child(first(parts::clock(look, m.at.0)));
    let id = m.id.clone();
    let words = parts::said(s, &bot, &m.text, theme::md(), t.text)
        .wrap_anywhere()
        .max_lines(if whole { 0 } else { 3 });
    let words = col()
        .key(format!("{key}/words"))
        .role("button")
        .expanded(whole)
        .focusable(true)
        .radius(radius::XS)
        .focus_ring(2.0, 2.0, t.focus)
        .on_press(move |s: &mut App, _: &mut Tx| {
            let cards = &mut s.screens.plan.cards;
            if !cards.remove(&id) {
                cards.insert(id.clone());
            }
        })
        .child(words);
    // Its own page says what became of it for this agent alone.
    let mine = m.to.iter().filter(|t| sent || t.agent == me);
    let several = sent && m.to.len() > 1;
    let foot = mine.map(|to| {
        let bad = to.outcome == Outcome::Refused;
        let loud = matches!(to.outcome, Outcome::NotWoken | Outcome::Woke);
        let said = plain(s, &became(to, !sent, |at| crate::words::clock(at, look.h24)));
        let said = if several { format!("{}: {said}", recipient(s, to)) } else { said };
        let style = if loud { theme::xs().strong() } else { theme::xs() };
        let ink = if bad { t.danger } else { t.quiet };
        text(said).font(style).color(ink).wrap()
    });
    let note = "Note to the bot: its agents see it at the top of their agent list. It doesn’t restart any agent that has stopped.";
    let note = m.note.then(|| quiet(note).wrap());
    col()
        .key(key.clone())
        .role("article")
        .label(if sent { "Message sent" } else { "Message received" })
        .w_full()
        .my(8.0)
        .py(8.0)
        .px(10.0)
        .radius(radius::CARD)
        .border(1.0, t.hairline)
        .child(head)
        .child(words)
        .child(col().mt(4.0).gap(2.0).children(foot).children(note))
}
