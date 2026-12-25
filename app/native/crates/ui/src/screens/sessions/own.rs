//! The window of its own a screen can stand in, roomier than the panel and beside the chat. There is one: the workspace
//! sends the pictures of one screen at a time, so a screen opened while it stands shows in it too.

use link::calls::screens::{Act, Kind, Session};
use rune::{Cx, El, KeyEvent, SharedWindowSpec, Tx, col};

use super::model::{self, Stands};
use super::{State, Where, act, hands, live};
use crate::State as App;
use crate::commands::{self, Command};
use crate::icons;
use crate::kit::{self, Toast, icon_button};
use crate::screens::{Part, Place, Screen};
use crate::theme;

pub(crate) const KEY: &str = "screen";
/// The app's own, as Rune names it.
const MAIN: &str = "main";
const SIZE: (f32, f32) = (1180.0, 820.0);
const LEAST: (f32, f32) = (720.0, 520.0);

fn spec(title: String) -> SharedWindowSpec<App> {
    SharedWindowSpec::new(KEY, title, SIZE, view)
        .min_size(LEAST)
        .poll(poll)
        .on_key(key)
        .on_close(closed)
        .on_open_failed(failed)
}

/// Whether the open screen stands in it.
pub(super) fn out(s: &App) -> bool {
    s.screens.sessions.open.as_ref().is_some_and(|o| o.at == Where::Window)
}

/// Whether what is drawn or polled is the window the open screen is in, by that window's key.
pub(super) fn here(s: &App, window: Option<&str>) -> bool {
    out(s) == (window == Some(KEY))
}

fn title(s: &App) -> String {
    let shown = s.screens.sessions.shown();
    shown.map_or("Screen".into(), |x| format!("{} · Screen", model::bot_title(&s.bots, x)))
}

/// Whether it is taken over as it moves: an agent's page is moved to be used, a phone also to be looked at.
fn takes(x: &Session) -> bool {
    let phone = matches!(model::kind(x), Kind::Ios | Kind::Android);
    !phone && x.opened_by.is_none() && matches!(Stands::of(x), Stands::Running | Stands::Asking)
}

/// The button that moves the open one there.
pub(super) fn button(s: &App, cx: &Cx<App>, x: &Session) -> Option<El> {
    if out(s) {
        return None;
    }
    let word = if takes(x) { "Take over in its own window" } else { "Open in its own window" };
    Some(icon_button(cx, "screen.window", &icons::APP_WINDOW, word, 28.0, open).help(word))
}

fn open(s: &mut App, tx: &mut Tx) {
    hands::let_go(s);
    // What stood there goes at once: the window it goes to is already in front.
    tx.instant();
    let me = &mut s.screens.sessions;
    let Some(open) = &mut me.open else { return };
    open.at = Where::Window;
    let back = std::mem::take(&mut me.here).back;
    live::known(s);
    if super::on_page(s) && back == Screen::Chat {
        s.turn(back);
    }
    if let Some(id) = s.screens.sessions.shown().filter(|x| takes(x)).map(|x| x.id.clone()) {
        act(s, Act::Take(id));
    }
    kit::toast::opens(s);
    let title = title(s);
    s.screens.sessions.titled.clone_from(&title);
    tx.open_shared_window(spec(title));
}

/// Brings it in front: the screen that was just opened is in it.
pub(super) fn show(tx: &mut Tx) {
    tx.focus_window(KEY);
}

/// Goes to a place, which is always in the app's own window.
pub(super) fn go(s: &mut App, place: Place, tx: &mut Tx) {
    if out(s) {
        tx.focus_window(MAIN);
    }
    crate::screens::go(s, place, tx);
}

pub(super) fn view(s: &App, cx: &mut Cx<App>) -> El {
    theme::choose(s.shell.look);
    // As in the app's own window (`crate::over`).
    cx.keyboard_focus_only();
    cx.press_on_return();
    let t = theme::of(cx);
    cx.help_look(theme::help(t));
    let page = col().w_full().h_full().fill(t.bg).on_window_focus(|s: &mut App, on, tx: &mut Tx| kit::toast::front(s, on, tx));
    // A menu of the other window is not for here.
    let menu = if cx.window_focused() { kit::menu::layer(s, cx) } else { Vec::new() };
    let page = if out(s) { page.child(live::view(s, cx, Where::Window)) } else { page };
    page.children(menu).children(kit::toast::layer(s, cx))
}

pub(super) fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    // Its screen went with its bot or its workspace.
    if !out(s) {
        tx.close_window();
        return false;
    }
    let title = title(s);
    if s.screens.sessions.titled != title {
        s.screens.sessions.titled.clone_from(&title);
        tx.set_title(title);
    }
    let news = State::tick(s, now, tx);
    kit::toast::tick(s, now, tx) || news
}

/// What can be done to a screen, and closing; the app's other commands are its own window's.
fn key(s: &mut App, event: &KeyEvent, tx: &mut Tx) -> bool {
    match commands::pressed(event, tx.physical_key()).map(|entry| entry.command) {
        Some(Command::Close) => tx.close_window(),
        Some(command @ (Command::HandBack | Command::ScreenPerformance)) => return commands::run(s, command, tx),
        _ => return false,
    }
    true
}

/// The page stays the person's, as when they leave it elsewhere: its row says so and gives it back.
fn closed(s: &mut App, _: &mut Tx) {
    if out(s) {
        hands::let_go(s);
        s.screens.sessions.open = None;
    }
}

fn failed(s: &mut App, why: &str, _: &mut Tx) {
    if let Some(open) = s.screens.sessions.open.as_mut().filter(|o| o.at == Where::Window) {
        open.at = Where::Page;
        s.turn(Screen::Sessions);
    }
    s.toast = Some(Toast::new("Its window didn’t open", why).bad());
}
