use rune::{Cx, El};

/// What this screen keeps while it is open.
#[derive(Default)]
pub struct State {}

pub fn view(_: &crate::State, cx: &mut Cx<crate::State>) -> El {
    super::missing(cx, "Bots, prompts and memory")
}
