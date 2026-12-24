//! What a message carries besides words: approvals, asks, sealed secrets, sign-ins.

use link::calls::approvals;
use link::model::Message;
use rune::{Cx, El};

/// Typed but not sent, and what was just answered.
#[derive(Default)]
pub struct Cards {}

impl Cards {
    pub fn apply(&mut self, _heard: approvals::Heard) {}
}

/// The card under a message's words, or none.
pub fn card(_: &crate::State, _message: &Message, _: &mut Cx<crate::State>) -> Option<El> {
    None
}
