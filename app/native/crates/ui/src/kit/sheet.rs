//! A sheet at the window's right side, over a dimmed window: something to read beside what opened it.

use rune::{Cx, Effect, El, IntoPressHandler, Transition, TxHandler, Vec2, col, el, row, text};

use crate::icons;
use crate::theme::{self, Weight, radius};

pub struct Sheet {
    pub title: String,
    /// Quiet words under the title.
    pub words: Option<String>,
    /// It takes the room between the title and the buttons, and scrolls by itself.
    pub body: El,
    /// Buttons, the main one last.
    pub foot: Vec<El>,
}

const EDGE: f32 = 16.0;
const WIDE: f32 = 480.0;
/// The body's own width, for what has to measure itself.
pub fn sheet_room(window: f32) -> f32 {
    WIDE.min(window - 2.0 * EDGE) - 32.0
}

/// In from a little to the right.
fn slide(still: bool) -> Transition {
    let mut out = theme::fade();
    if !still {
        out.insertion = Effect {
            offset: Vec2::new(16.0, 0.0),
            ..out.insertion
        };
    }
    out
}

/// `sheet(cx, "steps", Sheet{..}, |s, _| s.x = None)`: Escape, the cross and a press outside run `close`.
pub fn sheet<S: 'static, M>(
    cx: &Cx<S>,
    key: &str,
    d: Sheet,
    close: impl IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    let close: TxHandler = close.into_tx_handler();
    let (w, h) = cx.window_size();
    let cross = super::icon_button(
        cx,
        format!("{key}-close"),
        &icons::X,
        "Close",
        28.0,
        close.clone(),
    )
    .mt(-4.0)
    .mr(-4.0);
    let title = text(d.title.clone())
        .font(theme::md().strong())
        .color(t.text)
        .role("heading")
        .wrap();
    let words = d
        .words
        .map(|w| text(w).font(theme::md()).color(t.quiet).wrap());
    let titles = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(2.0)
        .child(title)
        .children(words);
    let foot = (!d.foot.is_empty()).then(|| {
        row()
            .justify_end()
            .gap(8.0)
            .pt(12.0)
            .px(16.0)
            .pb(16.0)
            .children(d.foot)
    });
    let card = col()
        .key(key.to_string())
        .role("dialog")
        .label(d.title)
        .w(WIDE.min(w - 2.0 * EDGE))
        .h(h - 2.0 * EDGE)
        .radius(radius::CARD)
        .fill(t.raised)
        .hit()
        .child(
            row()
                .items_start()
                .gap(8.0)
                .pt(16.0)
                .px(16.0)
                .pb(8.0)
                .child(titles)
                .child(cross),
        )
        .child(col().w_full().grow(1.0).min_h(0.0).child(d.body))
        .children(foot)
        .modal_handler(true, close.clone());
    let card = t.sheet_lift(card).transition(slide(cx.is_reduced_motion()));
    let over = el()
        .key(format!("{key}-over"))
        .absolute(0.0, 0.0)
        .w(w)
        .h(h)
        .fill(rune::Color::BLACK.alpha(0.32))
        .on_press(close)
        .transition(theme::fade())
        .child(row().w_full().padding(EDGE).justify_end().child(card));
    super::covers(over)
}
