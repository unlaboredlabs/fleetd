//! What the workspace is connected to.

use rune::{Cx, El};

use super::Part;
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// For the frame of Settings.
pub fn page(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "Connections")
}
