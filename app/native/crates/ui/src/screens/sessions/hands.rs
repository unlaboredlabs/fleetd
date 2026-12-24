//! A person's hands on the screen they have in control: its mouse, wheel, keys and pastes, in its pictures' own pixels.
//!
//! Nothing here draws the window again. What a hand does shows in the next picture, so an event goes straight to the
//! link and the view is left alone (`Tx::live_only`).

use std::time::{Duration, Instant};

use link::calls::screens::{Ask, Button, Input};
use rune::{
    ClipboardContent, Drag, El, Key, KeyEvent, Mods, Phase, PhysicalInput, PhysicalKeyCode, PointerButton,
    PointerEvent, Tx, WheelEvent,
};

use super::model::{self, Stands};
use crate::State as App;
use crate::commands::{self, On};

/// What has the keys while the screen is a person's.
pub(super) const PAGE: &str = "screen.page";
/// A move goes at once, and then one at most this often: more than any screen draws.
const APART: Duration = Duration::from_millis(8);

struct Held {
    key: String,
    code: String,
    /// It went down with ⌘: a Mac never says when such a key comes up.
    logo: bool,
}

#[derive(Default)]
pub(super) struct Hands {
    /// The newest move, not sent yet.
    moved: Option<Input>,
    sent: Option<Instant>,
    held: Vec<Held>,
}

/// Whether the shown screen takes a person's hands here: a phone only while its computer is linked.
pub(super) fn takes(s: &App) -> bool {
    let me = &s.screens.sessions;
    me.shown().is_some_and(|x| {
        Stands::of(x) == Stands::Yours && (me.away.is_none() || !model::is_phone(model::kind(x)))
    })
}

/// The screen that takes hands and the size of its pictures.
fn target(s: &App) -> Option<(String, (f32, f32))> {
    if !takes(s) || s.screens.sessions.here.look.inspect {
        return None;
    }
    let me = &s.screens.sessions;
    let id = &me.shown()?.id;
    let live = me.live.as_ref().filter(|l| l.session == *id && l.width > 0 && l.height > 0);
    let size = live.map(|l| (l.width, l.height)).or_else(|| me.feed.large(id).map(|p| p.size()))?;
    Some((id.clone(), (size.0 as f32, size.1 as f32)))
}

pub(super) fn bits(m: Mods) -> u8 {
    u8::from(m.alt) | u8::from(m.ctrl) << 1 | u8::from(m.logo) << 2 | u8::from(m.shift) << 3
}

fn button(b: PointerButton) -> Option<Button> {
    match b {
        PointerButton::Primary => Some(Button::Left),
        PointerButton::Middle => Some(Button::Middle),
        PointerButton::Secondary => Some(Button::Right),
        _ => None,
    }
}

/// Where a point of the drawn picture is in the picture itself.
fn place((x, y): (f32, f32), (w, h): (f32, f32), (fw, fh): (f32, f32)) -> (i32, i32) {
    let at = |p: f32, of: f32, full: f32| (p / of.max(1.0) * full).round() as i32;
    (at(x, w, fw), at(y, h, fh))
}

fn send(s: &App, session: &str, input: Input) {
    s.send(Ask::Input(session.into(), input).into());
}

/// Sends the move that waited, if any.
fn catch_up(s: &mut App, session: &str) {
    if let Some(moved) = s.screens.sessions.here.hands.moved.take() {
        send(s, session, moved);
        s.screens.sessions.here.hands.sent = Some(Instant::now());
    }
}

fn move_to(s: &mut App, session: &str, input: Input, tx: &mut Tx) {
    let hands = &mut s.screens.sessions.here.hands;
    hands.moved = Some(input);
    match hands.sent.map(|at| at.elapsed()).filter(|e| *e < APART) {
        Some(since) => tx.wake_after_key(crate::wake::SCREENS, APART - since),
        None => catch_up(s, session),
    }
}

/// At each wake: a held move goes once it may. Says how long until the next may, while one still waits.
pub(super) fn tick(s: &mut App) -> Option<Duration> {
    let hands = &mut s.screens.sessions.here.hands;
    hands.moved.as_ref()?;
    let since = hands.sent.map_or(APART, |at| at.elapsed());
    if since < APART {
        return Some(APART - since);
    }
    match target(s) {
        Some((id, _)) => catch_up(s, &id),
        None => s.screens.sessions.here.hands.moved = None,
    }
    None
}

/// Lets go of every key: none stays down in the page once the window has no eyes for it.
pub(super) fn let_go(s: &mut App) {
    let held = std::mem::take(&mut s.screens.sessions.here.hands.held);
    if let Some((id, _)) = target(s) {
        held.into_iter().for_each(|k| up(s, &id, k, 0));
    }
}

fn up(s: &App, session: &str, held: Held, mods: u8) {
    let input = Input::Key {
        down: false,
        key: held.key,
        code: held.code,
        mods,
        text: None,
    };
    send(s, session, input);
}

fn drag(s: &mut App, d: &mut Drag, tx: &mut Tx) {
    if d.phase == Phase::Down {
        tx.focus(PAGE, false);
    }
    tx.live_only();
    let Some(((id, frame), button)) = target(s).zip(button(tx.button())) else {
        return;
    };
    let phone = s.screens.sessions.shown().is_some_and(|x| model::is_phone(model::kind(x)));
    // A finger that slides off a phone's edge is still on its glass; a mouse may leave a page.
    let at = if phone { (d.x.clamp(0.0, d.w), d.y.clamp(0.0, d.h)) } else { (d.x, d.y) };
    let ((x, y), mods) = (place(at, (d.w, d.h), frame), bits(tx.mods()));
    if d.phase == Phase::Move {
        let button = Some(button);
        return move_to(s, &id, Input::Move { x, y, button, mods }, tx);
    }
    catch_up(s, &id);
    let clicks = if d.clicks == 2 { 2 } else { 1 };
    let down = d.phase == Phase::Down;
    send(s, &id, Input::Press { down, x, y, button, clicks, mods });
}

fn hover(s: &mut App, e: PointerEvent, tx: &mut Tx) {
    tx.live_only();
    // A finger isn't seen before it touches.
    let phone = s.screens.sessions.shown().is_some_and(|x| model::is_phone(model::kind(x)));
    if e.pressing || phone {
        return;
    }
    if let Some((id, frame)) = target(s) {
        let (x, y) = place((e.x, e.y), (e.w, e.h), frame);
        let mods = bits(tx.mods());
        move_to(s, &id, Input::Move { x, y, button: None, mods }, tx);
    }
}

fn wheel(s: &mut App, e: &WheelEvent, (w, h): (f32, f32), tx: &mut Tx) -> bool {
    let Some((id, frame)) = target(s) else {
        return false;
    };
    // With Ctrl it zooms a phone, here as while one looks closer.
    if e.mods.ctrl && s.screens.sessions.shown().is_some_and(|x| model::is_phone(model::kind(x))) {
        return false;
    }
    tx.live_only();
    if e.dx != 0.0 || e.dy != 0.0 {
        catch_up(s, &id);
        let (x, y) = place((e.x, e.y), (w, h), frame);
        // Rune says how far the content moves, a page how far it scrolls.
        send(
            s,
            &id,
            Input::Wheel {
                x,
                y,
                dx: -e.dx,
                dy: -e.dy,
                mods: bits(e.mods),
            },
        );
    }
    true
}

/// ⌘V on a Mac, Ctrl+V elsewhere, with Shift too: this computer's clipboard is typed. As a key it would paste the page's
/// own, which is empty.
fn pastes(key: PhysicalKeyCode, m: Mods, typed: Option<&str>) -> bool {
    let held = if cfg!(target_os = "macos") { m.logo && !m.ctrl } else { m.ctrl && !m.logo };
    let v = match typed.filter(|t| t.is_ascii() && !t.chars().any(char::is_control)) {
        Some(typed) => typed.eq_ignore_ascii_case("v"),
        None => key == PhysicalKeyCode::KeyV,
    };
    held && !m.alt && v
}

/// The app's own shortcuts come first, as everywhere.
fn is_command(s: &App, key: PhysicalKeyCode, mods: Mods, typed: Option<&str>) -> bool {
    let letter = typed.and_then(|t| t.chars().next()).filter(char::is_ascii_alphabetic);
    let event = KeyEvent {
        key: letter.map_or(Key::Insert, |c| Key::Command(c.to_ascii_lowercase())),
        mods,
    };
    commands::pressed(&event, Some(key)).is_some_and(|c| commands::on(s, c.command) == On::Yes)
}

fn key(s: &mut App, e: &PhysicalInput, tx: &mut Tx) -> bool {
    let (key, mods, pressed, typed) = match e {
        PhysicalInput::FocusLost => {
            let_go(s);
            return false;
        }
        PhysicalInput::Modifiers(m) => {
            if !m.logo {
                let_go_of_chords(s);
            }
            return false;
        }
        PhysicalInput::Key {
            key,
            mods,
            pressed,
            text,
            ..
        } => (*key, *mods, *pressed, text.as_deref()),
    };
    let Some((id, _)) = target(s) else {
        return false;
    };
    let code = code(key);
    if !pressed {
        let held = &mut s.screens.sessions.here.hands.held;
        // One that went down for the app, or before the page had the keys, isn't the page's to hear of.
        let Some(at) = held.iter().position(|h| h.code == code) else {
            return false;
        };
        let held = held.remove(at);
        tx.live_only();
        up(s, &id, held, bits(mods));
        return true;
    }
    // Tab leaves a phone for its controls; a page has its own order.
    let phone = s.screens.sessions.shown().is_some_and(|x| model::is_phone(model::kind(x)));
    if (phone && key == PhysicalKeyCode::Tab) || tx.key_fallback().is_some() || is_command(s, key, mods, typed) {
        return false;
    }
    tx.live_only();
    if pastes(key, mods, typed) {
        tx.read_clipboard(|s: &mut App, content: &ClipboardContent, tx: &mut Tx| {
            tx.live_only();
            if let Some((id, _)) = target(s).filter(|_| !content.text().is_empty()) {
                send(s, &id, Input::Text(content.text().into()));
            }
        });
        return true;
    }
    catch_up(s, &id);
    let written = typed.filter(|t| !t.is_empty() && !t.chars().any(char::is_control));
    let chord = mods.ctrl || mods.logo;
    if let Some(many) = written.filter(|t| t.chars().nth(1).is_some() && !chord) {
        send(s, &id, Input::Text(many.into()));
        return true;
    }
    let name = name(key, &code, written, mods);
    let hands = &mut s.screens.sessions.here.hands;
    if !hands.held.iter().any(|h| h.code == code) {
        hands.held.push(Held {
            key: name.clone(),
            code: code.clone(),
            logo: mods.logo && !code.starts_with("Meta"),
        });
    }
    let input = Input::Key {
        down: true,
        key: name,
        code,
        mods: bits(mods),
        text: written.filter(|_| !chord).map(Into::into),
    };
    send(s, &id, input);
    true
}

fn let_go_of_chords(s: &mut App) {
    let held = &mut s.screens.sessions.here.hands.held;
    let (chords, rest) = std::mem::take(held).into_iter().partition(|h: &Held| h.logo);
    *held = rest;
    if let Some((id, _)) = target(s) {
        let chords: Vec<Held> = chords;
        chords.into_iter().for_each(|h| up(s, &id, h, 0));
    }
}

/// A key by where it sits, as browsers name it.
fn code(key: PhysicalKeyCode) -> String {
    match key {
        PhysicalKeyCode::SuperLeft => "MetaLeft".into(),
        PhysicalKeyCode::SuperRight => "MetaRight".into(),
        key => format!("{key:?}"),
    }
}

/// A key by what it does under this layout, as browsers name it.
fn name(key: PhysicalKeyCode, code: &str, written: Option<&str>, mods: Mods) -> String {
    use PhysicalKeyCode as P;
    if let Some(written) = written {
        return written.into();
    }
    let shift = mods.shift;
    let us = |plain: &str, shifted: &str| if shift { shifted } else { plain }.to_string();
    let types = match key {
        P::Backquote => Some(us("`", "~")),
        P::Minus => Some(us("-", "_")),
        P::Equal => Some(us("=", "+")),
        P::BracketLeft => Some(us("[", "{")),
        P::BracketRight => Some(us("]", "}")),
        P::Backslash => Some(us("\\", "|")),
        P::Semicolon => Some(us(";", ":")),
        P::Quote => Some(us("'", "\"")),
        P::Comma => Some(us(",", "<")),
        P::Period => Some(us(".", ">")),
        P::Slash => Some(us("/", "?")),
        _ => code.strip_prefix("Key").map(|l| us(&l.to_ascii_lowercase(), l)).or_else(|| {
            let n = code.strip_prefix("Digit")?.parse::<usize>().ok()?;
            Some(us(&n.to_string(), &")!@#$%^&*("[n..=n]))
        }),
    };
    if let Some(types) = types {
        // A key that types, and typed nothing: an accent that waits for its letter.
        return if mods.ctrl || mods.logo { types } else { "Dead".into() };
    }
    let word = match key {
        P::Space => " ",
        P::NumpadEnter => "Enter",
        P::ShiftLeft | P::ShiftRight => "Shift",
        P::ControlLeft | P::ControlRight => "Control",
        P::AltLeft | P::AltRight => "Alt",
        P::SuperLeft | P::SuperRight => "Meta",
        // The keypad without Num Lock.
        P::Numpad0 => "Insert",
        P::Numpad1 => "End",
        P::Numpad2 => "ArrowDown",
        P::Numpad3 => "PageDown",
        P::Numpad4 => "ArrowLeft",
        P::Numpad5 => "Clear",
        P::Numpad6 => "ArrowRight",
        P::Numpad7 => "Home",
        P::Numpad8 => "ArrowUp",
        P::Numpad9 => "PageUp",
        P::NumpadDecimal => "Delete",
        _ => code,
    };
    word.into()
}

/// Gives the drawn picture, `size` large, to a person's hands.
pub(super) fn on(el: El, size: (f32, f32), what: &str) -> El {
    el.key(PAGE)
        .role("application")
        .label(format!("{what}: your clicks and keys go to it"))
        .focusable(true)
        .no_focus_ring()
        .pointer_buttons([PointerButton::Secondary, PointerButton::Middle])
        .on_drag(drag)
        .on_pointer_move_local(hover)
        .on_wheel(move |s: &mut App, e: WheelEvent, tx: &mut Tx| wheel(s, &e, size, tx))
        .on_physical_input(key)
}
