//! An empty or an error state, the same wherever it shows (a page, the panel, a pane): centred, a quarter of the
//! window down, its mark, one headline, a line of what will show here, and the action that gets out of it.

use rune::{Cx, El, col, el, row, text};

use crate::glyph::{Glyph, glyph};
use crate::theme::{self, Weight, radius};

/// `line` may be empty.
pub fn empty<S>(
    cx: &Cx<S>,
    title: impl Into<String>,
    line: impl Into<String>,
    actions: Vec<El>,
) -> El {
    let t = theme::of(cx);
    let line = line.into();
    let mark = row()
        .center()
        .size(40.0, 40.0)
        .mb(8.0)
        .radius(radius::MD)
        .fill(t.row_on)
        .child(glyph(t, Glyph::Queued, "", 3.0));
    let words = |words: String| text(words).wrap().align(rune::Align::Center);
    col()
        .w_full()
        .h_full()
        .items_center()
        // Of the window, not of the pane: a pane under a bar and one without it hold it at the same height.
        .child(el().h(cx.window_size().1 * 0.24).shrink())
        .child(
            col()
                .items_center()
                .gap(4.0)
                .w_full()
                .max_w(360.0)
                .px(16.0)
                .pb(16.0)
                .child(mark)
                .child(
                    words(title.into())
                        .font(theme::md().strong())
                        .color(t.text)
                        .role("heading"),
                )
                .children((!line.is_empty()).then(|| words(line).font(theme::md()).color(t.quiet)))
                .children((!actions.is_empty()).then(|| row().gap(8.0).mt(12.0).children(actions))),
        )
}
