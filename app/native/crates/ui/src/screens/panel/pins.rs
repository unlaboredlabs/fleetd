//! The messages pinned in a bot's chat, the same for everyone in it: the panel's Pinned tab, the capsule under the
//! chat's own, and what a bubble's menu sets.

use std::rc::Rc;

use link::calls::agents::{Ask, Pin};
use link::calls::plan::refs;
use link::conn::CallError;
use link::model::{BotId, Conn};
use link::shapes::Who;
use rune::{Cx, El, Key, KeyEvent, ScrollSpec, Tx, col, el, memo, row, text};

use super::{Tab, frame, look::Look, page};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Kind, Toast, empty};
use crate::screens::{chat, plan};
use crate::theme::{self, QUICK, Weight, radius};
use crate::words;

/// What is known of the pins of the bot on show.
#[derive(Default)]
pub struct Pins {
    of: Option<(BotId, Rc<[Pin]>)>,
    /// They couldn't be read.
    failed: bool,
}

/// Whether this hub keeps pins.
pub fn has(s: &App) -> bool {
    s.features.iter().any(|f| f == "chat_find_pins")
}

/// Whether anything is.
pub(super) fn any(s: &App, bot: &BotId) -> bool {
    of(s, bot).is_some_and(|pins| !pins.is_empty())
}

fn of<'a>(s: &'a App, bot: &BotId) -> Option<&'a Rc<[Pin]>> {
    let (of, pins) = s.screens.panel.pins.of.as_ref()?;
    (of == bot && has(s)).then_some(pins)
}

/// Whether a message is pinned; `None` where that isn't known yet, or the hub keeps no pins.
pub fn is(s: &App, bot: &BotId, message: &str) -> Option<bool> {
    Some(of(s, bot)?.iter().any(|p| p.message == message))
}

/// Pins a message for everyone in the chat, or takes its pin off. It shows as the hub has it.
pub fn set(s: &App, bot: &BotId, message: &str, pinned: bool) {
    let (bot, message) = (bot.clone(), message.into());
    s.send(Ask::Pin { bot, message, pinned }.into());
}

pub fn heard(s: &mut App, bot: BotId, got: Result<Vec<Pin>, CallError>) {
    let mine = &mut s.screens.panel.pins;
    mine.failed = got.is_err();
    let Ok(pins) = got else { return };
    let ids = pins.iter().flat_map(|p| refs::asks(&p.text));
    let ids: Vec<String> = ids.map(String::from).collect();
    mine.of = Some((bot, pins.into()));
    let ids: Vec<String> = ids.into_iter().filter(|id| super::name(s, id).is_none()).collect();
    if !ids.is_empty() && s.features.iter().any(|f| f == "names") {
        plan::names(s, ids);
    }
}

pub fn not_set(s: &mut App, pinned: bool, why: CallError) {
    let title = if pinned { "Couldn’t pin the message" } else { "Couldn’t unpin the message" };
    let more = [Some(why.message), why.fix].into_iter().flatten().collect::<Vec<_>>().join(" ");
    s.toast = Some(Toast::new(title, more).bad());
}

/// How a pinned message begins, with names where it has ids.
fn begins(s: &App, pin: &Pin) -> String {
    match refs::named(&pin.text, |id| super::name(s, id)) {
        words if words.trim().is_empty() => "Pinned message".into(),
        words => words,
    }
}

fn who(s: &App, bot: &BotId, pin: &Pin) -> String {
    match (&pin.author, &pin.person) {
        (Who::Lead, _) => s.bots.iter().find(|b| b.id == *bot).map_or("The bot".into(), |b| b.title.clone()),
        (Who::Human, Some(p)) if p.id != s.me.id => p.name.clone(),
        (Who::Human, _) => "You".into(),
        (Who::Agent, _) => pin.by.clone().unwrap_or_else(|| "An agent".into()),
        _ => "fleetd".into(),
    }
}

/// The panel's Pinned tab.
pub fn tab(s: &App, cx: &mut Cx<App>, look: Look) -> El {
    let Some(bot) = &s.open else { return el() };
    let page = col().w_full().h_full();
    let live = matches!(s.conn, Conn::Live { .. });
    if live && !has(s) {
        let line = "This workspace’s hub is too old to pin messages. Update it, and they show here.";
        return page.child(empty(cx, "No pinned messages", line, Vec::new()));
    }
    let Some(pins) = s.screens.panel.pins.of.as_ref().filter(|(of, _)| of == bot).map(|(_, pins)| pins) else {
        if s.screens.panel.pins.failed && live {
            let again = kit::button(cx, "pins.again", "Retry", Kind::Secondary, |s: &mut App, _: &mut Tx| {
                s.send(Ask::Again.into());
            });
            return page.child(empty(cx, "Couldn’t read the pinned messages", "", vec![again.build()]));
        }
        if live || s.conn == Conn::Starting {
            return page.busy(true);
        }
        return page.child(page::note(&look, "Pinned messages show once you’re connected.").padding(16.0));
    };
    if pins.is_empty() {
        let line = "Pin a message from its menu in the chat, and everyone in it finds it here.";
        return page.child(empty(cx, "No pinned messages", line, Vec::new()));
    }
    let rows = pins.iter().map(|pin| one(s, &look, bot, pin));
    let list = col()
        .key("panel.pins")
        .role("list")
        .label("Pinned messages")
        .w_full()
        .gap(2.0)
        .focus_group()
        .focus_group_memory(true)
        .children(rows);
    page.child(
        col()
            .key("pins.scroll")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .padding(8.0)
            .scroll(ScrollSpec::default())
            .child(list),
    )
}

fn one(s: &App, look: &Look, bot: &BotId, pin: &Pin) -> El {
    let key = format!("pin.{}", pin.message);
    let (who, says) = (who(s, bot, pin), begins(s, pin));
    let when = |at| words::when(at, look.now, look.h24);
    let at = when(pin.at.0);
    let by = if pin.pinned_by.id == s.me.id { "You" } else { &*pin.pinned_by.name };
    let by = format!("{by} pinned it · {}", when(pin.pinned.0));
    let (look, seat) = (*look, key.clone());
    let (bot, message) = (bot.clone(), pin.message.clone());
    memo(key, (who.clone(), says.clone(), at.clone(), by.clone(), look.env()), move || {
        let t = look.t;
        let head = row()
            .w_full()
            .gap(8.0)
            .justify_between()
            .child(text(who.clone()).font(theme::xs().strong().lh(20.0)).color(t.text).truncate().min_w(0.0))
            // Unpin takes its place under the pointer.
            .child(
                text(at.clone())
                    .font(look.figures(theme::xs().lh(20.0)))
                    .color(t.faint)
                    .nowrap()
                    .group_opacity(1.0, 0.0)
                    .group_focus_within(seat.clone()),
            );
        let (b, m) = (bot.clone(), message.clone());
        let off = row()
            .key(format!("{seat}/off"))
            .role("button")
            .label("Unpin")
            .help("Unpin")
            .focusable(true)
            .focus_group_item(false)
            .center()
            .size(24.0, 24.0)
            .radius(radius::SM)
            .hover_fill(t.selected)
            .focus_ring(2.0, 0.0, t.focus)
            .on_press(move |s: &mut App, _: &mut Tx| set(s, &b, &m, false))
            .child(icon(&icons::PIN_OFF, 14.0, t.quiet))
            .group_opacity(0.0, 1.0)
            .group_focus_within(seat.clone())
            .pin(None, Some(6.0), Some(6.0), None);
        let (b, m) = (bot.clone(), message.clone());
        let open = move |s: &mut App| s.open_chat(b.clone(), Some(m.clone()));
        let press = open.clone();
        col()
            .key(seat.clone())
            .role("listitem")
            .label(format!("{who}, {at}: {says}. {by}"))
            .focusable(true)
            .hover_group()
            .w_full()
            .gap(2.0)
            .px(10.0)
            .py(8.0)
            .radius(radius::ROW)
            .hover_fill(t.hover)
            .hover_motion(QUICK, QUICK)
            .focus_ring(2.0, -2.0, t.focus)
            .cursor(rune::Cursor::Pointer)
            .on_press(move |s: &mut App, _: &mut Tx| press(s))
            .on_key(move |s: &mut App, e: &KeyEvent, _: &mut Tx| {
                let on = e.key == Key::Enter;
                if on {
                    open(s);
                }
                on
            })
            .child(head)
            .child(text(says.clone()).font(theme::md().lh(19.6)).color(t.quiet).wrap().max_lines(2))
            .child(text(by.clone()).font(theme::xs().lh(20.0)).color(t.faint).truncate())
            .child(off)
    })
}

/// The capsule under the chat's own: how the newest pin begins, and how many there are when it isn't the only one.
/// It opens the chat there, or the tab with them all. `room`: how wide it may get.
pub fn capsule(s: &App, cx: &mut Cx<App>, room: f32) -> Option<El> {
    let bot = s.open.as_ref()?;
    let pins = of(s, bot)?;
    let first = pins.first()?;
    let t = theme::of(cx);
    let says = begins(s, first);
    let several = pins.len() > 1;
    let label = if several {
        format!("{} pinned messages: show them", pins.len())
    } else {
        format!("Pinned: {says}. Show it")
    };
    let count = several.then(|| {
        row()
            .min_w(16.0)
            .h(16.0)
            .px(4.0)
            .center()
            .radius(radius::PILL)
            .fill(t.selected)
            .child(text(pins.len().to_string()).font(theme::xs().strong().features("'tnum' 1")).color(t.quiet))
    });
    let (bot, message) = (bot.clone(), first.message.clone());
    Some(
        chat::capsule(t, row())
            .key("chat.pins")
            .role("button")
            .label(label)
            .focusable(true)
            .h(28.0)
            .max_w(room.min(340.0))
            .min_w(0.0)
            .pl(9.0)
            .pr(10.0)
            .gap(6.0)
            .focus_ring(2.0, 2.0, t.focus)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                if several {
                    frame::show(s, Tab::Pinned);
                    tx.animated();
                } else {
                    s.open_chat(bot.clone(), Some(message.clone()));
                }
            })
            .child(icon(&icons::PIN, 12.0, t.quiet).icon_rotation(35_f32.to_radians()))
            .child(text(says).font(theme::xs()).color(t.text).truncate().min_w(0.0))
            .children(count)
            .transition(theme::fade()),
    )
}
