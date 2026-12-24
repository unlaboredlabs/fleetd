//! Every bot's work at a glance.

mod filters;
mod model;
pub mod plot;
mod trend;

use std::collections::BTreeMap;
use std::sync::Arc;

use link::conn::CallError;
use link::calls::factory::{Figures, Heard, Want};
use rune::{Cx, El};

use super::Part;
use crate::State as App;

#[derive(Default)]
pub struct State {
    /// Whether this workspace counts merges at all; none until it said so.
    has: Option<bool>,
    answers: BTreeMap<Want, Result<Arc<Figures>, CallError>>,
}

impl Part for State {}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let page = &mut s.screens.factory;
    match heard {
        Heard::Has(has) => page.has = Some(has),
        Heard::Figures(want, answer) => {
            page.answers.insert(want, answer);
        }
    }
}

pub fn view(_: &App, cx: &mut Cx<App>) -> El {
    super::missing(cx, "Factory")
}
