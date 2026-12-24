//! Which version this is. A build of this commit doesn't update itself: the updater comes with the installers.

use std::path::Path;

use rune::{AppHandle, Tx};
use ui::State;
use ui::screens::updates::Step;

/// The first thing `main` does. True: this start is over.
pub fn first(_: &Path) -> bool {
    false
}

/// The person quits.
pub fn quitting() {}

/// "Check for Updates…"
pub fn check(s: &mut State, _: &mut Tx) {
    s.screen = ui::screens::Screen::Updates;
}

/// Called once, after the first frame.
pub fn start(app: &AppHandle<State>) {
    app.update(|s, _| {
        let s = &mut s.screens.updates;
        s.version = crate::VERSION.into();
        s.step = Step::Fixed("This build doesn't update itself yet.");
    });
}
