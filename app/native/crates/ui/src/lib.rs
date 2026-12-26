//! What a person sees: theme, components, screens. State in, elements out; it knows no network and no files.

#![forbid(unsafe_code)]

pub mod commands;
pub mod face;
pub mod glyph;
pub mod icons;
pub mod kit;
pub mod screens;
pub mod shell;
mod state;
pub mod theme;
mod wake;
mod words;

pub use state::State;

use rune::{Cx, El, Tx};

/// The two families, each one file for every weight, and their names as `AppSpec` takes them.
pub const FONTS: &[&[u8]] = &[
    include_bytes!("../fonts/Geist.ttf"),
    include_bytes!("../fonts/GeistMono.ttf"),
];
pub const FAMILIES: (&str, &str) = ("Geist", "Geist Mono");

/// A Mac's window draws under its title bar, the lights where today's app has them (its shared/frame.ts).
pub fn titlebar(size: f32) -> rune::Titlebar {
    let top = 48.0;
    rune::Titlebar::new(top * size).traffic_lights(20.0, (16.0 + top * (size - 1.0) / 2.0).round())
}

/// The whole window.
pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    // Its top row grows with the text, and the Mac's lights stay in the middle of it.
    #[cfg(target_os = "macos")]
    if s.shell.size != 1.0 {
        cx.set_titlebar(titlebar(s.shell.size));
    }
    over(s, cx, shell::view)
}

/// Any page as the window shows it: the open menu over it, the faces and the tooltips at its service.
pub fn over(s: &State, cx: &mut Cx<State>, page: impl FnOnce(&State, &mut Cx<State>) -> El) -> El {
    theme::choose(s.shell.look);
    theme::settle(cx.is_reduced_motion());
    // First, as all that is read below is in its points.
    cx.zoom(s.shell.size);
    s.shell.sized(cx.window_size().0);
    s.screens.chat.attended.set(cx.window_focused());
    let calm = cx.is_reduced_motion() || !cx.window_focused();
    face::settle(calm);
    glyph::settle(calm);
    kit::light::settle(calm);
    // A click leaves the keyboard where it is; Return presses what Space does.
    cx.keyboard_focus_only();
    cx.press_on_return();
    cx.help_look(theme::help(theme::of(cx)));
    let page = page(s, cx);
    // Every element may name its own; one root holds the screen and the open menu over it.
    let root = rune::col()
        .w_full()
        .h_full()
        .on_window_focus(|s: &mut State, on, tx: &mut Tx| {
            kit::toast::front(s, on, tx);
            screens::front(s, on, tx);
            tx.wake_at_key(wake::LOOK, 0.0);
        });
    let root = screens::newbot::drops(root).child(page);
    kit::cover::front(|| {
        root.children(screens::cards::layer(s, cx))
            .children(screens::chat::viewer::layer(s, cx))
            .children(screens::layers(s, cx))
            .children(kit::menu::layer(s, cx))
            .children(kit::toast::layer(s, cx))
    })
}

/// What moves by itself. It asks for its own next wake and makes the view run again only when a toast has gone.
pub fn poll(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    wake::frame(now);
    face::tick(now, tx);
    glyph::tick(now, tx);
    kit::light::tick(now, face::held(now), tx);
    let chat = s.screens.chat.tick(now) | screens::chat::tick(s, now, tx);
    let there = screens::chat::goto(s, tx);
    let parts = screens::tick(s, now, tx);
    kit::toast::tick(s, now, tx) || chat || there || parts
}

/// The time now, in ms since 1970.
fn now() -> i64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .map_or(0, |d| d.as_millis() as i64)
}
