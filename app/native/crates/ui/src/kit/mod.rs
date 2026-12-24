//! The parts every screen is made of. Each takes the view's `cx` for the theme, a key where it can have the focus,
//! and gives an element, so a screen can still place it.

mod button;
pub mod field;

pub use button::{Button, Kind, button, icon_button};
