//! Find in the open chat (⌘F): a field over the conversation's top end. The messages at hand answer on the key press,
//! the hub's answer for the whole chat takes their place. Return opens the picked one in the chat, and from there
//! Return and Shift Return step to the older and the newer one. Escape closes it, and the chat goes back to where it
//! was.

use link::calls::find::{Ask, Heard, Hit};
use link::model::{Conn, Trouble};
use rune::{
    Cx, El, GrowthSpec, Key, KeyEvent, PointerPress, Span, TextEdit, Tx, col, el, rich, row, text,
    text_input,
};

use super::filter::{self, Chip, People};
use crate::State;
use crate::icons::{self, icon};
use crate::kit::icon_button;
use crate::screens::{Screen, chat, panel};
use crate::theme::{self, Theme, Weight, radius};
use crate::{wake, words};

const FIELD: &str = "find.field";
const LIST: &str = "find.list";
/// A search the hub hasn't answered for this long says so.
const SLOW: std::time::Duration = std::time::Duration::from_millis(300);
/// This close to the end of what is read, the next page is asked for.
const NEAR: usize = 3;

#[derive(Default)]
pub struct Find {
    on: bool,
    typed: TextEdit,
    chips: Vec<Chip>,
    /// Everyone who can have written, by id and name.
    people: Vec<(String, String)>,
    /// Which question the hits answer.
    run: u64,
    hits: Vec<Hit>,
    /// Older ones than `hits` are left.
    more: bool,
    count: Option<(u64, bool)>,
    /// The hub hasn't read all of the chat yet.
    indexing: bool,
    trouble: Option<Trouble>,
    /// The hub was asked and hasn't answered; when that gets long, and that it has.
    waiting: bool,
    slow: Option<f64>,
    late: bool,
    /// `hits` are of the question before: nothing at hand answers this one.
    old: bool,
    paging: bool,
    /// The hit to open once it is here.
    then: Option<usize>,
    /// The list under the field: open while typing, closed once a hit is open in the chat.
    list: bool,
    picked: usize,
    /// The hit open in the chat.
    at: Option<usize>,
    back: Option<chat::Place>,
}

impl Find {
    fn people<'a>(&'a self, me: &'a str) -> People<'a> {
        People {
            all: &self.people,
            me,
        }
    }

    fn offers(&self, me: &str) -> Vec<Chip> {
        match self.list {
            true => filter::offers(&self.typed.text, &self.chips, &self.people(me)),
            false => Vec::new(),
        }
    }

    /// What is typed without the filter being typed.
    fn words(&self, offered: bool) -> &str {
        let all = &self.typed.text;
        let last = filter::last(all);
        match offered && last.contains(':') {
            true => &all[..all.len() - last.len()],
            false => all,
        }
    }
}

pub(super) fn open(s: &mut State, tx: &mut Tx) {
    if !s.palette.find.on {
        s.palette.find = Find {
            on: true,
            list: true,
            run: s.palette.find.run + 1,
            people: std::mem::take(&mut s.palette.find.people),
            ..Find::default()
        };
        chat::place(s, tx, |s, place| s.palette.find.back = place);
        s.send(Ask::People.into());
    }
    tx.focus_when_shown(FIELD, false);
    // Open already, its words are ready to be typed over.
    let typed = &mut s.palette.find.typed;
    (typed.anchor, typed.focus) = (0, typed.text.len());
}

/// Opens on these words.
pub fn look_for(s: &mut State, words: &str, tx: &mut Tx) {
    open(s, tx);
    s.palette.find.typed = TextEdit::new(words);
    s.palette.find.list = true;
    look(s, tx);
}

/// The chat it looked through is gone.
pub(super) fn leave(s: &mut State) {
    let find = &mut s.palette.find;
    find.on = false;
    find.run += 1;
}

fn close(s: &mut State, tx: &mut Tx) {
    let went = s.palette.find.at.is_some();
    let back = s.palette.find.back.take();
    leave(s);
    if let Some(place) = back.filter(|_| went) {
        chat::back(s, place, tx);
    }
    tx.focus(chat::composer::FIELD, false);
}

/// Looks for what is typed and picked now.
fn look(s: &mut State, tx: &mut Tx) {
    let Some(bot) = s.open.clone() else { return };
    let me = s.me.id.clone();
    let find = &mut s.palette.find;
    let words = find.words(!find.offers(&me).is_empty()).trim().to_string();
    find.run += 1;
    (find.at, find.then, find.picked) = (None, None, 0);
    (find.count, find.more, find.paging) = (None, false, false);
    (find.trouble, find.indexing) = (None, false);
    tx.scroll_to_y(LIST, 0.0);
    find.waiting = !(words.is_empty() && find.chips.is_empty());
    if !find.waiting {
        find.hits.clear();
        (find.old, find.slow, find.late) = (false, None, false);
        return;
    }
    let query = filter::query(bot, &words, &find.chips, &me);
    let hits = filter::here(&s.messages, &query);
    // Until the hub has spoken, nothing at hand is not yet nothing.
    find.old = hits.is_empty();
    if !find.old {
        find.hits = hits;
    }
    find.slow.get_or_insert(tx.clock() + SLOW.as_secs_f64());
    tx.wake_after_key(wake::FIND, SLOW);
    let run = find.run;
    s.send(
        Ask::Words {
            run,
            query,
            before: None,
        }
        .into(),
    );
}

fn page(s: &mut State) {
    let Some(bot) = s.open.clone() else { return };
    let me = &s.me.id;
    let find = &mut s.palette.find;
    let Some(last) = find.hits.last().filter(|_| find.more && !find.paging) else {
        return;
    };
    let before = Some(last.id.clone());
    find.paging = true;
    let words = find.words(!find.offers(me).is_empty());
    let query = filter::query(bot, words, &find.chips, me);
    let run = find.run;
    s.send(Ask::Words { run, query, before }.into());
}

/// What the link says.
pub(crate) fn heard(s: &mut State, heard: Heard) {
    match heard {
        Heard::People(all) => s.palette.find.people = all,
        Heard::Hits { run, page } => {
            let find = &mut s.palette.find;
            if run != find.run {
                return;
            }
            let more = std::mem::take(&mut find.paging);
            (find.waiting, find.slow, find.late) = (false, None, false);
            match page {
                Ok(page) if more => {
                    let new = page.hits.into_iter();
                    let new: Vec<_> = new
                        .filter(|h| find.hits.iter().all(|o| o.id != h.id))
                        .collect();
                    // A page with nothing new is the end, whatever it says.
                    find.more = page.more && !new.is_empty();
                    find.hits.extend(new);
                }
                Ok(page) => {
                    // What is picked or open stays so, wherever it now stands.
                    let place = |i: usize| {
                        let id = find.hits.get(i).filter(|_| !find.old).map(|h| &h.id)?;
                        page.hits.iter().position(|h| h.id == *id)
                    };
                    (find.at, find.picked) =
                        (find.at.and_then(place), place(find.picked).unwrap_or(0));
                    find.count = page.count.map(|n| (n, page.count_more));
                    (find.more, find.indexing) = (page.more, page.indexing);
                    (find.hits, find.old) = (page.hits, false);
                }
                Err(trouble) => {
                    find.trouble = Some(trouble);
                    if std::mem::take(&mut find.old) {
                        find.hits.clear();
                    }
                }
            }
            if let Some(i) = find.then.take() {
                jump(s, i);
            }
        }
        reach => super::items::reached(s, reach),
    }
}

/// Whether to draw again.
pub(super) fn tick(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    let live = matches!(s.conn, Conn::Live { .. });
    let find = &mut s.palette.find;
    // What it couldn't ask while offline.
    if find.on && live && find.trouble.as_ref().is_some_and(|t| t.code == "offline") {
        let (at, picked, list) = (find.at, find.picked, find.list);
        look(s, tx);
        let find = &mut s.palette.find;
        (find.at, find.picked, find.list) = (at, picked, list);
        return true;
    }
    let late = find.waiting && find.slow.is_some_and(|at| now >= at);
    late && !std::mem::replace(&mut find.late, true)
}

/// Opens a hit in the chat.
fn jump(s: &mut State, i: usize) {
    let find = &mut s.palette.find;
    let Some(hit) = find.hits.get(i).filter(|_| !find.old) else {
        return;
    };
    s.screens.chat.goto = Some(hit.id.clone());
    (find.at, find.picked, find.list) = (Some(i), i, false);
    if i + NEAR >= find.hits.len() {
        page(s);
    }
}

/// The next older hit, or the newer one.
fn step(s: &mut State, older: bool) {
    let find = &mut s.palette.find;
    let next = match (find.at, older) {
        (None, true) => 0,
        (Some(at), true) => at + 1,
        (at, false) => match at.and_then(|at| at.checked_sub(1)) {
            Some(at) => at,
            None => return,
        },
    };
    if find.old || next >= find.hits.len() {
        // It opens when it comes.
        if find.waiting || find.more {
            find.then = Some(next);
            page(s);
        }
        return;
    }
    jump(s, next);
}

fn add(s: &mut State, chip: Chip, rest: usize, tx: &mut Tx) {
    let find = &mut s.palette.find;
    filter::add(&mut find.chips, chip);
    find.typed = TextEdit::new(&find.typed.text[..rest]);
    find.list = true;
    tx.focus(FIELD, false);
    look(s, tx);
}

/// The filter that stands whole at the end of what is typed, and where it begins.
fn whole(s: &State) -> Option<(Chip, usize)> {
    let find = &s.palette.find;
    let last = filter::last(&find.typed.text);
    let chip = filter::chip_of(last, &find.people(&s.me.id), crate::now())?;
    Some((chip, find.typed.text.len() - last.len()))
}

fn key(s: &mut State, e: &KeyEvent, tx: &mut Tx) -> bool {
    if e.mods.alt || e.mods.cmd || e.mods.ctrl {
        return false;
    }
    let find = &mut s.palette.find;
    match &e.key {
        Key::Escape => close(s, tx),
        Key::Backspace if find.typed.text.is_empty() && !find.chips.is_empty() => {
            find.chips.pop();
            find.list = true;
            look(s, tx);
        }
        Key::Text(t) if t == " " => match whole(s) {
            Some((chip, at)) => add(s, chip, at, tx),
            None => return false,
        },
        Key::Up | Key::Down if !e.mods.shift => {
            let down = e.key == Key::Down;
            let offered = find.offers(&s.me.id).len();
            let rows = if offered > 0 {
                offered
            } else {
                find.hits.len()
            };
            if !find.list || rows == 0 {
                step(s, down);
                return true;
            }
            let to = if down {
                find.picked + 1
            } else {
                find.picked.saturating_sub(1)
            };
            find.picked = to.min(rows - 1);
            tx.scroll_into_view(row_key(find.picked));
            if offered == 0 && find.picked + NEAR >= rows {
                page(s);
            }
        }
        Key::Enter => enter(s, e.mods.shift, tx),
        _ => return false,
    }
    true
}

fn enter(s: &mut State, back: bool, tx: &mut Tx) {
    let find = &s.palette.find;
    let mut offered = find.offers(&s.me.id);
    if !offered.is_empty() {
        let rest = find.words(true).len();
        let chip = offered.swap_remove(find.picked.min(offered.len() - 1));
        return add(s, chip, rest, tx);
    }
    if let Some((chip, at)) = whole(s) {
        return add(s, chip, at, tx);
    }
    match find.list && !find.old && !find.hits.is_empty() {
        true => jump(s, find.picked),
        false => step(s, !back),
    }
}

fn row_key(i: usize) -> String {
    format!("find.{i}")
}

/// The field at the chat's top, while something is looked for there.
pub fn field(s: &State, cx: &mut Cx<State>) -> Option<El> {
    let find = &s.palette.find;
    if !find.on || s.screen != Screen::Chat {
        return None;
    }
    let t = theme::of(cx);
    let side = s.shell.room();
    let pane = cx.window_size().0 - side - panel::width(s, cx);
    let wide = (pane - 24.0 - 220.0).clamp(260.0, 420.0).min(pane - 24.0);
    let offered = find.offers(&s.me.id);
    let list = find.list.then(|| list(s, cx, t, &offered)).flatten();
    let still = cx.is_reduced_motion();
    Some(
        col()
            .key("find")
            .role("search")
            .label("Search this chat")
            .pin(None, Some(8.0), Some(12.0), None)
            .w(wide)
            .gap(6.0)
            .transition(theme::pop(still))
            .child(capsule(s, cx, t, list.is_some(), &offered))
            .children(list),
    )
}

fn capsule(s: &State, cx: &mut Cx<State>, t: &'static Theme, open: bool, offered: &[Chip]) -> El {
    let find = &s.palette.find;
    let mut input = text_input(&find.typed, theme::md())
        .key(FIELD)
        .label("Search this chat")
        .placeholder(if find.chips.is_empty() { "Search" } else { "" }, t.faint)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(|s: &mut State| &mut s.palette.find.typed)
        .on_input_change(|s: &mut State, tx: &mut Tx| {
            s.palette.find.list = true;
            look(s, tx);
        })
        .on_input_key(key)
        .on_focus_change(|s: &mut State, on: bool, _: &mut Tx| s.palette.find.list |= on)
        .controls(LIST)
        .expanded(open)
        .grow(1.0)
        .min_w(40.0);
    let rows = if offered.is_empty() {
        find.hits.len()
    } else {
        offered.len()
    };
    if open && find.picked < rows {
        input = input.active_descendant(row_key(find.picked));
    }
    let chips = find.chips.iter().map(|c| chip(cx, t, c));
    let chips: Vec<El> = chips.collect();
    let count = match find.count {
        Some((n, more)) => Some(filter::count(n, more, find.at)),
        None if find.late => Some("Searching…".into()),
        None => None,
    };
    let count = count.map(|says| {
        text(says)
            .font(theme::xs().features("'tnum' 1"))
            .color(t.quiet)
            .nowrap()
            .px(4.0)
            .role("status")
    });
    let newer = find.at.is_none_or(|at| at == 0);
    let older = find.old
        || find.hits.is_empty()
        || (find.at.is_some_and(|at| at + 1 >= find.hits.len()) && !find.more);
    let button = |key: &str, glyph, says: &str, off: bool, press: fn(&mut State, &mut Tx)| {
        let el = icon_button(cx, key, glyph, says, 24.0, press).preserve_focus_on_press(true);
        if off {
            el.disabled(true).opacity(0.4)
        } else {
            el.help(says.to_string())
        }
    };
    let steps = row().shrink_by(0.0).items_center().children([
        button(
            "find.newer",
            &icons::CHEVRON_UP,
            "Newer result",
            newer,
            |s, _| step(s, false),
        ),
        button(
            "find.older",
            &icons::CHEVRON_DOWN,
            "Older result",
            older,
            |s, _| step(s, true),
        ),
        button("find.close", &icons::X, "Close search", false, close),
    ]);
    t.glass_lift(
        row()
            .key("find.bar")
            .h(32.0)
            .pl(10.0)
            .pr(4.0)
            .gap(4.0)
            .items_center()
            .radius(radius::PILL)
            .fill(t.raised)
            .border(1.0, t.glass_edge_open)
            .hit(),
    )
    .child(icon(&icons::SEARCH, 14.0, t.faint).key("find.sign"))
    .children(chips)
    .child(input)
    .children(count)
    .child(steps)
}

fn chip(cx: &Cx<State>, t: &'static Theme, chip: &Chip) -> El {
    let label = chip.label();
    let gone = chip.clone();
    let cross = row()
        .key(format!("find.chip.{label}"))
        .center()
        .size(18.0, 18.0)
        .radius(radius::PILL)
        .hover_group()
        .hover_fill(t.hover)
        .role("button")
        .focusable(true)
        .label(format!("Remove {label}"))
        .preserve_focus_on_press(true)
        .on_press(move |s: &mut State, tx: &mut Tx| {
            s.palette.find.chips.retain(|c| *c != gone);
            s.palette.find.list = true;
            tx.focus(FIELD, false);
            look(s, tx);
        })
        .child(icon(&icons::X, 11.0, t.faint).group_color(t.text));
    row()
        .key(format!("chip.{label}"))
        .shrink_by(0.0)
        .h(22.0)
        .pl(8.0)
        .pr(2.0)
        .gap(2.0)
        .items_center()
        .radius(radius::PILL)
        .fill(t.selected)
        .transition(theme::pop(cx.is_reduced_motion()))
        .child(
            text(label)
                .font(theme::xs().medium())
                .color(t.text)
                .nowrap(),
        )
        .child(cross)
}

/// The filters to pick, or what was found, and what is to say about it.
fn list(s: &State, cx: &mut Cx<State>, t: &'static Theme, offered: &[Chip]) -> Option<El> {
    let find = &s.palette.find;
    let note = offered.is_empty().then(|| note(s)).flatten();
    let bare = offered.is_empty() && find.hits.is_empty();
    if bare && note.is_none() {
        return None;
    }
    let (now, h24) = (
        s.shell.now.unwrap_or_else(|| cx.unix_ms()),
        cx.uses_24_hour_time(),
    );
    let mut rows = col()
        .key(LIST)
        .role("listbox")
        .label(if offered.is_empty() {
            "Results"
        } else {
            "Filters"
        })
        .w_full()
        .max_h((cx.window_size().1 * 0.6).min(380.0))
        .padding(4.0)
        .scroll(rune::ScrollSpec::default())
        .on_far_from_bottom_under(120.0, "find.results", |s: &mut State, far: bool| {
            if !far {
                page(s);
            }
        });
    if offered.is_empty() {
        let says = find
            .hits
            .iter()
            .map(|h| (&h.id, h.at, &h.text, &h.marks, who(s, h)));
        let looks = (find.picked, find.old, t.dark, h24, now / 60_000);
        let version = (says.collect::<Vec<_>>(), looks);
        // Only those in sight are built.
        let build = move |s: &State, i: usize| match s.palette.find.hits.get(i) {
            Some(h) => result(s, t, h, i, now, h24),
            None => el(),
        };
        let mut hits = col()
            .key("find.rows")
            .w_full()
            .growth(GrowthSpec::default())
            .virtual_rows(find.hits.len(), 48.0, |_, i| row_key(i).into(), build)
            .virtual_rows_version(version);
        if find.old {
            hits = hits.opacity(0.5);
        }
        rows = rows.child(hits);
    } else {
        rows = rows.children(offered.iter().enumerate().map(|(i, chip)| {
            let says = text(chip.label()).font(theme::md()).color(t.text);
            line(t, i, i == find.picked, chip.label(), move |s, tx| {
                s.palette.find.picked = i;
                enter(s, false, tx);
            })
            .child(says)
        }));
    }
    let card = col()
        .key("find.results")
        .w_full()
        .radius(radius::ROW)
        .fill(t.raised)
        .border(1.0, t.glass_edge)
        .hit()
        .children((!bare).then_some(rows))
        .children(note.map(|says| {
            let words = text(says).font(theme::xs()).color(t.quiet).wrap();
            let line = if bare { 0.0 } else { 1.0 };
            col()
                .w_full()
                .px(14.0)
                .py(8.0)
                .border_sides([line, 0.0, 0.0, 0.0], t.hairline)
                .child(words)
        }));
    Some(
        t.glass_lift(card)
            .transition(theme::pop(cx.is_reduced_motion())),
    )
}

/// Why this may not be everything.
fn note(s: &State) -> Option<String> {
    let find = &s.palette.find;
    if let Some(trouble) = &find.trouble {
        if trouble.code == "offline" {
            return Some("You’re offline: only the messages on this computer are searched.".into());
        }
        let fix = trouble.fix.as_deref().unwrap_or_default();
        return Some(format!(
            "The whole chat couldn’t be searched. {} {fix}",
            trouble.message
        ));
    }
    let says = "Older messages are still being read in. More may turn up in a moment.";
    find.indexing.then(|| says.into())
}

/// A row of the list, its content left to add.
fn line(
    t: &Theme,
    i: usize,
    picked: bool,
    says: String,
    press: impl Fn(&mut State, &mut Tx) + 'static,
) -> El {
    let out = col()
        .key(row_key(i))
        .role("option")
        .a11y_selected(picked)
        .label(says)
        .w_full()
        .px(10.0)
        .py(6.0)
        .gap(1.0)
        .radius(radius::SM)
        .tab_index(-1)
        .preserve_focus_on_press(true)
        .on_pointer_move(move |s: &mut State, _: PointerPress| {
            if s.palette.find.picked != i {
                s.palette.find.picked = i;
            }
        })
        .on_press(press);
    if picked { out.fill(t.selected) } else { out }
}

fn result(s: &State, t: &'static Theme, h: &Hit, i: usize, now: i64, h24: bool) -> El {
    let find = &s.palette.find;
    let who = who(s, h);
    let head = row()
        .w_full()
        .gap(8.0)
        .items_baseline()
        .justify_between()
        .child(
            text(who.clone())
                .font(theme::xs().strong())
                .color(t.text)
                .truncate()
                .min_w(0.0),
        )
        .child(
            text(words::when(h.at, now, h24))
                .font(theme::xs().features("'tnum' 1"))
                .color(t.faint)
                .nowrap(),
        );
    let (words, marks) = filter::in_sight(h);
    let marks = marks.into_iter().map(|(from, to)| {
        Span::new(from, to)
            .weight(600.0)
            .color(t.text)
            .bg(t.text.alpha(0.1), 1.0)
    });
    let words = rich(words, marks.collect::<Vec<_>>())
        .font(theme::md())
        .color(t.quiet)
        .span_radius(radius::XS)
        .truncate()
        .min_w(0.0);
    line(
        t,
        i,
        i == find.picked && !find.old,
        format!("{who}: {}", h.text),
        move |s, _| jump(s, i),
    )
    .child(head)
    .child(words)
}

fn who(s: &State, h: &Hit) -> String {
    match h.author.as_str() {
        "lead" => {
            let bot = s.bots.iter().find(|b| Some(&b.id) == s.open.as_ref());
            bot.map_or("The bot", |b| &b.title).into()
        }
        "human" => match &h.person {
            Some((id, name)) if *id != s.me.id => {
                let now = s.palette.find.people.iter().find(|(p, _)| p == id);
                now.map_or(name, |(_, name)| name).clone()
            }
            _ => "You".into(),
        },
        "agent" => h.by.clone().unwrap_or_else(|| "An agent".into()),
        _ => "fleetd".into(),
    }
}
