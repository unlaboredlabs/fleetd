//! While CI runs on what merges now, a short band of dither steps along its card's top edge, then rests. The only thing
//! here that moves by itself, on the glyphs' own beat; a step draws the band again and nothing else.

use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use rune::{Color, Cx, El, LiveRev, Tx, canvas_with_live};

use crate::State as App;
use crate::wake::PULLS;

const BEAT: f64 = 0.12;
/// The band's steps of a round of this many beats; it is out of sight for the others.
const STEPS: u64 = 18;
const ROUND: u64 = 24;
/// Its width of the card's.
const WIDE: f32 = 0.24;

#[derive(Default)]
struct Shared {
    rev: LiveRev,
    step: Cell<u64>,
    seen: Cell<u32>,
    calm: Cell<bool>,
}

#[derive(Default)]
pub struct Band(Rc<Shared>);

impl Band {
    /// Whether it stands still follows the window: with less motion, or behind another, it is one faint line.
    pub fn settle(&self, cx: &Cx<App>) {
        let calm = cx.is_reduced_motion() || !cx.window_focused();
        if self.0.calm.replace(calm) != calm {
            self.0.rev.bump();
        }
    }

    pub fn view(&self, color: Color) -> El {
        let band = self.0.clone();
        let el = canvas_with_live(&self.0.rev, move |[w, h], _, mut shape| {
            let (from, to, alpha) = if band.calm.get() {
                (0.0, w, 0.35)
            } else {
                let from = w * WIDE * (5.2 * band.step.get() as f32 / (STEPS - 1) as f32 - 1.0);
                (from.max(0.0), (from + w * WIDE).min(w), 1.0)
            };
            let ink = color.alpha(color.a * alpha);
            let mut x = (from / 2.0).round() * 2.0;
            while x + 2.0 <= to {
                shape = shape.rect([x + 1.0, 0.0, 1.0, h / 2.0], ink);
                shape = shape.rect([x, h / 2.0, 1.0, h / 2.0], ink);
                x += 2.0;
            }
            shape
        });
        let band = self.0.clone();
        el.a11y_hidden().on_visible_any(move |seen, tx| {
            let n = band.seen.get();
            band.seen.set(if seen { n + 1 } else { n.saturating_sub(1) });
            tx.wake_after_key(PULLS, Duration::ZERO);
        })
    }

    pub fn tick(&self, now: f64, tx: &mut Tx) {
        let band = &self.0;
        if band.seen.get() == 0 || band.calm.get() {
            return;
        }
        let beat = (now / BEAT + 0.01) as u64;
        let step = (beat % ROUND).min(STEPS - 1);
        if band.step.replace(step) != step {
            band.rev.bump();
        }
        // While it is out of sight nothing needs a frame.
        let next = if step == STEPS - 1 {
            (beat / ROUND + 1) * ROUND
        } else {
            beat + 1
        };
        tx.wake_at_key(PULLS, next as f64 * BEAT);
    }
}
