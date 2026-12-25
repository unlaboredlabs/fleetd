//! The parts every screen is made of. Each takes the view's `cx` for the theme, a key where it can have the focus,
//! and gives an element, so a screen can still place it.

mod avatar;
mod button;
mod check;
mod chip;
mod code;
pub(crate) mod cover;
mod dialog;
mod empty;
pub mod field;
mod group;
mod keycap;
pub(crate) mod light;
pub mod menu;
mod segmented;
mod select;
mod sheet;
mod switch;
pub(crate) mod toast;

pub use avatar::{dot, person, workspace};
pub use button::{Button, Kind, button, icon_button};
pub use check::{check, tick};
pub use chip::chip;
pub use code::{AIR, block, inline, said};
pub use cover::covers;
pub use dialog::{Dialog, dialog, popover};
pub use empty::empty;
pub use group::{fold, group, note};
pub use keycap::keycap;
pub use menu::{At, Item, Menu, item, submenu};
pub use segmented::segmented;
pub use select::Selects;
pub use sheet::{Sheet, sheet, sheet_room};
pub use switch::switch;
pub use toast::{Toast, chosen};
