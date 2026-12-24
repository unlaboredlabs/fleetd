//! What a person sees: theme, components, screens. State in, elements out; it knows no network and no files.

#![forbid(unsafe_code)]

pub mod screens;
mod state;

pub use state::State;

use rune::{Cx, El};

/// The whole window.
pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    screens::view(s, cx)
}

/// The time now, in ms since 1970.
fn now() -> i64 {
    std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_millis() as i64)
}
