//! The program: windows, menus, wiring. Each other concern is a file of its own, with one line in `main`.

#![forbid(unsafe_code)]

mod crash;
mod desktop;
mod dirs;
mod update;

use rune::{App, AppSpec};
use ui::State;

/// Not today's app's (`sh.fleetd.app`): both can be installed and run side by side.
pub const APP_ID: &str = "sh.fleetd.native";

fn main() {
    if update::first(&dirs::data()) {
        return;
    }
    crash::start(&dirs::data());
    rune::set_app_id(APP_ID);
    rune::fast_exit(last);
    let app = App::new(AppSpec {
        min_size: Some((900.0, 560.0)),
        fonts: ui::FONTS,
        families: ui::FAMILIES,
        poll: Some(ui::poll),
        ..AppSpec::new("fleetd native", (1180.0, 780.0), first, ui::view)
    });
    let app = desktop::add(app);
    let handle = app.handle();
    app.on_ready(move |_| {
        let events = handle.clone();
        let link = link::start(dirs::data(), move |event| {
            events.update(move |s: &mut State, _| s.apply(event))
        });
        handle.update(move |s, _| s.link = Some(link));
        update::start(&handle);
    })
    .run();
}

/// A quit's last word: one line for each part that needs one.
fn last() {
    update::quitting();
}

/// The first frame's state: what the last run left in the store, before any thread or network.
fn first() -> State {
    let mut s = State::default();
    link::stored(&dirs::data())
        .into_iter()
        .for_each(|event| s.apply(event));
    s
}
