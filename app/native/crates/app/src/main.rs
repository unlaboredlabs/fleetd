//! The program: windows, menus, wiring. Each other concern is a file of its own, with one line in `main`.

#![forbid(unsafe_code)]

mod crash;
mod desktop;
mod dirs;
mod update;

use std::sync::mpsc::{Sender, channel};

use link::Command;
use rune::AppSpec;
use ui::State;

/// Not today's app's (`sh.fleetd.app`): both can be installed and run side by side.
pub const APP_ID: &str = "sh.fleetd.native";

fn main() {
    crash::start(&dirs::data());
    rune::set_app_id(APP_ID);
    // Made before the first frame, so a screen can already ask; the link takes what waits once it runs.
    let (tell, commands) = channel();
    let mut commands = Some(commands);
    let app = AppSpec {
        min_size: Some((900.0, 560.0)),
        fonts: ui::FONTS,
        families: ui::FAMILIES,
        poll: Some(ui::poll),
        ..AppSpec::new("fleetd native", (1180.0, 780.0), State::default, ui::view)
    }
    .with_init(move || first(tell));
    let app = desktop::add(app);
    let handle = app.handle();
    app.on_ready(move |_| {
        let Some(commands) = commands.take() else {
            return;
        };
        let events = handle.clone();
        link::start(dirs::data(), commands, move |event| {
            events.update(move |s: &mut State, _| s.apply(event))
        });
        update::start(&handle);
    })
    .run();
}

/// The first frame's state: what the last run left in the store, before any thread or network.
fn first(tell: Sender<Command>) -> State {
    let mut s = State {
        link: Some(tell),
        ..State::default()
    };
    link::stored(&dirs::data())
        .into_iter()
        .for_each(|event| s.apply(event));
    s
}
