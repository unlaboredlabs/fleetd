//! A chat's picture, large, over everything: fit to the window, its caption under it. Escape, the cross or a press
//! beside it closes it; ← and → step through every picture of the chat.

use link::model::{Block, Image, Message};
use rune::{Cx, El, IntoPressHandler, Key, KeyEvent, SurfaceFit, Tx, col, el, row, text};

use crate::State;
use crate::icons;
use crate::kit::icon_button;
use crate::theme::{self, radius};

/// Every picture of the messages at hand, in their order, with what is said under it.
fn all(messages: &[Message]) -> impl Iterator<Item = (&Image, &str)> {
    messages.iter().flat_map(|m| {
        let blocks = m.parts.iter().filter_map(|p| match &p.block {
            Some(Block::Image { image, caption }) => Some((image, caption.as_str())),
            _ => None,
        });
        blocks.chain(m.images.iter().map(|i| (i, "")))
    })
}

pub(super) fn open(s: &mut State, attachment: &str) {
    s.screens.chat.pictures.enlarge(attachment);
    s.screens.chat.viewing = Some(attachment.to_string());
}

fn step(s: &mut State, by: isize) {
    let ready = &s.screens.chat.pictures;
    let shown: Vec<&str> = all(&s.messages)
        .map(|(i, _)| i.attachment.as_str())
        .filter(|a| ready.has(a))
        .collect();
    let at = shown.iter().position(|a| Some(*a) == s.screens.chat.viewing.as_deref());
    let next = at.and_then(|i| shown.get(i.checked_add_signed(by)?));
    if let Some(next) = next.map(ToString::to_string) {
        open(s, &next);
    }
}

fn close(s: &mut State) {
    s.screens.chat.viewing = None;
    s.screens.chat.pictures.shrink();
}

/// Over the whole window, the sidebar too.
pub fn layer(s: &State, cx: &mut Cx<State>) -> Option<El> {
    let viewing = s.screens.chat.viewing.as_deref()?;
    let (image, caption) = all(&s.messages).find(|(i, _)| i.attachment == viewing)?;
    let pixels = s.screens.chat.pictures.large(viewing)?;
    let t = theme::of(cx);
    let (w, h) = cx.window_size();
    let (iw, ih) = (image.width.max(1) as f32, image.height.max(1) as f32);
    let under = if caption.is_empty() { 0.0 } else { 28.0 };
    let k = ((w - 128.0) / iw).min((h - 64.0 - under) / ih).min(1.0);
    let size = ((iw * k).round().max(48.0), (ih * k).round().max(48.0));
    let name = if image.name.is_empty() { "Image" } else { &image.name };
    let picture = t
        .sheet_lift(el().size(size.0, size.1).radius(radius::MD))
        .pixels_fit(pixels.pixels(), SurfaceFit::Fit)
        .hit()
        .role("img")
        .label(name.to_string());
    let words = (!caption.is_empty()).then(|| {
        text(caption.to_string())
            .font(theme::sm())
            .color(t.quiet)
            .wrap()
            .align(rune::Align::Center)
            .max_w(640.0)
    });
    let button = |cx: &Cx<State>, key: &str, glyph, says: &str, by: isize| {
        icon_button(cx, key, glyph, says, 32.0, move |s: &mut State, _: &mut Tx| step(s, by))
    };
    let of = all(&s.messages).filter(|(i, _)| s.screens.chat.pictures.has(&i.attachment));
    let many = of.count() > 1;
    let sides = many.then(|| {
        let before = button(cx, "viewer.before", &icons::CHEVRON_LEFT, "The picture before", -1);
        let after = button(cx, "viewer.after", &icons::CHEVRON_RIGHT, "The next picture", 1);
        row()
            .pin(Some(12.0), None, Some(12.0), None)
            .h(h)
            .items_center()
            .justify_between()
            .child(before)
            .child(after)
    });
    let shut = icon_button(cx, "viewer.close", &icons::X, "Close", 32.0, |s: &mut State, _: &mut Tx| close(s))
        .autofocus();
    Some(
        col()
            .key("viewer")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .center()
            .gap(8.0)
            .fill(t.bg.alpha(0.94))
            .role("dialog")
            .label(name.to_string())
            .on_key(|s: &mut State, e: &KeyEvent, _: &mut Tx| {
                match e.key {
                    Key::Left => step(s, -1),
                    Key::Right => step(s, 1),
                    _ => return false,
                }
                true
            })
            .on_press(|s: &mut State, _: &mut Tx| close(s))
            .modal_handler(true, IntoPressHandler::into_tx_handler(|s: &mut State, _: &mut Tx| close(s)))
            .transition(theme::fade())
            .child(picture)
            .children(words)
            .children(sides)
            .child(shut.pin(None, Some(12.0), Some(12.0), None)),
    )
}
