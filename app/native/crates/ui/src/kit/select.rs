//! Words a person can select.

use rune::El;

use crate::theme::Theme;

pub trait Selects {
    /// Can be selected, in today's app's colour: Rune's own is white, which a light ground doesn't show.
    fn selects(self, t: &Theme) -> Self;
}

impl Selects for El {
    fn selects(self, t: &Theme) -> El {
        self.selectable(true).selection_color(t.focus.alpha(0.24))
    }
}
