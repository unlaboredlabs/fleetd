//! What a person sees: theme, components, screens. State in, elements out; it knows no network and no files.

#![forbid(unsafe_code)]

mod state;

pub use state::State;

use rune::{Cx, El, col, text};

/// The whole window.
pub fn view(s: &State, _: &mut Cx<State>) -> El {
    col()
        .w_full()
        .h_full()
        .center()
        .child(text(format!("{} bots", s.bots.len())))
}
