//! What a bot is told and may do: pages of Settings. `settings::bot` says which bot is open there.

use link::calls::bots::Heard;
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

/// The name of a bot the sidebar doesn't list: an archived one's.
pub fn title(_: &App, _: &link::model::BotId) -> Option<String> {
    None
}

/// Every bot, and an open one when `settings::open_bot` was asked.
pub fn page(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// What every bot gets.
pub fn defaults(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// What the leads remember of the person.
pub fn memory(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// A bot’s own first page: its name, look, repositories, computer.
pub fn bot(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// A bot’s memory.
pub fn of_bot(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// What fleetd itself tells its agents.
pub fn prompts(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// Who merges, what it asks about, what it may use.
pub fn rules(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}
