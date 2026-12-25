//! Where agents' time went, for all work or one piece of it.

pub(crate) mod custom;
// Factory uses half of it; the page itself, which follows, the rest.
#[allow(dead_code)]
pub(crate) mod format;

use link::calls::time::Heard;
use rune::{Cx, El};

use super::Part;
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// What the link says.
pub(crate) fn heard(_: &mut App, _: Heard) {}

pub fn view(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "Agent time")
}
