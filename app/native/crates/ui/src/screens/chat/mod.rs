use rune::{Cx, El};

/// What this screen keeps while it is open.
#[derive(Default)]
pub struct State {
    /// A message to bring into view once it is here.
    pub goto: Option<String>,
}

pub fn view(_: &crate::State, _: &mut Cx<crate::State>) -> El {
    super::missing("Chat")
}
