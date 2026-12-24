//! Every bot's work at a glance.

pub mod plot;

use link::calls::factory::Heard;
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

pub fn view(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "Factory")
}
