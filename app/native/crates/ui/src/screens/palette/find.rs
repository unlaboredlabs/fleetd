//! Find in the open chat (⌘F), and what the palette finds by asking the hub.

use link::calls::find::Heard;
use rune::{Cx, El};

use crate::State;

/// The field at the chat's top, while something is looked for there.
pub fn field(_: &State, _: &mut Cx<State>) -> Option<El> {
    None
}

/// What the link says.
pub(crate) fn heard(_: &mut State, heard: Heard) {
    match heard {}
}
