use rune::{Cursor, Cx, El, IntoPressHandler, col, row, text};

use crate::icons;
use crate::theme::{self, QUICK, Theme, radius};

/// A checkbox's square alone, for words that aren't plain.
pub fn tick(t: &Theme, on: bool, disabled: bool) -> El {
    let (fill, edge) = match (on, disabled) {
        (true, false) => (t.accent_fill, t.accent_fill),
        (true, true) => (t.faint, t.faint),
        (false, false) => (t.bg, t.control_border),
        (false, true) => (t.hover, t.hairline),
    };
    row()
        .center()
        .size(16.0, 16.0)
        .mt(2.0)
        .radius(radius::XS)
        .fill(fill)
        .border(1.0, edge)
        .children(on.then(|| {
            rune::icon(&icons::CHECK, 12.0)
                .icon_stroke_scale(1.5)
                .color(t.on_accent)
        }))
}

/// A checkbox with its words; a press anywhere on them runs `toggle`.
pub fn check<S, M>(
    cx: &Cx<S>,
    key: impl Into<String>,
    label: impl Into<String>,
    more: Option<String>,
    on: bool,
    disabled: bool,
    toggle: impl IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    let label = label.into();
    let mut words =
        col()
            .min_w(0.0)
            .child(text(label.clone()).font(theme::md()).color(if disabled {
                t.faint
            } else {
                t.text
            }));
    if let Some(more) = more {
        words = words.child(text(more).font(theme::md()).color(if disabled {
            t.faint
        } else {
            t.quiet
        }));
    }
    let el = row()
        .items_start()
        .gap(8.0)
        .key(key.into())
        .role("checkbox")
        .focusable(true)
        .label(label)
        .checked(on)
        .hover_motion(QUICK, QUICK)
        .child(tick(t, on, disabled))
        .child(words);
    if disabled {
        el.disabled(true)
    } else {
        el.cursor(Cursor::Default).on_press(toggle)
    }
}
