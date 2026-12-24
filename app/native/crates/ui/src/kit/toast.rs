//! One line at the window's lower right that says what just happened, and goes by itself.

use rune::{Cx, El, IntoPressHandler, Tx, col, row, text};

use super::avatar::dot;
use crate::State;
use crate::screens::{self, Screen};
use crate::theme::{self, Weight, radius};

pub struct Toast {
    title: String,
    more: String,
    /// When it goes, on the window's clock; set by the first poll that sees it.
    until: Option<f64>,
}

const STAYS: f64 = 6.0;
/// The composer's room at the chat's end, with one line in it.
const COMPOSER: f32 = 76.0;

impl Toast {
    pub fn new(title: impl Into<String>, more: impl Into<String>) -> Toast {
        Toast {
            title: title.into(),
            more: more.into(),
            until: None,
        }
    }
}

pub(crate) fn tick(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    let Some(toast) = &mut s.toast else {
        return false;
    };
    let until = *toast.until.get_or_insert(now + STAYS);
    if now >= until {
        s.toast = None;
        return true;
    }
    tx.wake_after_key(
        crate::wake::TOAST,
        std::time::Duration::from_secs_f64(until - now),
    );
    false
}

pub(crate) fn layer(s: &State, cx: &mut Cx<State>) -> Option<El> {
    let toast = s.toast.as_ref()?;
    let t = theme::of(cx);
    let (w, h) = cx.window_size();
    let mut words = col().grow(1.0).min_w(0.0).gap(2.0).child(
        text(toast.title.clone())
            .wrap()
            .font(theme::md().strong())
            .color(t.text),
    );
    if !toast.more.is_empty() {
        words = words.child(
            text(toast.more.clone())
                .wrap()
                .font(theme::md())
                .color(t.quiet),
        );
    }
    let close = (|s: &mut State, _: &mut Tx| s.toast = None).into_tx_handler();
    let card = row()
        .key(format!("toast.{}", toast.title))
        .role("status")
        .label(format!("{}. {}", toast.title, toast.more))
        .w(380.0_f32.min(w - 32.0))
        .items_start()
        .gap(12.0)
        .padding(12.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .hit()
        .on_press(close)
        .on_mount_any(|tx| tx.wake_after_key(crate::wake::TOAST, std::time::Duration::ZERO))
        .child(row().h(20.0).items_center().child(dot(t.quiet, 6.0)))
        .child(words)
        .transition(theme::pop(cx.is_reduced_motion()));
    // Over the composer, never on its Send and Stop.
    let chat = s.open.is_some() && screens::shown(s) == Screen::Chat;
    Some(
        col()
            .key("toasts")
            .absolute(0.0, 0.0)
            .w(w)
            .h(h)
            .padding(16.0)
            .pb(if chat { COMPOSER } else { 16.0 })
            .items_end()
            .justify_end()
            .child(t.menu_lift(card)),
    )
}
