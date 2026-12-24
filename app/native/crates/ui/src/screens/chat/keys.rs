//! The conversation from the keyboard. It is one Tab stop, not two for each message: Tab lands on the newest bubble in
//! sight, Up and Down go from bubble to bubble, Right into a bubble's own actions and Left back, Return opens its
//! menu, Escape goes back to writing.

use link::model::{Message, Part};
use rune::{El, Key, KeyEvent, Tx, el};

use super::rows::{self, Row};
use super::{blocks, bubble, composer, markdown, prose};
use crate::State;
use crate::kit::menu::Menu;

/// Has the focus for the moment between Tab and the bubble it lands on.
const DOOR: &str = "messages.door";

/// The parts of a message that are drawn.
fn shown(m: &Message) -> Vec<usize> {
    if m.parts.is_empty() {
        return if m.text.trim().is_empty() { Vec::new() } else { vec![0] };
    }
    let drawn = |p: &Part| p.block.is_some() || !p.text.trim().is_empty();
    (0..m.parts.len()).filter(|i| drawn(&m.parts[*i])).collect()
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
            let newest = chat.rows.get(seen).into_iter().flatten().rev().find_map(|r| message(s, r));
            if let Some(m) = newest.filter(|_| on) {
                tx.focus(name(rows::key(m), shown(m).pop().unwrap_or(0)), true);
            }
        })
}

/// The message of a row that has bubbles.
fn message<'a>(s: &'a State, row: &Row) -> Option<&'a Message> {
    let Row::Message { at, .. } = row else {
        return None;
    };
    s.messages.get(*at).filter(|m| !shown(m).is_empty())
}

/// A bubble and, after it, its own actions: a code block's buttons, then the reply.
fn stops(m: &Message, part: usize, bubble: &str) -> Vec<String> {
    let mut stops = vec![bubble.to_string()];
    let (words, quote) = bubble::about(m, part);
    let block = m.parts.get(part).and_then(|p| p.block.as_ref());
    if block.is_none() {
        prose::actions(&format!("{}.{part}.", rows::key(m)), &markdown::read(&words), &mut stops);
    }
    if quote.is_some() && !m.streaming && !block.is_some_and(blocks::is_wide) {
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
    // The bubble around it, whatever of it has the focus.
    let around = tx.focused_path().and_then(|p| p.split('/').find(|k| k.starts_with("say.")));
    let Some(bubble) = around.map(|k| k.strip_suffix(".line").unwrap_or(k).to_string()) else {
        return false;
    };
    let on = bubble == here;
    let Some((id, part)) = bubble.strip_prefix("say.").and_then(|b| b.rsplit_once('.')) else {
        return false;
    };
    let Ok(part) = part.parse::<usize>() else {
        return false;
    };
    let all = &s.screens.chat.rows;
    let Some(at) = all.iter().position(|r| message(s, r).is_some_and(|m| rows::key(m) == id)) else {
        return false;
    };
    let Some(m) = message(s, &all[at]) else {
        return false;
    };
    let parts = shown(m);
    let to = match e.key {
        Key::Up => match parts.iter().rev().find(|i| **i < part) {
            Some(i) => Some((m, *i)),
            None => all[..at].iter().rev().find_map(|r| message(s, r)).map(|m| (m, shown(m).pop().unwrap_or(0))),
        },
        Key::Down => match parts.iter().find(|i| **i > part) {
            Some(i) => Some((m, *i)),
            None => all[at + 1..].iter().find_map(|r| message(s, r)).map(|m| (m, shown(m)[0])),
        },
        Key::Right | Key::Left => {
            let stops = stops(m, part, &bubble);
            let at = stops.iter().position(|k| *k == here).unwrap_or(0);
            let next = if e.key == Key::Right { at + 1 } else { at.saturating_sub(1) };
            if let Some(next) = stops.get(next) {
                tx.focus(next, true);
            }
            return true;
        }
        Key::Enter if on => {
            let (words, quote) = bubble::about(m, part);
            let items = move |_: &State| bubble::menu(&words, quote.as_ref());
            s.menu = Some(Menu::under(here, "Message", items));
            return true;
        }
        _ => return false,
    };
    if let Some((m, part)) = to {
        let id = rows::key(m);
        tx.scroll_into_view(format!("row.{id}"));
        tx.focus_when_shown(name(id, part), true);
    }
    true
}
