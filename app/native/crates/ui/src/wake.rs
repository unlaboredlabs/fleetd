//! One key per thing that asks for a later wake, so that asking again replaces the earlier ask.

use rune::WakeKey;

pub const FACES: WakeKey = WakeKey::new(1);
pub const GLYPHS: WakeKey = WakeKey::new(2);
#[allow(dead_code)]
pub const CHAT: WakeKey = WakeKey::new(3);
/// The one toast: when it goes.
pub const TOAST: WakeKey = WakeKey::new(4);
