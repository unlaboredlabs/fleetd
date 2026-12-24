//! What the panel's rows are drawn with.

use std::hash::Hash;

use rune::{Cx, TextStyle};

use crate::State as App;
use crate::theme::{self, Theme};

/// All that a row is drawn with beside its own: rows are drawn without a `Cx`.
#[derive(Clone, Copy)]
pub struct Look {
    pub t: &'static Theme,
    pub still: bool,
    /// The hub's clock: it is what every time it sends is by.
    pub now: i64,
    pub h24: bool,
}

impl Look {
    pub fn of(s: &App, cx: &Cx<App>) -> Look {
        let now = s.shell.now;
        Look {
            t: theme::of(cx),
            still: cx.is_reduced_motion(),
            now: now.unwrap_or_else(|| cx.unix_ms() + s.screens.panel.ahead),
            h24: cx.uses_24_hour_time(),
        }
    }

    pub fn env(&self) -> impl Hash + use<> {
        (self.t.dark, self.still, self.h24)
    }

    /// Figures that stand under each other.
    pub fn figures(&self, style: TextStyle) -> TextStyle {
        style.features("'tnum' 1")
    }
}
