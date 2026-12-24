//! A filter: what it is set to, and a chevron for the menu of what else it can be.

use rune::{El, HasPopup, IntoPressHandler, row, text};

use crate::icons;
use crate::theme::{self, QUICK, Theme, Weight, radius};

/// `press` opens the menu under `key`; `open` while it is.
pub fn chip<M>(
    t: &'static Theme,
    key: &str,
    label: impl Into<String>,
    open: bool,
    press: impl IntoPressHandler<M>,
) -> El {
    let label = label.into();
    row()
        .key(key.to_string())
        .role("button")
        .has_popup(HasPopup::Menu)
        .expanded(open)
        .label(label.clone())
        .focusable(true)
        .on_press(press)
        .items_center()
        .gap(6.0)
        .h(28.0)
        .px(10.0)
        .max_w(240.0)
        .radius(radius::SM)
        .fill(if open { t.hover } else { t.raised })
        .hover(t.hover)
        .hover_motion(QUICK, QUICK)
        .press(t.selected)
        .border(1.0, t.text.alpha(0.13))
        .box_shadow(theme::drop(
            1.0,
            1.0,
            0.0,
            t.shadow.alpha(t.shadow.a * 0.45),
        ))
        .child(
            text(label)
                .font(theme::md().medium())
                .color(t.text)
                .truncate()
                .min_w(0.0),
        )
        .child(icons::icon(&icons::CHEVRON_DOWN, 12.0, t.quiet))
}
