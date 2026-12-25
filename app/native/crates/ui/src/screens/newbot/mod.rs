//! A new bot: a dialog over the window.

use link::calls::projects::Heard;

use super::Part;
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// What the link says.
pub(crate) fn heard(_: &mut App, heard: Heard) {
    match heard {}
}

/// One is being made.
pub(crate) fn at_work(_: &App) -> bool {
    false
}
