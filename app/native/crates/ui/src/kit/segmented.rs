use rune::{Cursor, El, Tx, row, text};

use crate::State;
use crate::theme::{self, Theme, Weight, radius};

/// A few views or values side by side, one of them pressed. `options`: a value and its word.
pub fn segmented(
    t: &'static Theme,
    key: &str,
    label: &str,
    options: &[(&str, &str)],
    on: &str,
    choose: impl Fn(&mut State, &str, &mut Tx) + Clone + 'static,
) -> El {
    let one = |(value, word): &(&str, &str)| {
        let (value, choose) = (value.to_string(), choose.clone());
        let pressed = value == on;
        let ink = if pressed { t.text } else { t.quiet };
        let el = row()
            .key(format!("{key}/{value}"))
            .h(24.0)
            .px(12.0)
            .center()
            .radius(radius::SM)
            .role("button")
            .a11y_selected(pressed)
            .label(word.to_string())
            .focusable(true)
            .focus_ring(2.0, 0.0, t.focus)
            .cursor(Cursor::Pointer)
            .hover_group()
            .child(
                text(word.to_string())
                    .font(theme::xs().medium())
                    .color(ink)
                    .group_color(t.text)
                    .nowrap(),
            )
            .on_press(move |s: &mut State, tx: &mut Tx| choose(s, &value, tx));
        if !pressed {
            return el;
        }
        let near = theme::drop(1.0, 2.0, 0.0, t.shadow.alpha(0.05));
        el.fill(t.raised)
            .box_shadow(theme::ring(t.hairline))
            .box_shadow(near)
    };
    row()
        .padding(2.0)
        .gap(2.0)
        .radius(radius::MD)
        .fill(t.inset)
        .border(1.0, t.hairline)
        .role("group")
        .label(label.to_string())
        .children(options.iter().map(one))
}
