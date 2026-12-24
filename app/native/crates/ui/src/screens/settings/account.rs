use link::calls::settings::Heard;
use rune::Cx;
use super::parts::{Leaf, to_come};
use crate::State as App;
pub(super) fn heard(_: &mut App, _: Heard) {}
pub(super) fn page(_: &App, cx: &mut Cx<App>) -> Leaf { to_come(cx) }
