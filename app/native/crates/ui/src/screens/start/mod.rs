//! A workspace without bots: how to begin.

use rune::{Cx, El};

use super::Part;
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

pub fn view(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "Getting started")
}

pub(crate) fn heard(_: &mut App, _: link::calls::start::Heard) {}
