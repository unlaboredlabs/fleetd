//! What a person sees: theme, components, screens. State in, elements out; it knows no network and no files.

#![forbid(unsafe_code)]

pub mod face;
pub mod glyph;
pub mod icons;
pub mod kit;
pub mod screens;
mod state;
pub mod theme;
mod wake;

pub use state::State;

use rune::{Cx, El, Tx};

/// The two families, each one file for every weight, and their names as `AppSpec` takes them.
pub const FONTS: &[&[u8]] = &[
    include_bytes!("../fonts/Geist.ttf"),
    include_bytes!("../fonts/GeistMono.ttf"),
];
pub const FAMILIES: (&str, &str) = ("Geist", "Geist Mono");

/// The whole window.
pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let calm = cx.is_reduced_motion() || !cx.window_focused();
    face::settle(calm);
    glyph::settle(calm);
    screens::view(s, cx)
}

/// What moves by itself. It asks for its own next wake and never makes the view run again.
pub fn poll(_: &mut State, now: f64, tx: &mut Tx) -> bool {
    face::tick(now, tx);
    glyph::tick(now, tx);
    false
}

/// The time now, in ms since 1970.
fn now() -> i64 {
    std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_millis() as i64)
}
