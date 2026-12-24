//! The workspace’s computers: a page of Settings.

use link::calls::machines::Heard;
use rune::Cx;

use super::Part;
use super::settings::parts::{Leaf, to_come};
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// What the link says.
pub(crate) fn heard(_: &mut App, heard: Heard) {
    match heard {}
}

/// The list, and an open one.
pub fn page(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}
