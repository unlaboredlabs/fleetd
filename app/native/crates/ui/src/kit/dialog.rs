//! A dialog over a dimmed window, and a popover beside what opened it.

use rune::{Align, Cx, El, IntoPressHandler, Side, Tx, TxHandler, col, el, row, text};

use crate::icons;
use crate::theme::{self, Weight, radius};

pub struct Dialog {
    pub title: String,
    /// Quiet words under the title.
    pub words: Option<String>,
    pub body: Vec<El>,
    /// Buttons, the main one last.
    pub foot: Vec<El>,
    pub width: f32,
}

/// `dialog(cx, "rename", Dialog{..}, |s, _| s.x = None)`: a layer over the whole window; Escape, the cross and a press
/// outside run `close`. The first field or button gets the focus, or the one with `autofocus`.
pub fn dialog<S: 'static, M>(
    cx: &Cx<S>,
    key: &str,
    d: Dialog,
    close: impl IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    let still = cx.is_reduced_motion();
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
    let mut titles = col().grow(1.0).min_w(0.0).gap(2.0).child(
        text(d.title.clone())
            .font(theme::md().strong())
            .color(t.text)
            .role("heading")
            .wrap(),
    );
    if let Some(words) = d.words {
        titles = titles.child(text(words).font(theme::md()).color(t.quiet).wrap());
    }
    // A long one fades towards the buttons.
    let body = (!d.body.is_empty()).then(|| {
        col()
            .shrink()
            .min_h(0.0)
            .px(16.0)
            .py(8.0)
            .gap(12.0)
            .scroll(rune::ScrollSpec::default())
            .scroll_edge_fade(24.0)
            .children(d.body)
    });
    let mut card = col()
        .key(key.to_string())
        .role("dialog")
        .label(d.title)
        .w(d.width.min(w - 64.0))
        .max_h(h * 0.76)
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
        .children(body)
        .modal_handler(true, close.clone());
    if !d.foot.is_empty() {
        card = card.child(
            row()
                .justify_end()
                .gap(8.0)
                .pt(12.0)
                .px(16.0)
                .pb(16.0)
                .children(d.foot),
        );
    }
    let card = t.sheet_lift(card).transition(theme::pop(still));
    let over = el()
        .key(format!("{key}-over"))
        .absolute(0.0, 0.0)
        .w(w)
        .h(h)
        .fill(rune::Color::BLACK.alpha(0.32))
        .on_press(close)
        .transition(theme::fade())
        .child(col().w_full().pt(h * 0.12).items_center().child(card));
    super::covers(over)
}

/// A small surface beside the element `anchor`, for a choice or an explanation that isn't a menu. It takes no focus from
/// the page behind it until the keyboard goes there; Escape and a press outside run `close`.
pub fn popover<S: 'static, M>(
    cx: &Cx<S>,
    key: &str,
    anchor: &str,
    side: Side,
    align: Align,
    body: El,
    close: impl IntoPressHandler<M>,
) -> [El; 2] {
    let t = theme::of(cx);
    let close: TxHandler = close.into_tx_handler();
    let over = el()
        .key(format!("{key}-out"))
        .role("none")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .hover_passes_below()
        .wheel_dismiss_below(true)
        .anchored_backdrop(anchor.to_string())
        .on_press(close.clone());
    let card = col()
        .key(key.to_string())
        .role("dialog")
        .min_w(220.0)
        .max_w(452.0)
        .padding(12.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .child(body)
        .hit()
        .on_press(TxHandler::any(|tx: &mut Tx| tx.live_only()))
        .preserve_focus_on_press(true)
        .on_escape_handler(close)
        .anchored_fit(anchor.to_string(), side, align, 6.0)
        .focus_return(anchor.to_string())
        .transition(theme::pop(cx.is_reduced_motion()));
    [over, t.menu_lift(card)]
}

#[cfg(test)]
mod tests {
    use rune::{Env, Runtime};

    use super::*;

    /// Its title and how tall what it holds is.
    type Ask = (&'static str, Option<f32>);

    /// How tall a dialog 440 wide stands.
    fn tall(ask: Ask) -> f32 {
        let view = |ask: &Ask, cx: &mut Cx<Ask>| {
            let d = Dialog {
                title: ask.0.into(),
                words: None,
                body: ask.1.iter().map(|h| el().h(*h)).collect(),
                foot: vec![el().w(80.0).h(28.0)],
                width: 440.0,
            };
            dialog(cx, "ask", d, |_: &mut Ask| {})
        };
        let mut rt = Runtime::new(ask, view, (900.0, 600.0), Env::new(false, 1.0));
        for _ in 0..5 {
            rt.frame(0.1);
        }
        let [_, _, w, h] = rt.presented("ask").unwrap().0;
        assert_eq!(w, 440.0);
        h
    }

    #[test]
    fn a_long_title_goes_on_in_a_second_line() {
        let one = tall(("Reset?", None));
        let two = tall((
            "Reset the words for reviewing a pull request to the built-in ones?",
            None,
        ));
        assert!(two >= one + 16.0, "{one} and {two}");
    }

    #[test]
    fn without_a_body_the_buttons_follow_the_title() {
        assert_eq!(tall(("Reset?", Some(20.0))) - tall(("Reset?", None)), 36.0);
    }
}
