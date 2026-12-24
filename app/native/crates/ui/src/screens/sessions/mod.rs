//! The browsers, computers and phones agents use: watched, steered, and their recordings.

use link::calls::screens::Heard;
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
    super::missing(cx, "Live screens")
}

/// What a bot has open, for the panel's Agents tab; nothing without any.
pub fn group(_: &App, _: &mut Cx<App>) -> Option<El> {
    None
}

/// The one that is open in the panel, in place of the list.
pub fn pane(_: &App, _: &mut Cx<App>) -> Option<El> {
    None
}
