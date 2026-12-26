//! The light that passes through the words of what is at work, the one soft shimmer in the app. The words stand in full
//! voice under a thin veil of the page's colour; the light is a gap in the veil, so no letter is drawn anew. A port of
//! today's app's `screens/chat/Shimmer.tsx`.

use std::cell::RefCell;

use rune::{Color, El, LiveRev, Shape, Tx, canvas_with_live, row};

use crate::theme::Theme;
use crate::wake::LIGHT;

const EVERY: f64 = 2.7;
const WIDE: f64 = 94.0;
const SPEED: f64 = 130.0;
/// Too little at a time to see on an edge this soft, and few frames.
const BEAT: f64 = 1.0 / 24.0;
/// The veil makes text read as quiet text does.
const THICK: f32 = 0.355;
/// A bell: how much of the veil is left, from the light's middle to its edge.
const BELL: [(f32, f32); 6] = [
    (0.0, 0.0),
    (0.11, 0.1),
    (0.3, 0.4),
    (0.53, 0.77),
    (0.76, 0.96),
    (1.0, 1.0),
];

struct Stage {
    rev: LiveRev,
    seen: i32,
    calm: bool,
    /// Where the light is, from the words' left edge; none between two.
    at: Option<f64>,
    /// The widest words it went through.
    wide: f32,
}

thread_local! {
    static STAGE: RefCell<Stage> = RefCell::new(Stage {
        rev: LiveRev::new(),
        seen: 0,
        calm: false,
        at: None,
        wide: 0.0,
    });
}

fn veil(off: f32) -> f32 {
    let after = BELL.iter().position(|(x, _)| *x >= off);
    match after {
        None => 1.0,
        Some(0) => 0.0,
        Some(i) => {
            let ((x0, y0), (x1, y1)) = (BELL[i - 1], BELL[i]);
            y0 + (y1 - y0) * (off - x0) / (x1 - x0)
        }
    }
}

fn drawn([w, h]: [f32; 2], scale: f32, mut shape: Shape, page: Color) -> Shape {
    let at = STAGE.with_borrow_mut(|s| {
        s.wide = w;
        s.at
    });
    let mut put = |from: f32, to: f32, much: f32| {
        if to > from {
            let ink = page.alpha(page.a * THICK * much);
            shape = std::mem::take(&mut shape).rect([from, 0.0, to - from, h], ink);
        }
    };
    let Some(at) = at else {
        put(0.0, w, 1.0);
        return shape;
    };
    // In whole pixels, so that no seam shows between two strips.
    let snap = |x: f32| (x * scale).round() / scale;
    let (from, wide) = (snap(at as f32), WIDE as f32);
    let step = snap(3.0).max(1.0 / scale);
    put(0.0, from.min(w), 1.0);
    let mut x = from;
    while x < (from + wide).min(w) {
        let off = ((x + step / 2.0 - from) / (wide / 2.0) - 1.0).abs();
        put(x.max(0.0), (x + step).min(w), veil(off));
        x += step;
    }
    put(x.max(0.0), w, 1.0);
    shape
}

/// `words`, drawn in `t.text`, on the page's own ground.
pub fn through(t: &Theme, words: El) -> El {
    let page = t.bg;
    let rev = STAGE.with_borrow(|s| s.rev.clone());
    let veil = canvas_with_live(&rev, move |size, scale, shape| {
        drawn(size, scale, shape, page)
    });
    row().shrink().min_w(0.0).child(words).child(
        veil.absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .a11y_hidden()
            .on_mount_any(|tx| count(1, tx))
            .on_unmount_any(|tx| count(-1, tx)),
    )
}

fn count(by: i32, tx: &mut Tx) {
    STAGE.with_borrow_mut(|s| s.seen += by);
    tx.wake_after_key(LIGHT, std::time::Duration::ZERO);
    tx.live_only();
}

pub fn settle(calm: bool) {
    STAGE.with_borrow_mut(|s| s.calm = calm);
}

/// `held`: someone types, and no key waits for a frame of this.
pub fn tick(now: f64, held: bool, tx: &mut Tx) {
    STAGE.with_borrow_mut(|s| {
        if s.seen <= 0 || super::cover::page() {
            return;
        }
        let since = now.rem_euclid(EVERY);
        let x = since * SPEED - WIDE;
        let on = !s.calm && !held && x < f64::from(s.wide);
        let at = on.then_some(x);
        if at != s.at {
            s.at = at;
            s.rev.bump();
        }
        if s.calm {
            return;
        }
        let wait = if on { BEAT } else { EVERY - since + 0.001 };
        crate::wake::beat(tx, LIGHT, now, now + wait);
    });
}
