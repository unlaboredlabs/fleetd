//! Providers, the default models and those one may pick: a page of Settings.

use rune::Cx;

use super::Part;
use super::settings::parts::{Leaf, to_come};
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// AI & models.
pub fn page(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}
