//! One key per thing that asks for a later wake, so that asking again replaces the earlier ask.

use rune::{ScrollPos, Tx, WakeKey};
use std::cell::Cell;

pub const FACES: WakeKey = WakeKey::new(1);
pub const GLYPHS: WakeKey = WakeKey::new(2);
#[allow(dead_code)]
pub const CHAT: WakeKey = WakeKey::new(3);
/// The one toast: when it goes.
pub const TOAST: WakeKey = WakeKey::new(4);
/// The bot in its answer's place: when its words may change.
pub const TURN: WakeKey = WakeKey::new(5);
pub const LIGHT: WakeKey = WakeKey::new(6);
/// A message to look at, in view for a moment: it is seen then.
pub const LOOK: WakeKey = WakeKey::new(22);

/// How long after the last move a list still counts as scrolling, in seconds.
const ROLLS: f64 = 0.12;
/// The soonest a drawing's next beat may wake the window while a list scrolls. Every frame of the scroll moves the
/// drawings anyway; a wake between two of them costs a whole frame that a window without a graphics card never shows.
const APART: f64 = 0.06;

thread_local! {
    static AT: Cell<[f32; 2]> = const { Cell::new([0.0; 2]) };
    static MOVED: Cell<bool> = const { Cell::new(false) };
    static UNTIL: Cell<f64> = const { Cell::new(f64::MIN) };
}

/// The chat's scroll stands here now.
pub fn scrolled(at: ScrollPos) {
    if AT.replace(at.offset) != at.offset {
        MOVED.set(true);
    }
}

/// Before the drawings' ticks.
pub fn frame(now: f64) {
    if MOVED.take() {
        UNTIL.set(now + ROLLS);
    }
}

/// A drawing that moves by itself wants its next beat at `due`.
pub fn beat(tx: &mut Tx, key: WakeKey, now: f64, due: f64) {
    let rolls = now < UNTIL.get();
    tx.wake_at_key(key, if rolls { due.max(now + APART) } else { due });
}

// One for each part, for its `Part::tick`.
#[allow(dead_code)]
mod parts {
    use rune::WakeKey;

    pub const PANEL: WakeKey = WakeKey::new(10);
    pub const PULLS: WakeKey = WakeKey::new(11);
    pub const PLAN: WakeKey = WakeKey::new(12);
    pub const FILES: WakeKey = WakeKey::new(13);
    pub const BLOCKS: WakeKey = WakeKey::new(14);
    pub const FIND: WakeKey = WakeKey::new(15);
    pub const AUTOMATIONS: WakeKey = WakeKey::new(16);
    pub const SETTINGS: WakeKey = WakeKey::new(17);
    pub const FACTORY: WakeKey = WakeKey::new(18);
    pub const TIME: WakeKey = WakeKey::new(19);
    pub const SCREENS: WakeKey = WakeKey::new(20);
    /// The panel's phone tab: when who holds one is read again.
    pub const PHONE: WakeKey = WakeKey::new(21);
}
#[allow(unused_imports)]
pub use parts::*;
