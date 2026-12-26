//! What the plan's and the history's lists are made of: their rows' words with what they name in them, a group's
//! label, a fold, a line in place of rows.

use std::hash::Hash;

use link::calls::plan::refs::{self, Kind as Of, Part};
use link::model::{BotId, Conn};
use rune::{
    Align, Color, Cx, El, GrowthSpec, Icon, Link, LinkPaint, PointerPress, ScrollSpec, Span, TextEdit, TextStyle, Tx,
    col, el, memo, rich, row, text, text_input,
};

use super::pages::Older;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Button, Item, Kind, Menu, dot, item};
use crate::screens::{Place, go, trouble};
use crate::theme::{self, TRAVEL, Theme, Weight, radius};
use crate::words;

/// All that a row is drawn with beside its own: rows are drawn without a `Cx`.
#[derive(Clone, Copy)]
pub struct Look {
    pub t: &'static Theme,
    pub still: bool,
    pub now: i64,
    pub h24: bool,
}

impl Look {
    pub fn of(s: &App, cx: &mut Cx<App>) -> Look {
        let now = s.shell.now.unwrap_or_else(|| cx.unix_ms());
        if s.shell.now.is_none() {
            // "Yesterday" has to be said anew.
            cx.wake_at_unix(words::midnight(now));
        }
        Look {
            t: theme::of(cx),
            still: cx.is_reduced_motion(),
            now,
            h24: cx.uses_24_hour_time(),
        }
    }

    pub fn env(&self) -> impl Hash + use<> {
        (self.t.dark, self.still, self.h24, words::day(self.now))
    }

    pub fn short(&self, at: i64) -> String {
        words::short(at, self.now, self.h24)
    }

    /// The day and the clock, in full.
    pub fn whole(&self, at: i64) -> String {
        words::day_line(at, self.now, self.h24)
    }
}

/// Figures that stand under each other.
pub fn figures(style: TextStyle) -> TextStyle {
    style.features("'tnum' 1")
}

pub fn live(s: &App) -> bool {
    matches!(s.conn, Conn::Live { .. })
}

/// What a list is made of.
pub trait Row {
    fn key(&self) -> String;
    /// It holds a field, which changes without the rest: drawn anew each time.
    fn typed(&self) -> bool {
        false
    }
}

/// One list that scrolls, as long as it likes: only the rows in sight are built. The arrows go through its rows, Tab
/// into what one holds.
pub fn list<R: Row + 'static>(
    key: &str,
    label: &str,
    look: Look,
    s: &App,
    rows: fn(&App) -> &[R],
    draw: impl Fn(&App, &R, &str, &Look) -> El + 'static,
) -> El {
    let version = s.screens.plan.version;
    let named = move |s: &App, i: usize| rows(s).get(i).map_or(String::new(), Row::key);
    let rows = col()
        .key(format!("{key}.rows"))
        .w_full()
        .role("list")
        .label(label)
        .focus_group()
        .focus_group_memory(true)
        .growth(GrowthSpec::default())
        .virtual_rows(
            rows(s).len(),
            36.0,
            move |s: &App, i| named(s, i).into(),
            move |s: &App, i| {
                let Some(one) = rows(s).get(i) else {
                    return el();
                };
                let key = one.key();
                if one.typed() {
                    return draw(s, one, &key, &look).key(key).w_full();
                }
                memo(key.clone(), (version, look.env()), || {
                    draw(s, one, &key, &look).w_full()
                })
            },
        )
        .virtual_rows_version(version)
        .virtual_overscan(1.0, 0.5);
    col()
        .key(key.to_string())
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .px(8.0)
        .pb(16.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(rows)
}

/// A row that can be gone to with the arrows, and pressed when it does something.
pub fn seat(look: &Look, key: &str) -> El {
    row()
        .key(key.to_string())
        .role("listitem")
        .focusable(true)
        .hover_group()
        .w_full()
        .radius(radius::SM)
        .focus_ring(2.0, -2.0, look.t.focus)
}

/// Keeps the words beside an id off its fill, which reaches past its letters. Not a thin space: the app's own type has
/// none, so a box would stand there until the system's fonts are read.
const AIR: char = '\u{a0}';

/// `words` with each id in them as the name of what it is, opening it.
pub fn said(s: &App, bot: &BotId, words: &str, style: TextStyle, color: Color) -> El {
    let parts = refs::split(words);
    if let [] | [Part::Words(_)] = &parts[..] {
        let plain = match parts.into_iter().next() {
            Some(Part::Words(words)) => words.into_owned(),
            _ => String::new(),
        };
        return text(plain).font(style).color(color);
    }
    let mut all = String::with_capacity(words.len() + 32);
    let (mut spans, mut links, mut after) = (Vec::new(), Vec::new(), None);
    for part in parts {
        let (of, id) = match part {
            Part::Words(words) => {
                if words.starts_with(' ') && after == Some(all.len()) {
                    all.push(AIR);
                }
                all.push_str(&words);
                continue;
            }
            Part::Id(of, id) => (of, id),
        };
        let (name, opens) = named(s, bot, of, id);
        let chip = name.is_some() || opens;
        // After the space it follows, so where a line starts with it, its fill starts at the edge.
        if chip && all.ends_with(' ') {
            all.push(AIR);
        }
        let start = all.len();
        all.push_str(name.as_deref().unwrap_or(id));
        let mut link = Link::new(start..all.len(), id).help(format!("{} {id}", of.noun()));
        if chip {
            after = Some(all.len());
            spans.push(
                Span::new(start, all.len())
                    .weight(500.0)
                    .bg(color.alpha(0.07), 3.0),
            );
            link = link.hover(LinkPaint::new().bg(color.alpha(0.13)));
        }
        links.push(link);
    }
    let (open, menu) = (bot.clone(), bot.clone());
    let mut out = rich(all, spans)
        .font(style)
        .color(color)
        .span_radius(radius::XS);
    for link in links {
        out = out.link(link);
    }
    out.on_link(move |s: &mut App, id: &str, tx: &mut Tx| lead(s, &open, id, tx))
        .on_link_secondary(move |s: &mut App, id: &str, p: PointerPress, _: &mut Tx| {
            let (bot, id) = (menu.clone(), id.to_string());
            s.menu = Some(Menu::at(p, id.clone(), move |s| ref_menu(s, &bot, &id)));
        })
}

/// What an id is called, and whether there is something to open for it.
fn named(s: &App, bot: &BotId, of: Of, id: &str) -> (Option<String>, bool) {
    let plan = &s.screens.plan;
    match of {
        Of::Agent | Of::Order => {
            let name = plan.names.get(id).cloned();
            let opens = name.is_some();
            (name, opens)
        }
        // "D1" is as often somebody else's: it is ours once the bot is found to have it.
        Of::Decision => (None, plan.decision(bot, id)),
        _ => (None, false),
    }
}

/// Words that open something, underlined under the pointer.
pub fn link(
    look: &Look,
    key: String,
    words: impl Into<String>,
    color: Color,
    press: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let words = words.into();
    let all = Link::new(0..words.len(), key.clone()).hover(LinkPaint::new().underline(color));
    rich(words.clone(), Vec::new())
        .key(key)
        .font(theme::xs())
        .color(color)
        .truncate()
        .min_w(0.0)
        .shrink()
        .help_when_truncated(words)
        .radius(radius::XS)
        .focus_ring(2.0, 2.0, look.t.focus)
        .link(all)
        .on_link(move |s: &mut App, _: &str, tx: &mut Tx| press(s, tx))
}

/// An agent by its title, opening it.
pub fn chip(look: &Look, key: String, bot: &BotId, id: &str, name: String) -> El {
    let t = look.t;
    let (open, menu, other) = (bot.clone(), bot.clone(), id.to_string());
    let id = id.to_string();
    row()
        .key(key)
        .role("link")
        .label(name.clone())
        .help(format!("{} {id}", Of::Agent.noun()))
        .focusable(true)
        .focus_group_item(false)
        .min_w(0.0)
        .shrink()
        .px(3.0)
        .radius(radius::XS)
        .fill(t.text.alpha(0.07))
        .hover(t.text.alpha(0.13))
        .focus_ring(2.0, 1.0, t.focus)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            go(s, Place::Agent(open.clone(), id.clone()), tx);
        })
        .on_secondary_press(move |s: &mut App, p: PointerPress, _: &mut Tx| {
            let (bot, id) = (menu.clone(), other.clone());
            s.menu = Some(Menu::at(p, id.clone(), move |s| ref_menu(s, &bot, &id)));
        })
        .child(
            text(name)
                .font(theme::xs().medium())
                .color(t.text)
                .truncate()
                .min_w(0.0),
        )
}

/// An agent's title, or as much as is known of it.
pub fn title(s: &App, id: &str, said: Option<&str>) -> String {
    let known = s.screens.plan.names.get(id).map(String::as_str);
    known.or(said).unwrap_or(id).to_string()
}

fn lead(s: &mut App, bot: &BotId, id: &str, tx: &mut Tx) {
    let Some(Part::Id(of, _)) = refs::split(id).pop() else {
        return;
    };
    if !named(s, bot, of, id).1 {
        return;
    }
    match of {
        Of::Agent => go(s, Place::Agent(bot.clone(), id.into()), tx),
        Of::Order => go(s, Place::Order(bot.clone(), id.into()), tx),
        Of::Decision => super::show_decision(s, bot, id, tx),
        _ => {}
    }
}

fn ref_menu(s: &App, bot: &BotId, id: &str) -> Vec<Item> {
    let mut out = Vec::new();
    if let Some(Part::Id(of, _)) = refs::split(id).pop()
        && named(s, bot, of, id).1
    {
        let (bot, id) = (bot.clone(), id.to_string());
        out.push(item("Open", move |s, tx| lead(s, &bot, &id, tx)).into());
        out.push(Item::Line);
    }
    let id = id.to_string();
    out.push(item("Copy id", move |_, tx| tx.copy(id.clone())).into());
    out
}

/// A group's label: its words, how many, and what stands at its end.
pub fn group(look: &Look, label: &str, count: Option<usize>) -> El {
    let t = look.t;
    let words = row().items_center().gap(8.0).min_w(0.0);
    heading().child(counted(t, words, label, count))
}

fn heading() -> El {
    row().items_center().gap(8.0).h(44.0).pt(12.0).pb(4.0).px(8.0)
}

fn counted(t: &'static Theme, el: El, label: &str, count: Option<usize>) -> El {
    let mut style = theme::md().strong().lh(18.0);
    style.tracking = -0.14;
    let count = count.map(|n| {
        text(n.to_string())
            .font(figures(theme::xs()))
            .color(t.faint)
    });
    el.child(text(label.to_string()).font(style).color(t.text).truncate())
        .children(count)
}

/// A label that folds what is under it.
pub fn fold(
    look: &Look,
    key: &str,
    label: &str,
    count: usize,
    open: bool,
    press: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let t = look.t;
    let button = row()
        .key(key.to_string())
        .role("button")
        .label(format!("{label}, {count}"))
        .expanded(open)
        .focusable(true)
        .items_center()
        .gap(8.0)
        .min_w(0.0)
        .radius(radius::SM)
        .focus_ring(2.0, 2.0, t.focus)
        .on_press(press);
    heading().child(counted(t, button, label, Some(count)).child(chevron(look, open)))
}

pub fn chevron(look: &Look, open: bool) -> El {
    let turn = if open { std::f32::consts::FRAC_PI_2 } else { 0.0 };
    icon(&icons::CHEVRON_RIGHT, 12.0, look.t.faint)
        .icon_rotation(turn)
        .motion(TRAVEL)
}

/// A day over what came in it.
pub fn day(look: &Look, at: i64) -> El {
    row().role("heading").pt(12.0).pb(4.0).px(8.0).child(
        text(words::day_word(at, look.now))
            .font(theme::xs().strong())
            .color(look.t.quiet),
    )
}

/// When, at a row's end.
pub fn clock(look: &Look, at: i64) -> El {
    text(words::clock(at, look.h24))
        .font(figures(theme::xs()))
        .color(look.t.faint)
        .help(look.whole(at))
}

/// A line of quiet words that is cut.
pub fn cut(words: impl Into<String>, style: TextStyle, color: Color) -> El {
    let words = words.into();
    text(words.clone())
        .font(style)
        .color(color)
        .truncate()
        .min_w(0.0)
        .help_when_truncated(words)
}

/// "Fix the login → Test the login": each name keeps its beginning where there is no room for all.
pub fn route(words: &str, style: TextStyle, color: Color) -> El {
    // "the bot" cut in half says less than the letter it saves.
    let name = |words: &str| match words.chars().count() {
        ..=10 => text(words.to_string()).font(style).color(color),
        _ => cut(words, style, color).shrink(),
    };
    let mut out = row().gap(4.0).min_w(0.0);
    let mut rest = words;
    while let Some((at, arrow)) = rest.char_indices().find(|(_, c)| matches!(c, '→' | '↔')) {
        out = out
            .child(name(rest[..at].trim_end()))
            .child(text(arrow.to_string()).font(style).color(color));
        rest = rest[at + arrow.len_utf8()..].trim_start();
    }
    out.child(name(rest))
}

/// A row's own verb, in the words' own size.
pub fn act(
    look: &Look,
    key: String,
    label: &str,
    press: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let t = look.t;
    row()
        .key(key)
        .role("button")
        .label(label)
        .focusable(true)
        .focus_group_item(false)
        .px(4.0)
        .radius(radius::XS)
        .hover(t.hover)
        .focus_ring(2.0, 0.0, t.focus)
        .on_press(press)
        .child(text(label.to_string()).font(theme::xs()).color(t.link))
}

/// The last row of a list that has older ones to read: seeing it reads them.
pub fn end(look: &Look, older: &Older, all: &str, load: fn(&mut App)) -> El {
    let words = match older {
        Older::Failed => "Couldn’t load the older ones.",
        Older::None => all,
        _ => "Loading older ones…",
    };
    let line = row()
        .role("status")
        .center()
        .gap(8.0)
        .min_h(28.0)
        .pt(12.0)
        .child(text(words.to_string()).font(theme::xs()).color(look.t.quiet));
    match older {
        Older::Some => line.on_mount(move |s: &mut App, _: &mut Tx| load(s)),
        Older::Failed => {
            line.child(small(look, "history.older", "Retry", move |s, _| load(s)))
        }
        _ => line,
    }
}

/// The style of what is typed in, here and in the search.
pub fn typing(look: &Look, edit: &TextEdit, key: &str, label: &str) -> El {
    let t = look.t;
    text_input(edit, theme::md())
        .key(key.to_string())
        .label(label)
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .w_full()
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .focus_ring(3.0, 0.0, t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .focus_ring_always()
}

/// One quiet line where rows would be.
pub fn note(look: &Look, words: impl Into<String>) -> El {
    row().pt(12.0).px(8.0).child(
        text(words.into())
            .font(theme::sm().lh(20.0))
            .color(look.t.quiet)
            .wrap(),
    )
}

/// What couldn't be read, and the way to read it again.
pub fn trouble(look: &Look, key: &str, words: &str) -> El {
    row()
        .role("alert")
        .items_center()
        .gap(8.0)
        .min_h(32.0)
        .px(8.0)
        .child(
            text(words.to_string())
                .font(theme::sm())
                .color(look.t.quiet),
        )
        .child(small(look, key, "Retry", again))
}

/// Reads again what failed, of the bot on show.
pub fn again(s: &mut App, _: &mut Tx) {
    if let Some(bot) = s.open.clone() {
        super::ask(s, link::calls::plan::Ask::Again(bot));
    }
}

/// A row's own small button.
pub fn small(
    look: &Look,
    key: &str,
    label: &str,
    press: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    Button::new(look.t, look.still, key, label, Kind::Quiet, press)
        .build()
        .focus_group_item(false)
}

/// A row's own button that is only an icon.
pub fn tool(
    look: &Look,
    key: String,
    glyph: &'static Icon,
    label: String,
    press: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let t = look.t;
    row()
        .key(key)
        .role("button")
        .label(label)
        .focusable(true)
        .focus_group_item(false)
        .center()
        .size(28.0, 28.0)
        .radius(radius::SM)
        .hover(t.hover)
        .press(t.selected)
        .focus_ring(2.0, 0.0, t.focus)
        .on_press(press)
        .child(icon(glyph, 14.0, t.quiet))
}

/// In place of the whole tab.
pub fn empty(look: &Look, title: &str, line: &str) -> El {
    let t = look.t;
    let line = (!line.is_empty()).then(|| {
        text(line.to_string())
            .font(theme::md())
            .color(t.quiet)
            .align(Align::Center)
            .wrap()
    });
    col()
        .w_full()
        .grow(1.0)
        .center()
        .gap(4.0)
        .px(24.0)
        .pb(32.0)
        .child(
            text(title.to_string())
                .font(theme::md().strong())
                .color(t.text)
                .align(Align::Center)
                .wrap(),
        )
        .children(line)
}

/// One line in place of the whole tab, and a button.
pub fn page_note(cx: &Cx<App>, look: &Look, words: &str, retry: Option<&str>) -> El {
    let button =
        retry.map(|key| kit::button(cx, key, "Retry", Kind::Secondary, again).build());
    row()
        .w_full()
        .role(if retry.is_some() { "alert" } else { "status" })
        .items_center()
        .gap(8.0)
        .padding(16.0)
        .child(
            text(words.to_string())
                .font(theme::md())
                .color(look.t.quiet)
                .wrap(),
        )
        .children(button)
}

/// Over what was read before, while nothing new can come.
pub fn stale(s: &App, cx: &Cx<App>, look: &Look) -> Option<El> {
    trouble::lost(s, cx).then(|| {
        row()
            .key("plan.stale")
            .role("status")
            .items_center()
            .gap(8.0)
            .px(16.0)
            .pt(8.0)
            .child(dot(look.t.warning, 6.0))
            .child(
                text("Not live: reconnecting")
                    .font(theme::xs())
                    .color(look.t.text),
            )
    })
}

/// Lines to come, as wide as `widths` says of the whole.
pub fn bones(look: &Look, label: &str, widths: &[f32]) -> El {
    let one = |w: &f32| {
        el().h(12.0)
            .min_w_frac(*w)
            .max_w_frac(*w)
            .radius(radius::XS)
            .fill(look.t.selected)
    };
    col()
        .w_full()
        .role("status")
        .label(label)
        .gap(12.0)
        .padding(16.0)
        .children(widths.iter().map(one))
}
