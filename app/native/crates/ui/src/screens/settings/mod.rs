//! Settings: a sheet over the window, its pages, and those about the person and this computer.

use link::calls::settings::Heard;

use super::Part;
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// What the link says.
pub(crate) fn heard(_: &mut App, heard: Heard) {
    match heard {}
}

/// The pages, in the sidebar's order.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    General,
    Devices,
    Notifications,
}
