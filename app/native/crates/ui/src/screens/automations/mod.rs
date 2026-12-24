//! What a bot does by itself, and its skills: two pages of the bot's settings.

use link::calls::automations::Heard;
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

/// The same, about skills.
pub(crate) fn learned(_: &mut App, heard: link::calls::skills::Heard) {
    match heard {}
}

/// Automations of the open bot, as a page of Settings.
pub fn page(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "Automations")
}

/// Its skills, as another.
pub fn skills(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "Skills")
}
