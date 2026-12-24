//! What only owners and admins have: people, usage, billing, the audit log. Pages of Settings.

use rune::Cx;

use super::Part;
use super::settings::parts::{Leaf, to_come};
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// Who is in the workspace.
pub fn people(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// How they sign in, in the cloud.
pub fn signin(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// Which way the agents’ browsers go out, in the cloud.
pub fn browser(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// Dev servers shared as links.
pub fn share(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// Time and spend.
pub fn usage(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// The plan, credits and invoices, in the cloud.
pub fn billing(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// Who did what.
pub fn audit(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}
