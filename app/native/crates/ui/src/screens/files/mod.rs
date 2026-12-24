//! Files, pictures and artifacts, opened and saved.

use link::calls::files::Heard;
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

/// The panel's Artifacts tab.
pub fn tab(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "The list of artifacts")
}
