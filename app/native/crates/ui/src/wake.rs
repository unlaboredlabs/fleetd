//! One key per thing that asks for a later wake, so that asking again replaces the earlier ask.

use rune::WakeKey;

pub const FACES: WakeKey = WakeKey::new(1);
pub const GLYPHS: WakeKey = WakeKey::new(2);
#[allow(dead_code)]
pub const CHAT: WakeKey = WakeKey::new(3);
/// The one toast: when it goes.
pub const TOAST: WakeKey = WakeKey::new(4);
/// The bot in its answer's place: when its words may change.
pub const TURN: WakeKey = WakeKey::new(5);
pub const LIGHT: WakeKey = WakeKey::new(6);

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
}
#[allow(unused_imports)]
pub use parts::*;
