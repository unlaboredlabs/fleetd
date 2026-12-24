//! A whole number picked along a line: by the pointer, the arrows, Home and End.

use rune::{Cursor, Cx, Drag, El, Key, KeyEvent, Phase, Tx, el, row};

use crate::State as App;
use crate::theme::{self, drop};

const THUMB: f32 = 16.0;

/// What moved it to `to`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum By {
    /// The pointer holds it.
    Hold,
    /// It let go here.
    Let,
    /// The pointer was taken away: as if it was never touched.
    Drop,
    Key,
}

/// From 1 to `max`, as wide as what holds it. `moved` gets each new place and what brought it there; none: it is off.
pub(super) fn slider(
    cx: &Cx<App>,
    key: String,
    label: String,
    (value, max): (u64, u64),
    moved: Option<fn(&mut App, u64, By)>,
) -> El {
    let t = theme::of(cx);
    let part = (value.clamp(1, max.max(1)) - 1) as f32 / max.saturating_sub(1).max(1) as f32;
    let filled = if moved.is_some() { t.accent_fill } else { t.faint };
    let bar = |share: f32, color| el().flex_basis(0.0).grow(share).h(4.0).radius(2.0).fill(color);
    let thumb = el()
        .size(THUMB, THUMB)
        .radius(THUMB / 2.0)
        .fill(t.raised)
        .border(1.0, t.border)
        .box_shadow(drop(1.0, 2.0, 0.0, t.shadow));
    let out = row()
        .key(key)
        .w_full()
        .h(20.0)
        .items_center()
        .role("slider")
        .label(label)
        .range_value(value as f64, 1.0, max as f64)
        .range_step(1.0)
        .focusable(true)
        .focus_ring(2.0, 4.0, t.focus)
        .radius(4.0)
        .child(bar(part, filled))
        .child(thumb)
        .child(bar(1.0 - part, t.selected));
    let Some(moved) = moved else {
        return out.disabled(true);
    };
    let place = move |x: f32, wide: f32| {
        let part = ((x - THUMB / 2.0) / (wide - THUMB).max(1.0)).clamp(0.0, 1.0);
        1 + (part * (max - 1) as f32).round() as u64
    };
    let step = move |s: &mut App, by: i64| {
        let to = value.saturating_add_signed(by).clamp(1, max);
        if to != value {
            moved(s, to, By::Key);
        }
    };
    out.cursor(Cursor::Pointer)
        .on_drag(move |s: &mut App, d: &mut Drag, _: &mut Tx| {
            let how = match d.phase {
                Phase::Up if d.cancelled() => By::Drop,
                Phase::Up => By::Let,
                Phase::Down | Phase::Move => By::Hold,
            };
            moved(s, place(d.x, d.w), how);
        })
        .on_step(move |s: &mut App, by: i32, _: &mut Tx| step(s, by.into()))
        .on_key(move |s: &mut App, e: &KeyEvent, _: &mut Tx| {
            match e.key {
                Key::Left | Key::Down => step(s, -1),
                Key::Right | Key::Up => step(s, 1),
                Key::Home => step(s, -(max as i64)),
                Key::End => step(s, max as i64),
                _ => return false,
            }
            true
        })
}
