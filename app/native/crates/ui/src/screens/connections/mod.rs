//! What the workspace is connected to: the apps and servers bots reach, a sheet of its own (`Place::Connections`), and the
//! hosts of its code, a page of Settings.

use link::calls::connections::Heard;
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

/// Apps and servers, until they have their sheet.
pub fn page(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// GitHub, GitCafe, Origin.
pub fn hosts(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// GitHub on the person's Account page: a row of its card "Connected", or nothing.
pub fn account_github(_: &App, _: &mut Cx<App>) -> Option<rune::El> {
    None
}
