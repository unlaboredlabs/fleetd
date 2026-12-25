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

/// New bot has looked through the computer's folders.
pub(crate) fn found(_: &mut App) {}
