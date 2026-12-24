//! Beside the chat: agents and orders at work, and the tabs that others fill.

pub mod steps;

use link::calls::agents::Heard;
use rune::{Cx, El};

use super::Part;
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// What the link says.
pub(crate) fn heard(_: &mut App, heard: Heard) {
    match heard {}
}

/// Whose folder draws it is in brackets.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    /// Agents and orders (here), and the live screens (`sessions::group`).
    #[default]
    Agents,
    /// Pull requests and the merge train (`pulls::tab`).
    Shipping,
    /// To-dos (`plan::tab`).
    Plan,
    /// What happened (`plan::history`).
    History,
    /// Reports and files (`files::tab`).
    Artifacts,
    /// Pinned messages (here).
    Pinned,
}

/// The panel at the chat's right, as wide as `width` says; nothing while it is closed.
pub fn beside(_: &App, _: &mut Cx<App>) -> Option<El> {
    None
}

/// What it takes from the chat, for the chat's own measure.
pub fn width(_: &App) -> f32 {
    0.0
}

/// The rows of work under way that stand over the composer; without them the chat counts the agents there.
pub fn lanes(_: &App, _: &mut Cx<App>) -> Option<El> {
    None
}
