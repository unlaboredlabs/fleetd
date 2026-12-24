//! A bot's to-dos, and what happened.

use link::calls::plan::Heard;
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

/// The panel's Plan tab.
pub fn tab(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "The plan")
}

/// The panel's History tab.
pub fn history(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "History")
}

/// For the panel's tabs: the to-dos still open, and what happened that hasn't been seen.
pub fn counts(_: &App) -> (usize, usize) {
    (0, 0)
}
