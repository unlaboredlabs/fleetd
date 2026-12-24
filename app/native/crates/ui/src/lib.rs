//! What a person sees: theme, components, screens. State in, elements out; it knows no network and no files.

#![forbid(unsafe_code)]

pub mod commands;
pub mod screens;
mod state;

pub use state::State;

use rune::{Cx, El};

/// The whole window.
pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    screens::view(s, cx)
}
