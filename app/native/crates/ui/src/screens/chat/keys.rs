//! The conversation from the keyboard. It is one Tab stop, not two for each message: Tab lands on the newest bubble in
//! sight, Up and Down go from bubble to bubble, Right into a bubble's own actions and Left back, Return opens its
//! menu, Escape goes back to writing.

use link::model::Message;
use rune::{El, Key, KeyEvent, Tx, el};

use super::rows::{self, Row};
use super::{is_simple, blocks, bubble, composer, markdown, prose};
use crate::State;
use crate::kit::menu::Menu;

/// Has the focus for the moment between Tab and the bubble it lands on.
const DOOR: &str = "messages.door";

/// The parts of a message that are drawn.
fn shown(s: &State, m: &Message) -> Vec<usize> {
    bubble::lines(m, is_simple(s)).into_iter().map(|(part, _)| part).collect()
}

pub(super) fn name(message: &str, part: usize) -> String {
    format!("say.{message}.{part}")
}

/// What Tab reaches in the conversation's place, unless the focus is in it already.
pub(super) fn door(s: &State) -> El {
    el().key(DOOR)
        .absolute(0.0, 0.0)
        .size(1.0, 1.0)
        .focusable(!s.screens.chat.inside)
        .tab_always(true)
        .no_focus_ring()
        .role("group")
        .label("Messages")
        .on_focus_change(|s: &mut State, on: bool, tx: &mut Tx| {
            let chat = &s.screens.chat;
            let seen = chat.sight.start..chat.sight.end.min(chat.rows.len());
            let newest = chat.rows.get(seen).into_iter().flatten().rev().find_map(|r| lines(s, r).pop());
            if let Some(line) = newest.filter(|_| on) {
                tx.focus(line, true);
            }
        })
}

/// What Up and Down stop at in a row: a message's bubbles, the line of texts between bots and, once open, each of them,
/// the line of what waits for an admin.
fn lines(s: &State, row: &Row) -> Vec<String> {
    match *row {
        Row::Message { at, .. } => {
            let m = &s.messages[at];
            shown(s, m).into_iter().map(|part| name(rows::key(m), part)).collect()
        }
        Row::Relays { from, to, .. } => {
            let first = rows::key(&s.messages[from]);
            let open = s.screens.chat.flips.contains(first);
            let texts = s.messages[from..to].iter().filter(|_| open);
            let line = std::iter::once(format!("relay.{first}"));
            line.chain(texts.map(|m| name(rows::key(m), 0))).collect()
        }
        Row::Event(at) if s.messages[at].held.is_some() => vec![format!("held.{}", rows::key(&s.messages[at]))],
        _ => Vec::new(),
    }
}

/// The place of the message a stop is of, and its part.
fn told(s: &State, stop: &str) -> Option<(usize, usize)> {
    let (id, part) = match stop.strip_prefix("say.") {
        Some(say) => say.rsplit_once('.')?,
        None => (stop.split_once('.')?.1, "0"),
    };
    let at = s.messages.iter().rposition(|m| rows::key(m) == id)?;
    Some((at, part.parse().ok()?))
}

/// A bubble and, after it, its own actions: a code block's buttons, then the reply.
fn stops(s: &State, m: &Message, part: usize, bubble: &str) -> Vec<String> {
    let mut stops = vec![bubble.to_string()];
    if let Some(id) = bubble.strip_prefix("held.") {
        if s.screens.chat.flips.contains(id) {
            stops.extend(["review", "undo"].map(|act| format!("held.{act}.{id}")));
        }
        return stops;
    }
    if bubble.starts_with("relay.") {
        return stops;
    }
    let (words, quote) = bubble::about(m, part);
    let block = m.parts.get(part).and_then(|p| p.block.as_ref());
    if block.is_none() {
        prose::actions(&format!("{}.{part}.", rows::key(m)), &markdown::read(&words), &mut stops);
    }
    if quote.is_some() && m.relay.is_none() && !block.is_some_and(blocks::is_wide) {
        stops.push(format!("{bubble}.reply"));
    }
    stops
}

/// A key in the conversation, from what in it has the focus.
pub(super) fn key(s: &mut State, e: &KeyEvent, tx: &mut Tx) -> bool {
    let Some(here) = tx.focused().map(str::to_string) else {
        return false;
    };
    if e.mods.cmd || e.mods.alt || e.mods.ctrl {
        return false;
    }
    if e.key == Key::Escape {
        tx.focus(composer::FIELD, false);
        return true;
    }
    // The bubble or the line around it, whatever of it has the focus.
    let ours = |k: &&str| ["say.", "relay.", "held."].iter().any(|p| k.starts_with(p));
    let Some(around) = tx.focused_path().and_then(|p| p.split('/').find(ours)) else {
        return false;
    };
    let around = around.strip_suffix(".line").unwrap_or(around);
    let act = around.strip_prefix("held.").and_then(|k| k.split_once('.'));
    let line = act.map_or(around.to_string(), |(_, id)| format!("held.{id}"));
    let Some((of, part)) = told(s, &line) else {
        return false;
    };
    let m = &s.messages[of];
    let all = &s.screens.chat.rows;
    let to = match e.key {
        Key::Up | Key::Down => {
            let Some(at) = all.iter().position(|r| r.says(of)) else {
                return false;
            };
            let near = lines(s, &all[at]);
            let i = near.iter().position(|l| *l == line).unwrap_or(0);
            let (within, beyond) = if e.key == Key::Up {
                let above = (0..at).rev().find_map(|at| Some((at, lines(s, &all[at]).pop()?)));
                (i.checked_sub(1), above)
            } else {
                let below = (at + 1..all.len()).find_map(|at| Some((at, lines(s, &all[at]).into_iter().next()?)));
                (Some(i + 1), below)
            };
            let within = within.and_then(|i| near.get(i)).map(|l| (l.clone(), l.clone()));
            within.or_else(|| beyond.map(|(at, l)| (super::row_key(s, at), l)))
        }
        Key::Right | Key::Left => {
            let stops = stops(s, m, part, &line);
            let at = stops.iter().position(|k| *k == here).unwrap_or(0);
            let next = if e.key == Key::Right { at + 1 } else { at.saturating_sub(1) };
            if let Some(next) = stops.get(next) {
                tx.focus(next, true);
            }
            return true;
        }
        Key::Enter if line == here && line.starts_with("say.") => {
            let items = bubble::menu_of(m, part);
            s.menu = Some(Menu::under(here, "Message", items));
            return true;
        }
        _ => return false,
    };
    if let Some((seen, line)) = to {
        tx.scroll_into_view(seen);
        tx.focus_when_shown(line, true);
    }
    true
}
