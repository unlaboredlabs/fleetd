//! Pull requests, their reviews and the merge train.

use link::calls::pulls::Heard;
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

/// The panel's Shipping tab, in whatever width it gets.
pub fn tab(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "Shipping")
}
