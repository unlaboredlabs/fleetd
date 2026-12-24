//! Charts, tables, diffs and the other blocks in chats and reports.

pub mod format;
mod layout;
pub mod plot;
pub mod spec;

use super::Part;

#[derive(Default)]
pub struct State {}

impl Part for State {}
