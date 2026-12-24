//! What a message carries besides words: approvals, asks, sealed secrets, sign-ins.

use link::model::Message;
use rune::{Cx, El};

/// The card under a message's words, or none.
pub fn card(_: &crate::State, _message: &Message, _: &mut Cx<crate::State>) -> Option<El> {
    None
}
