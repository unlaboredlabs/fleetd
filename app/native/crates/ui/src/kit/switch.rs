use rune::{Cx, El, IntoPressHandler, el};

use crate::theme::{self, TRAVEL, drop};

/// On or off, at once. `label` is what it switches: the words beside it are the row's.
pub fn switch<S, M>(
    cx: &Cx<S>,
    key: impl Into<String>,
    label: impl Into<String>,
    on: bool,
    disabled: bool,
    toggle: impl IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    let (track, thumb) = match (on, disabled) {
        // Neither can be turned; the one that is on keeps some of its ink, so that they are told apart at a glance.
        (true, true) => (t.switch_on.alpha(0.4), rune::Color::WHITE),
        (false, true) => (t.hairline, rune::Color::WHITE),
        (true, false) => (t.switch_on, t.switch_thumb),
        (false, false) => (t.control_border, rune::Color::WHITE),
    };
    let thumb = el()
        .key("thumb")
        .size(16.0, 16.0)
        .absolute(if on { 16.0 } else { 2.0 }, 2.0)
        .radius(8.0)
        .fill(thumb)
        .box_shadow(drop(1.0, 2.0, 0.0, rune::Color::BLACK.alpha(0.18)))
        .box_shadow(rune::Shadow {
            spread: 0.5,
            color: rune::Color::BLACK.alpha(0.08),
            ..rune::Shadow::default()
        });
    let el = el()
        .key(key.into())
        .size(34.0, 20.0)
        .radius(10.0)
        .fill(track)
        .role("switch")
        .label(label)
        .checked(on)
        .focusable(true)
        .motion(if cx.is_reduced_motion() {
            rune::Spring::NONE
        } else {
            TRAVEL
        })
        .child(thumb);
    if disabled {
        el.disabled(true)
    } else {
        el.on_press(toggle)
    }
}
