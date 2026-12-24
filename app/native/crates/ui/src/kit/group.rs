//! What stands between the rows of a list in the panel: a group's label with how many, a fold that opens what is under
//! it, one quiet line where rows would be. A list's rows are inset by 8, so the words start on the rows' own edge.

use rune::{Cursor, El, IntoPressHandler, row, text};

use crate::icons::{self, icon};
use crate::theme::{self, QUICK, Theme, Weight, radius};

fn words(t: &Theme, label: &str, count: usize) -> [Option<El>; 2] {
    let mut style = theme::md().strong().lh(18.0);
    style.tracking = -0.14;
    let label = text(label.to_string()).font(style).color(t.text);
    let count = (count > 0).then(|| {
        text(count.to_string())
            .font(theme::xs().features("'tnum' 1"))
            .color(t.faint)
    });
    [Some(label.truncate().min_w(0.0)), count]
}

fn line() -> El {
    row()
        .w_full()
        .items_center()
        .gap(8.0)
        .min_h(28.0)
        .mt(12.0)
        .mb(4.0)
        .px(8.0)
}

/// A group's label with how many, none for 0, and what sits at its end: an add button.
pub fn group(t: &'static Theme, label: &str, count: usize, end: Option<El>) -> El {
    let [label, count] = words(t, label, count);
    line()
        .children(label.map(|l| l.role("heading")))
        .children(count)
        .children(end.map(|e| row().grow(1.0).justify_end().my(-4.0).child(e)))
}

/// The label that opens and closes what is under it.
pub fn fold<M>(
    t: &'static Theme,
    key: impl Into<String>,
    label: &str,
    count: usize,
    open: bool,
    toggle: impl IntoPressHandler<M>,
) -> El {
    let turn = if open {
        std::f32::consts::FRAC_PI_2
    } else {
        0.0
    };
    line().child(
        row()
            .key(key.into())
            .items_center()
            .gap(8.0)
            .min_w(0.0)
            .radius(radius::SM)
            .role("button")
            .label(label.to_string())
            .expanded(open)
            .focusable(true)
            .focus_ring(2.0, 2.0, t.focus)
            .cursor(Cursor::Pointer)
            .on_press(toggle)
            .children(words(t, label, count).into_iter().flatten())
            .child(
                icon(&icons::CHEVRON_RIGHT, 12.0, t.faint)
                    .rotate(turn)
                    .rotate_motion(QUICK),
            ),
    )
}

/// One quiet line where a list's own rows would be, when it has none and something follows.
pub fn note(t: &Theme, words: impl Into<String>) -> El {
    row().w_full().pt(12.0).px(8.0).child(
        text(words.into())
            .font(theme::sm().lh(20.0))
            .color(t.quiet)
            .wrap(),
    )
}
