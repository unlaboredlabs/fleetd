//! What the panel's rows are drawn with, and the pieces its lists share.

use std::hash::Hash;

use rune::{Align, Cx, El, TextStyle, Tx, col, row, text};

use crate::State as App;
use crate::icons::{self, icon};
use crate::theme::{self, TRAVEL, Theme, Weight, radius};

/// All that a row is drawn with beside its own: rows are drawn without a `Cx`.
#[derive(Clone, Copy)]
pub struct Look {
    pub t: &'static Theme,
    pub still: bool,
    /// The hub's clock: it is what every time it sends is by.
    pub now: i64,
    pub h24: bool,
}

impl Look {
    pub fn of(s: &App, cx: &Cx<App>) -> Look {
        let now = s.shell.now;
        Look {
            t: theme::of(cx),
            still: cx.is_reduced_motion(),
            now: now.unwrap_or_else(|| cx.unix_ms() + s.screens.panel.ahead),
            h24: cx.uses_24_hour_time(),
        }
    }

    pub fn env(&self) -> impl Hash + use<> {
        (self.t.dark, self.still, self.h24)
    }

    /// Figures that stand under each other.
    pub fn figures(&self, style: TextStyle) -> TextStyle {
        style.features("'tnum' 1")
    }
}

/// A group's label: its words, and how many.
pub fn group(look: &Look, label: &str, count: Option<usize>) -> El {
    heading().w_full().child(counted(look, row().shrink(), label, count))
}

fn heading() -> El {
    row().items_center().gap(8.0).h(44.0).pt(12.0).pb(4.0).px(8.0)
}

fn counted(look: &Look, el: El, label: &str, count: Option<usize>) -> El {
    let t = look.t;
    let mut style = theme::md().strong().lh(18.0);
    style.tracking = -0.14;
    let count = count.map(|n| {
        text(n.to_string())
            .font(look.figures(theme::xs()))
            .color(t.faint)
    });
    el.items_center()
        .gap(8.0)
        .min_w(0.0)
        .child(
            text(label.to_string())
                .font(style)
                .color(t.text)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
        .children(count)
}

/// A label that folds what is under it.
pub fn fold(
    look: &Look,
    key: &str,
    label: &str,
    count: usize,
    open: bool,
    press: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let turn = if open { std::f32::consts::FRAC_PI_2 } else { 0.0 };
    let chevron = icon(&icons::CHEVRON_RIGHT, 12.0, look.t.faint)
        .icon_rotation(turn)
        .motion(TRAVEL);
    let button = row()
        .key(key.to_string())
        .role("button")
        .label(format!("{label}, {count}"))
        .expanded(open)
        .focusable(true)
        .radius(radius::SM)
        .focus_ring(2.0, 2.0, look.t.focus)
        .on_press(press);
    heading().child(counted(look, button, label, Some(count)).child(chevron))
}

/// One quiet line where rows would be.
pub fn note(look: &Look, words: impl Into<String>) -> El {
    row().pt(12.0).px(8.0).child(
        text(words.into())
            .font(theme::sm().lh(20.0))
            .color(look.t.quiet)
            .wrap(),
    )
}

/// In place of a whole tab: what it is empty of, what will come, and what helps.
pub fn empty(look: &Look, title: &str, line: &str, action: Option<El>) -> El {
    let t = look.t;
    let words = |words: &str, style, color| {
        text(words.to_string())
            .font(style)
            .color(color)
            .align(Align::Center)
            .wrap()
    };
    let line = (!line.is_empty()).then(|| words(line, theme::md(), t.quiet));
    col()
        .w_full()
        .grow(1.0)
        .center()
        .gap(4.0)
        .px(24.0)
        .pb(32.0)
        .child(words(title, theme::md().strong(), t.text))
        .children(line)
        .children(action.map(|a| row().pt(8.0).child(a)))
}
