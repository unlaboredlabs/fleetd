use rune::{El, row, text};

use crate::theme::{self, Theme, radius};

/// A shortcut as its keys say it, in a hairline box.
pub fn keycap(t: &'static Theme, keys: &str) -> El {
    row()
        .h(18.0)
        .px(4.0)
        .radius(radius::XS)
        .border(1.0, t.hairline)
        .items_center()
        .child(text(keys.to_string()).font(theme::xs()).color(t.quiet))
}
