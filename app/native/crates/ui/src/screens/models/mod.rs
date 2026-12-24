//! Providers, the default models and those one may pick: a page of Settings.

use link::calls::models::Heard;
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

/// AI & models.
pub fn page(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// "AI plans" on the person's Account page: a card of its own, or nothing.
pub fn account_plans(_: &App, _: &mut Cx<App>) -> Option<rune::El> {
    None
}
