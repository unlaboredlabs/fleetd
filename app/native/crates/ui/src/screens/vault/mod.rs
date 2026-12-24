//! Logins, cards and addresses: a page of Settings, and a bot’s variables.

use rune::{Cx, El};

use super::Part;
use super::settings::parts::{Leaf, to_come};
use crate::State as App;

#[derive(Default)]
pub struct State {}

impl Part for State {}

/// The workspace’s.
pub fn page(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// A bot’s variables; `settings::bot` says whose.
pub fn of_bot(_: &App, cx: &mut Cx<App>) -> Leaf {
    to_come(cx)
}

/// 1Password on the person's Account page: a row of its card "Connected", or nothing.
pub fn account_1password(_: &App, _: &mut Cx<App>) -> Option<El> {
    None
}
